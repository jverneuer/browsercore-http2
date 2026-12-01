/**
 * HTTP/2 connection implementation.
 *
 * Wires frame parsing/serialization, HPACK, the stream manager, settings
 * exchange, and flow control over a `@browsercore/transport` duplex byte stream.
 *
 * Lifecycle:
 *   1. `connectHttp2()` writes the client connection preface (the 24-byte PRI
 *      string + a SETTINGS frame).
 *   2. A read loop reassembles the byte stream into frames (TCP may coalesce /
 *      split them) and feeds each to the stream manager.
 *   3. We wait for the peer's SETTINGS ACK — the handshake completes once it
 *      arrives, or `SettingsAckTimeoutError` fires after the configured timeout.
 *   4. `request()` opens an odd-numbered stream, sends HEADERS (+ DATA), and
 *      resolves with the response once response HEADERS and END_STREAM arrive.
 *   5. Optional (opt-in `prefacePing`): before a stream's HEADERS frame or a
 *      non-empty DATA frame, if no frame has been READ for `idleMs` a PING is
 *      written first and the frame follows immediately (Chrome
 *      MaybeSendPrefacePing); if nothing is then read for `hungMs` the
 *      connection is torn down with `Http2PingTimeoutError`.
 *
 * Concurrency: outbound streams are bounded by the peer's MAX_CONCURRENT_STREAMS
 * (from SETTINGS). `request()` waits for a slot to free before opening a new
 * stream rather than throwing — honest backpressure that keeps the connection
 * usable under load.
 *
 * Known limitations:
 *   - Request HEADERS larger than the peer's current SETTINGS_MAX_FRAME_SIZE
 *     are split across CONTINUATION frames (RFC 9113 §4.3); real request
 *     header blocks are well under the 16 KiB default, so this rarely triggers.
 *   - Server push is decoded and surfaced via the `"push"` / `"pushResponse"`
 *     stream-manager events but is not exposed through the `Http2Connection`
 *     interface (the interface is fixed and has no push API).
 *   - PRIORITY frames are accepted but do not reorder the send queue.
 */

import type { Clock, CryptoProvider, EventProvider, TimerHandle } from "@browsercore/contracts";
import {
    FrameType,
    Http2Settings,
    systemClock,
    type Frame,
    type Http2Connection,
    type Http2ConnectionId,
    type Http2Options,
    type Http2Request,
    type Http2Response,
    type Http2SettingsMap,
    type Http2StreamId,
    type PrefacePingOptions,
    type PriorityFields,
} from "./types.js";
import {
    parseFrame,
    parseFrameHeader,
    serializeFrame,
    FRAME_HEADER_LENGTH,
    MAX_HEADERS_PAD_LENGTH,
    MAX_PRIORITY_WEIGHT,
} from "./frame/frame.js";
import { HpackDecoder, HpackEncoder, HpackError } from "./hpack/hpack.js";
import type { HeaderField } from "./hpack/types.js";
import { DEFAULT_TABLE_SIZE_LIMIT } from "./hpack/dynamic-table.js";
import {
    SettingsAckTimeoutError,
    GoawayReceivedError,
    ConnectionClosedError,
    FrameParseError,
    FrameSizeError,
    Http2Error,
    Http2PingTimeoutError,
    InvalidOptionError,
} from "./errors.js";
import { createStreamManager, type StreamManager } from "./stream/stream.js";

/** The fixed client connection preface string (RFC 7540 §3.5). */
const CLIENT_PREFACE = new TextEncoder().encode("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");

/** Default SETTINGS ACK timeout (ms). */
const DEFAULT_SETTINGS_ACK_TIMEOUT_MS = 5_000;

/**
 * Default preface-PING idle threshold — Chromium's
 * kDefaultConnectionAtRiskOfLossSeconds (net/spdy/spdy_session.cc:102): after
 * 10 s without reading a frame, Chrome pings before the next HEADERS/DATA.
 */
const DEFAULT_PREFACE_PING_IDLE_MS = 10_000;

/**
 * Default preface-PING hung threshold — Chromium's kHungIntervalSeconds: a
 * PING that draws no read for 10 s marks the session dead (ERR_HTTP2_PING_FAILED).
 */
const DEFAULT_PREFACE_PING_HUNG_MS = 10_000;

/** Empty byte array constant for optional debug data. */
const EMPTY_BYTES = new Uint8Array(0);

/** Byte type alias matching the `Uint8Array` wire signatures. */
type Bytes = Uint8Array;

/**
 * State of the optional Chrome-style preface-PING check.
 *
 * ONE discriminated union instead of two nullable fields ("in-flight ping" +
 * "pending hung check") because Chrome keeps at most one such ping in flight
 * and arms its hung check exactly when that ping is written: the awaiting
 * state models the ping AND its pending evaluation together, so the paired
 * lifecycle (armed only by sending; cleared together on ACK/close; RE-ARMED —
 * never cleared — by an evaluation that still finds read activity, exactly
 * like Chromium's CheckPingStatus) is unrepresentable to desync.
 */
type PrefacePingState =
    | { readonly kind: "idle" }
    | {
        readonly kind: "awaitingAck";
        readonly opaqueData: bigint;
        readonly hungTimer: TimerHandle;
        /** Monotonic ms of the previous hung-check evaluation (Chromium's `last_check_time`). */
        readonly lastCheckTimeMs: number;
    };

/** Shared idle-state value — the check holds no timer and awaits no ACK. */
const PREFACE_PING_IDLE: PrefacePingState = { kind: "idle" };

/**
 * The frames a preface PING may precede: a stream's HEADERS frame or a DATA
 * frame with a non-empty payload — exactly the two request-path writes Chrome
 * checks (MaybeSendPrefacePing). There is no `streamId !== 0` guard because
 * this package never emits HEADERS/DATA on stream 0 (a protocol violation),
 * so every frame reaching here is already a stream frame. The client preface
 * (SETTINGS, WINDOW_UPDATE, PRIORITY), PING/SETTINGS ACKs, PINGs and GOAWAY
 * are different types and never match.
 *
 * The `length > 0` guard is a defensive invariant: the stream layer never
 * emits an empty DATA frame today (sendData drops empty payloads before
 * queueing, so drainSendQueue can only emit non-empty chunks; and request()
 * folds END_STREAM into HEADERS for an empty body), so the false arm of the
 * length check is unreachable — it exists to keep the trigger correct if
 * that ever changes.
 */
function isPrefacePingTrigger(frame: Frame): boolean {
    return frame.type === FrameType.HEADERS || (frame.type === FrameType.DATA && frame.payload.length > 0);
}

/**
 * Validate one `prefacePing` duration. Values come from the options boundary,
 * so anything that is not a non-negative finite number is a typed
 * `InvalidOptionError` at connect — never a silently misbehaving timer.
 */
function validatePrefacePingMs(option: string, value: number): number {
    if (!Number.isFinite(value) || value < 0) {
        throw new InvalidOptionError(option, value, "a non-negative finite number of milliseconds");
    }
    return value;
}

/**
 * Validate `headersPadding`. The Pad Length field is one byte (RFC 9113 §6.2),
 * so anything outside 0..255 would either never fit the field or silently
 * wrap via `& 0xff` — a wire-visible fingerprint break. Typed
 * `InvalidOptionError` at connect, before a single byte reaches the transport.
 */
function validateHeadersPadding(value: number): number {
    if (!Number.isInteger(value) || value < 0 || value > MAX_HEADERS_PAD_LENGTH) {
        throw new InvalidOptionError("headersPadding", value, `an integer 0..${MAX_HEADERS_PAD_LENGTH}`);
    }
    return value;
}

/**
 * Validate the `initialPriority` fields that go on the wire. `weight` is the
 * 8-bit on-the-wire byte (RFC 9113 §6.2 + RFC 7540 §6.2: the field value plus
 * one is the logical weight between 1 and 256 — the Chrome 131/140 oracle's
 * logical weight 256 is 0xff here) and `streamDependency` is a 31-bit stream
 * id (RFC 9113 §5.3); out-of-range values would silently truncate in the
 * serializer, so they are rejected at connect with `InvalidOptionError`
 * instead.
 */
function validateInitialPriority(priority: PriorityFields): void {
    if (!Number.isInteger(priority.weight) || priority.weight < 0 || priority.weight > MAX_PRIORITY_WEIGHT) {
        throw new InvalidOptionError(
            "initialPriority.weight",
            priority.weight,
            `an integer 0..${MAX_PRIORITY_WEIGHT} (the on-the-wire byte)`,
        );
    }
    if (!Number.isInteger(priority.streamDependency) || priority.streamDependency < 0 || priority.streamDependency > 0x7fffffff) {
        throw new InvalidOptionError(
            "initialPriority.streamDependency",
            priority.streamDependency,
            "a 31-bit unsigned integer",
        );
    }
}

/** Size of the 5-byte priority block a HEADERS frame carries under the PRIORITY flag (RFC 9113 §6.2). */
const HEADERS_PRIORITY_BLOCK_BYTES = 5;

/** RFC 9113 §7 error codes used in the fatal-path GOAWAY. */
const GOAWAY_PROTOCOL_ERROR = 0x1;
const GOAWAY_INTERNAL_ERROR = 0x2;
const GOAWAY_COMPRESSION_ERROR = 0x9;
const GOAWAY_FRAME_SIZE_ERROR = 0x6;

/**
 * Payload budget of the FIRST frame in a header-block sequence: the peer's
 * current SETTINGS_MAX_FRAME_SIZE minus the fields that only the HEADERS
 * frame physically carries (the Pad Length byte plus its padding octets, and
 * the 5-byte priority block). Floored at 1 so no configuration can produce a
 * zero-progress fragment loop.
 */
function firstHeaderFragmentCapacity(
    maxFrameSize: number,
    priority: PriorityFields | undefined,
    padding: number | undefined,
): number {
    const reservedBytes =
        (priority === undefined ? 0 : HEADERS_PRIORITY_BLOCK_BYTES) +
        (padding === undefined ? 0 : 1 + padding);
    return Math.max(maxFrameSize - reservedBytes, 1);
}

/**
 * Fragment an ALREADY-ENCODED HPACK field block into frame-sized pieces for
 * HEADERS + CONTINUATION (RFC 9113 §4.3).
 *
 * The block is split at arbitrary octet boundaries — legal because field
 * blocks are defined as a contiguous octet sequence across frames — and the
 * encoder is never re-run: re-encoding would emit a different representation
 * for the same headers (HPACK is stateful and the decision depends on what
 * was already emitted). The first fragment fills {@link firstFrameCapacity};
 * every subsequent fragment fills {@link continuationFrameCapacity} except
 * the last, which carries the remainder.
 */
function fragmentHeaderBlock(
    encoded: Uint8Array,
    firstFrameCapacity: number,
    continuationFrameCapacity: number,
): [Uint8Array, ...Uint8Array[]] {
    const fragments: [Uint8Array, ...Uint8Array[]] = [
        encoded.subarray(0, Math.min(firstFrameCapacity, encoded.length)),
    ];
    let offset = firstFrameCapacity;
    while (offset < encoded.length) {
        const end = Math.min(offset + continuationFrameCapacity, encoded.length);
        fragments.push(encoded.subarray(offset, end));
        offset = end;
    }
    return fragments;
}

/**
 * Chrome-style preface-PING controller (Chromium 140
 * net/spdy/spdy_session.cc: MaybeSendPrefacePing / WritePingFrame /
 * CheckPingStatus), created per connection by {@link connectHttp2}.
 *
 * Behaviour: before the connection writes a stream's HEADERS frame or a
 * non-empty DATA frame, if no frame has been READ for `idleMs` it writes a
 * PING (stream 0, flags 0, opaque data = per-connection counter starting at 1,
 * incremented per non-ACK preface PING) and continues immediately — the ACK is
 * never waited for. Any inbound frame refreshes the last-read time (writes
 * never do). While the PING is unacknowledged, the hung check re-arms after
 * every evaluation exactly like Chromium's `SpdySession::CheckPingStatus`
 * (net/spdy/spdy_session.cc): inbound frames POSTPONE the drain, they never
 * cancel it, and the connection is torn down through the fatal path with
 * {@link Http2PingTimeoutError} once the read silence has passed `hungMs`
 * (`now > last_read_time_ + hung_interval_`) or nothing has been read since
 * the previous evaluation (`last_read_time_ < last_check_time`). A matching
 * PING ACK disarms the check. At most one such PING is in flight. The public
 * `ping()` API and server-initiated PING answers are untouched: they neither
 * read nor write this state (an ACK for the public ping's random opaque data
 * cannot match the counter).
 *
 * Exactness vs Chromium 140.0.7339.100 (net/spdy/spdy_session.cc), two
 * deliberate deviations so the mirror is honestly scoped:
 * 1. Chromium calls MaybeSendPrefacePing from TWO places on the request path
 *    (before HEADERS and before non-empty DATA) AND from the broken-connection
 *    heartbeat: CheckConnectionStatus (spdy_session.cc ≈ line 3359) calls it
 *    and reschedules itself every heartbeat_interval_, but runs only on
 *    network-activity wakeups — MaybeCheckConnectionStatus (≈ line 2379)
 *    calls it when NetworkChangeNotifier::IsDefaultNetworkActive() and
 *    otherwise defers to the next wakeup via OnDefaultNetworkActive — for
 *    sessions where the application enabled broken-connection detection
 *    (enable_ping_based_connection_checking_). That heartbeat is NOT mirrored
 *    here: this controller implements only the two request-path trigger
 *    points, no heartbeat.
 * 2. Chromium's OnPing treats ANY PING ACK arriving while a ping is in
 *    flight as the answer to it; this implementation instead matches the
 *    ACK's opaque data against the in-flight ping's id — STRICTER, and
 *    deliberate: a stray ACK (the echo of the public `ping()`'s random data,
 *    or a server-ping echo) must not clear this controller's hung check.
 *
 * Disabled (option absent) → every method is a no-op, so call sites stay
 * branch-free and existing connections behave byte-for-byte as before.
 */
class PrefacePingController {
    private readonly clock: Clock;
    private readonly enabled: boolean;
    private readonly idleMs: number;
    private readonly hungMs: number;
    /**
     * Monotonic ms of the last frame the read loop consumed. Set when the read
     * loop starts, after every frame it reads, and never by a write — Chrome
     * counts only reads towards liveness.
     */
    private lastReadMs: number;
    /** Opaque data of the NEXT preface PING — Chrome starts at 1, one per non-ACK PING. */
    private nextPingId = 1n;
    private state: PrefacePingState = PREFACE_PING_IDLE;
    /**
     * The connection's fatal teardown path, wired by `bindFatal` in the
     * connection constructor — before the first PING can possibly be sent (no
     * timer is armed until then). The no-op default exists only so the field
     * carries no null-state.
     */
    private fatal: (err: Http2PingTimeoutError) => void = () => {};

    public constructor(config: PrefacePingOptions | undefined, clock: Clock) {
        this.clock = clock;
        // Anchor last-read at construction; startReadLoop re-anchors when the
        // read loop actually starts (the spec-mandated read-loop-start point).
        this.lastReadMs = clock.monotonic();
        if (config === undefined) {
            // The feature is OFF unless enabled: no writes, no timers.
            this.enabled = false;
            this.idleMs = 0;
            this.hungMs = 0;
            return;
        }
        this.enabled = true;
        this.idleMs =
            config.idleMs === undefined
                ? DEFAULT_PREFACE_PING_IDLE_MS
                : validatePrefacePingMs("prefacePing.idleMs", config.idleMs);
        this.hungMs =
            config.hungMs === undefined
                ? DEFAULT_PREFACE_PING_HUNG_MS
                : validatePrefacePingMs("prefacePing.hungMs", config.hungMs);
    }

    /** Wire the fatal path (called once, from the connection constructor). */
    public bindFatal(fatal: (err: Http2PingTimeoutError) => void): void {
        this.fatal = fatal;
    }

    /** Record read activity — any inbound frame counts (Chrome CheckPingStatus). */
    public noteReadActivity(): void {
        this.lastReadMs = this.clock.monotonic();
    }

    /**
     * Chrome MaybeSendPrefacePing: consult before writing a frame on behalf of
     * a stream. When the check is enabled, idle past `idleMs`, and no preface
     * ping is in flight, `@returns` the PING frame the caller must write
     * immediately BEFORE `frame`; otherwise `undefined` (write `frame` alone).
     */
    public pingBefore(frame: Frame): Frame | undefined {
        if (!this.enabled) {
            return undefined;
        }
        if (!isPrefacePingTrigger(frame)) {
            return undefined;
        }
        if (this.state.kind === "awaitingAck") {
            // At most one preface ping in flight (Chrome): the pending
            // HEADERS/DATA frame is still written right away.
            return undefined;
        }
        const now = this.clock.monotonic();
        if (now <= this.lastReadMs + this.idleMs) {
            return undefined;
        }
        const opaqueData = this.nextPingId;
        this.nextPingId += 1n;
        // Arm the hung check — it is armed ONLY here, never on reads. The
        // initial evaluation carries `now` as last_check_time (Chromium's
        // PlanToCheckPingStatus passes the plan time).
        const hungTimer = this.clock.setTimeout(this.hungMs, () => {
            this.onHungCheckExpired(now, opaqueData);
        });
        this.state = { kind: "awaitingAck", opaqueData, hungTimer, lastCheckTimeMs: now };
        return {
            type: FrameType.PING,
            flags: 0,
            streamId: 0 as Http2StreamId,
            ack: false,
            opaqueData,
        };
    }

    /**
     * A PING ACK arrived from the peer. Only the ACK that echoes the in-flight
     * preface ping's opaque data clears it (and disarms the hung check); any
     * other ACK — the public `ping()`'s random data — is ignored. Chromium
     * instead leaves its already-scheduled evaluation to observe
     * `!ping_in_flight_` and clear the flag on fire — same observable
     * behaviour, without the stray timer.
     */
    public onPingAck(opaqueData: bigint): void {
        const st = this.state;
        if (st.kind === "awaitingAck" && st.opaqueData === opaqueData) {
            this.clock.clearTimeout(st.hungTimer);
            this.state = PREFACE_PING_IDLE;
        }
    }

    /**
     * One evaluation of Chromium's `SpdySession::CheckPingStatus`
     * (net/spdy/spdy_session.cc): while the preface ping is unacknowledged the
     * check RE-ARMS itself — an inbound frame only refreshes the last-read
     * anchor and postpones the drain, it never cancels the check. Drain
     * (ERR_HTTP2_PING_FAILED path) when the read silence has passed `hungMs`
     * (`now > last_read_time_ + hung_interval_`) OR nothing has been read
     * since the previous evaluation (`last_read_time_ < last_check_time`);
     * otherwise re-run after `last_read_time_ + hung_interval_ - now` with
     * `now` as the next last_check_time. The delay floors at 1ms for an
     * exactly-on-the-boundary fire (Chromium's delay-0 task drains on the next
     * scheduler tick via the second clause — one discrete clock tick here, so
     * no zero-delay timer can spin).
     */
    private onHungCheckExpired(lastCheckTimeMs: number, opaqueData: bigint): void {
        // Invariant: the check is armed only while this ping awaits its ACK,
        // and every exit from the awaiting state clears the timer — a live
        // fire always corresponds to this in-flight ping (no stale-guard
        // branch: it would be dead code no test could cover).
        const now = this.clock.monotonic();
        if (now > this.lastReadMs + this.hungMs || this.lastReadMs < lastCheckTimeMs) {
            this.state = PREFACE_PING_IDLE;
            this.fatal(new Http2PingTimeoutError(this.idleMs, this.hungMs));
            return;
        }
        const hungTimer = this.clock.setTimeout(Math.max(this.lastReadMs + this.hungMs - now, 1), () => {
            this.onHungCheckExpired(now, opaqueData);
        });
        this.state = { kind: "awaitingAck", opaqueData, hungTimer, lastCheckTimeMs: now };
    }

    /**
     * Tear the controller down with its connection (`close()` / fatal path):
     * no listener or timer may survive the connection, so the armed hung check
     * is disarmed and the in-flight state cleared. After this, `pingBefore`
     * never arms a new timer.
     */
    public shutdown(): void {
        const st = this.state;
        if (st.kind === "awaitingAck") {
            this.clock.clearTimeout(st.hungTimer);
            this.state = PREFACE_PING_IDLE;
        }
    }
}

/**
 * Concrete HTTP/2 connection. The public surface matches the fixed
 * `Http2Connection` interface; internal state is kept on the instance — the
 * one exception is `manager`, readable for white-box emitter-hygiene tests
 * (see its doc comment).
 */
export class Http2ConnectionImpl implements Http2Connection {
    public readonly id: Http2ConnectionId;
    public settings: Http2SettingsMap;

    /** The underlying byte-stream transport. */
    private readonly transport: Http2Options["transport"];
    /** Clock for timeouts + id generation (defaults to systemClock). */
    private readonly clock: Clock;
    /** Crypto provider for non-protocol randomness (e.g. PING opaque data). */
    private readonly provider: CryptoProvider;
    /**
     * Stream manager (emits connection-level signals via its private internal
     * emitter). Readable on the concrete class for white-box tests only
     * (emitter-hygiene assertions, e.g. that no "pingAck" listener survives
     * close) — it is NOT part of the `Http2Connection` interface; production
     * callers go through the interface.
     */
    public readonly manager: StreamManager & EventProvider;
    /** Serializes + writes a frame to the transport. */
    private readonly sendFrame: (frame: Frame) => void;
    /**
     * The manager's "pingAck" listener, kept by reference so `close()`/fatal
     * can remove EXACTLY this listener (identity-based `off`) without touching
     * the manager's other internal signals — no listener of ours survives the
     * connection. Registered in {@link startReadLoop}.
     */
    private readonly onManagerPingAck = (opaqueData: bigint): void => {
        this.prefacePing.onPingAck(opaqueData);
    };

    /** Set once the connection begins graceful shutdown (GOAWAY sent/received). */
    private closing = false;
    /** Set once the connection is fully torn down. */
    private closed = false;
    /**
     * Reject callback for a pending `waitForSettingsAck` promise, or `null`
     * when no SETTINGS-ACK wait is in flight. Stored so `handleFatal` can
     * reject the promise immediately with the REAL transport error instead of
     * letting it mask behind the 5-second `SettingsAckTimeoutError`.
     */
    private settingsAckReject: ((err: Error) => void) | null = null;
    /** GOAWAY frame the peer sent, if any — used to reject new requests. */
    private receivedGoaway: { lastStreamId: Http2StreamId; errorCode: number; debugData: Bytes } | undefined;
    /** Ids of currently-active client (odd) streams. */
    private readonly activeClientStreams = new Set<Http2StreamId>();
    /** Resolvers waiting on a concurrency slot to free. */
    private readonly slotWaiters: Array<() => void> = [];

    // --- impersonation configuration (from Http2Options) -------------------

    /** Pseudo-header serialization order, or undefined for the default. */
    private readonly pseudoHeaderOrder: readonly string[] | undefined;
    /** Regular header serialization order, or undefined for insertion order. */
    private readonly headerOrder: readonly string[] | undefined;
    /**
     * Priority fields for request HEADERS frames (PRIORITY flag 0x20 + 5-byte
     * block), or undefined to send HEADERS without priority — the pre-fix
     * behaviour (Chrome 131/140 oracle: flags 0x25,
     * `{ exclusive: true, streamDependency: 0, weight: 0xff }`).
     */
    private readonly initialPriority: PriorityFields | undefined;
    /**
     * Trailing padding octets for every request HEADERS frame (PADDED flag 0x8
     * + Pad Length byte + that many zero octets), or undefined for bare
     * HEADERS. The Chrome 131/140 oracle sends NO HEADERS padding (flags 0x25;
     * see Http2Options.headersPadding), so Chrome-mirroring profiles leave
     * this unset — profiles with capture-backed padding data set it.
     */
    private readonly headersPadding: number | undefined;
    /** Whether to use incremental indexing for regular headers. */
    private readonly hpackIndexing: boolean | undefined;
    /**
     * The connection-scoped HPACK request encoder (configured once from
     * {@link Http2Options.hpackHuffman} / {@link Http2Options.hpackMaxTableSize}).
     * HPACK state is per-connection (RFC 7541 §4) — ONE encoder encodes every
     * request on this connection so its dynamic-table size announcements and
     * indexing decisions stay in sync with the peer's decoder
     * (bugs/h2-hpack-reuse-desync). The decoder side is injected into the
     * stream manager (see {@link connectHttp2}) for the same reason.
     */
    private readonly hpackEncoder: HpackEncoder;
    /**
     * Optional Chrome-style preface-PING check state. Always present (a
     * disabled controller when the option is absent) so every hook site is
     * branch-free; {@link connectHttp2} injects the validated one so the
     * wrapped `sendFrame` and this instance share a single controller.
     */
    private readonly prefacePing: PrefacePingController;

    public constructor(
        id: Http2ConnectionId,
        options: Http2Options,
        manager: StreamManager & EventProvider,
        sendFrame: (frame: Frame) => void,
        provider: CryptoProvider,
        prefacePing?: PrefacePingController,
    ) {
        this.id = id;
        this.settings = options.initialSettings ?? {};
        this.clock = options.clock ?? systemClock;
        this.transport = options.transport;
        this.manager = manager;
        this.sendFrame = sendFrame;
        this.provider = provider;
        // Direct constructions without the controller (white-box tests) get a
        // disabled one on the same clock — zero behaviour change.
        this.prefacePing = prefacePing ?? new PrefacePingController(undefined, this.clock);
        // A hung preface ping must tear the connection down through the SAME
        // fatal path as a transport error so in-flight streams reject with it.
        this.prefacePing.bindFatal((err) => {
            this.handleFatal(err);
        });
        this.pseudoHeaderOrder = options.pseudoHeaderOrder;
        this.headerOrder = options.headerOrder;
        // HEADERS wire fields (priority block + padding) are validated here —
        // the constructor runs before connectHttp2 writes the first preface
        // byte, so an out-of-range value fails the connect with a typed
        // InvalidOptionError instead of silently truncating in the serializer.
        if (options.initialPriority !== undefined) {
            validateInitialPriority(options.initialPriority);
        }
        this.initialPriority = options.initialPriority;
        // `0` is the OFF value — normalize it away so sendHeaders raises the
        // PADDED flag exactly when real padding octets follow the block.
        const padding = options.headersPadding;
        this.headersPadding = padding === undefined || padding === 0 ? undefined : validateHeadersPadding(padding);
        this.hpackIndexing = options.hpackIndexing;
        this.hpackEncoder = new HpackEncoder({
            maxTableSize: options.hpackMaxTableSize,
            useHuffman: options.hpackHuffman,
        });
    }

    // --- public Http2Connection surface ----------------------------------------

    public async request(req: Http2Request): Promise<Http2Response> {
        if (this.closing || this.closed) {
            throw this.closingError();
        }
        // Backpressure: wait until a concurrency slot is available.
        await this.acquireSlot();

        const stream = this.manager.openStream();
        this.activeClientStreams.add(stream.id);

        const endStreamNoBody = req.body === undefined || req.body.length === 0;

        return new Promise<Http2Response>((resolve, reject) => {
            // If the connection tore down while we were acquiring a slot, bail.
            if (this.closing || this.closed) {
                this.activeClientStreams.delete(stream.id);
                this.releaseSlot();
                reject(this.closingError());
                return;
            }

            // Registered BEFORE the request HEADERS are sent, so no response
            // frame can race the registration (nothing can arrive before we
            // have asked for it).
            this.manager.expectResponse(stream.id, resolve, reject, req.onResponseHeaders);
            this.sendHeaders(stream.id, req, endStreamNoBody);

            if (endStreamNoBody) {
                // HEADERS already carried END_STREAM; nothing more to send.
                return;
            }
            // Feed the body through the stream manager's flow-controlled send path.
            this.manager.sendData(stream.id, req.body ?? EMPTY_BYTES, true);
        });
    }

    public goaway(lastStreamId: Http2StreamId, errorCode: number, debugData?: Bytes): Promise<void> {
        this.closing = true;
        this.sendFrame({
            type: FrameType.GOAWAY,
            flags: 0,
            streamId: 0 as Http2StreamId,
            lastStreamId,
            errorCode,
            debugData: debugData ?? EMPTY_BYTES,
        });
        return Promise.resolve();
    }

    public ping(opaqueData?: bigint): Promise<bigint> {
        const data = opaqueData ?? randomUint64(this.provider);
        return new Promise<bigint>((resolve, reject) => {
            if (this.closed) {
                reject(new ConnectionClosedError());
                return;
            }
            // Resolve only on the ACK that echoes *our* opaque data. Late or
            // unrelated ACKs are ignored (the handler self-removes on match).
            // The manager's generic event surface types the listener payload.
            const handler = (acked: bigint): void => {
                if (acked === data) {
                    this.manager.off("pingAck", handler);
                    resolve(acked);
                }
            };
            this.manager.on("pingAck", handler);
            this.sendFrame({
                type: FrameType.PING,
                flags: 0,
                streamId: 0 as Http2StreamId,
                ack: false,
                opaqueData: data,
            });
        });
    }

    public async close(): Promise<void> {
        if (this.closed) {
            return;
        }
        this.closing = true;
        // Graceful shutdown: GOAWAY(lastStreamId=0) then close the transport.
        // Ignore errors here — the transport may already be gone.
        try {
            this.sendFrame({
                type: FrameType.GOAWAY,
                flags: 0,
                streamId: 0 as Http2StreamId,
                lastStreamId: 0 as Http2StreamId,
                errorCode: 0,
                debugData: EMPTY_BYTES,
            });
        } catch {
            // best-effort
        }
        // Reject anything still in flight, then drop the transport. No listener
        // of ours survives: the pingAck registration is removed by identity so
        // the manager's other internal signals are untouched.
        this.prefacePing.shutdown();
        this.manager.off("pingAck", this.onManagerPingAck);
        this.manager.abortAll(new ConnectionClosedError());
        this.activeClientStreams.clear();
        this.drainSlotWaiters();
        this.closed = true;
        await this.transport.close({ kind: "client_close" });
    }

    // --- frame I/O -------------------------------------------------------------

    /**
     * Encode request pseudo-headers + headers and send them as one HEADERS
     * frame, or — when the already-encoded block exceeds the peer's current
     * SETTINGS_MAX_FRAME_SIZE — as HEADERS followed by CONTINUATION frames
     * (RFC 9113 §4.2/§4.3).
     *
     * Only the HEADERS frame carries END_STREAM, PADDED/PRIORITY fields, and
     * the first field-block fragment; every following CONTINUATION carries
     * exactly one more fragment, and only the last sets END_HEADERS. Padding
     * and priority are counted against the FIRST frame's payload budget
     * because they physically sit in it (RFC 9113 §6.2 layout).
     */
    private sendHeaders(streamId: Http2StreamId, req: Http2Request, endStream: boolean): void {
        const headers = this.buildRequestHeaders(req);
        const block: readonly HeaderField[] = [...headers].map(([name, value]) => ({
            name,
            value,
            indexing: this.hpackIndexing ?? false,
        }));
        // The connection-scoped encoder: its dynamic-table size updates and
        // insert state persist across this connection's requests.
        const encoded = this.hpackEncoder.encode(block);
        const priority = this.initialPriority;
        const padding = this.headersPadding;
        const fragments = fragmentHeaderBlock(
            encoded,
            firstHeaderFragmentCapacity(this.manager.maxFrameSize, priority, padding),
            this.manager.maxFrameSize,
        );
        // END_HEADERS (0x4) only on the LAST frame of the sequence; END_STREAM
        // (0x1) belongs to the HEADERS frame. PRIORITY (0x20) only when
        // initialPriority is configured — the serializer then prefixes the
        // 5-byte priority block to the header block (RFC 7540 §6.2). Absent →
        // bare HEADERS (backwards compatible). PADDED (0x8) only when
        // headersPadding is configured — the serializer then writes the Pad
        // Length byte first and the zero octets after the block (RFC 9113
        // §6.2). Chrome 131/140 sends neither padding nor a PADDED flag, so
        // Chrome-mirroring configs leave both off.
        const [first, ...continuationFragments] = fragments;
        const split = continuationFragments.length > 0;
        this.sendFrame({
            type: FrameType.HEADERS,
            flags: (split ? 0 : 0x4)
                | (endStream ? 0x1 : 0)
                | (priority === undefined ? 0 : 0x20)
                | (padding === undefined ? 0 : 0x8),
            streamId,
            endHeaders: !split,
            endStream,
            padded: padding !== undefined,
            ...(priority === undefined ? {} : { priority }),
            ...(padding === undefined ? {} : { padLength: padding }),
            payload: first,
        });
        continuationFragments.forEach((fragment, index) => {
            const last = index === continuationFragments.length - 1;
            this.sendFrame({
                type: FrameType.CONTINUATION,
                flags: last ? 0x4 : 0,
                streamId,
                endHeaders: last,
                payload: fragment,
            });
        });
    }

    /**
     * Build the ordered request header map.
     *
     * Pseudo-headers are inserted in the order specified by
     * {@link Http2Options.pseudoHeaderOrder} (or the default RFC 7540 §8.1.2
     * order). Regular headers follow, optionally reordered by
     * {@link Http2Options.headerOrder}. Any headers not covered by the explicit
     * order are appended in their original insertion order.
     */
    private buildRequestHeaders(req: Http2Request): Map<string, string> {
        const headers = new Map<string, string>();

        // --- pseudo-headers (order matters for JA4 fingerprinting) ----------

        const pseudoSources: ReadonlyArray<readonly [string, string]> = [
            [":method", req.method],
            [":scheme", req.scheme],
            [":authority", req.authority],
            [":path", req.path],
        ];
        const pseudoOrder = this.pseudoHeaderOrder;
        if (pseudoOrder === undefined) {
            for (const [name, value] of pseudoSources) {
                headers.set(name, value);
            }
        } else {
            // Profiles declare the order with BARE names ("method") while the
            // wire names are colon-prefixed (":method"). Comparing raw profile
            // entries against the colon-prefixed sources never matched, so
            // every profile silently fell back to the default order — a
            // fingerprint divergence (Chrome 131/140 oracle: m,a,s,p; Firefox
            // oracle: m,p,a,s). Normalize each entry once, then match.
            const order = pseudoOrder.map((name) => toWirePseudoName(name));
            for (const name of order) {
                const src = pseudoSources.find(([n]) => n === name);
                if (src !== undefined) {
                    headers.set(src[0], src[1]);
                }
            }
            // Append any pseudo-headers not listed in the explicit order.
            for (const [name, value] of pseudoSources) {
                if (!order.includes(name) && !headers.has(name)) {
                    headers.set(name, value);
                }
            }
        }

        // --- regular headers ------------------------------------------------

        const headerOrder = this.headerOrder;
        if (headerOrder === undefined) {
            for (const [name, value] of req.headers.entries()) {
                headers.set(name, value);
            }
        } else {
            const seen = new Set<string>();
            for (const name of headerOrder) {
                const value = req.headers.get(name);
                if (value !== undefined) {
                    headers.set(name, value);
                    seen.add(name);
                }
            }
            // Append remaining headers not covered by the explicit order.
            for (const [name, value] of req.headers.entries()) {
                if (!seen.has(name)) {
                    headers.set(name, value);
                }
            }
        }

        return headers;
    }

    // --- concurrency slot pool -------------------------------------------------

    /** Resolve when a concurrency slot is free, honoring MAX_CONCURRENT_STREAMS. */
    private async acquireSlot(): Promise<void> {
        while (
            !this.closing &&
            !this.closed &&
            this.activeClientStreams.size >= this.manager.maxConcurrentStreams
        ) {
            // oxlint-disable-next-line no-await-in-loop -- deliberate one-at-a-time backpressure: each slot frees exactly one waiter
            await new Promise<void>((resolve) => {
                this.slotWaiters.push(resolve);
            });
        }
    }

    /** Release one slot and wake a waiter (if any). */
    private releaseSlot(): void {
        const waiter = this.slotWaiters.shift();
        if (waiter !== undefined) {
            waiter();
        }
    }

    /** Wake every waiting request (used on shutdown). */
    private drainSlotWaiters(): void {
        for (const waiter of this.slotWaiters) {
            waiter();
        }
        this.slotWaiters.length = 0;
    }

    /** Bookkeeping when the manager reports a stream closed. */
    private onStreamClosed(streamId: Http2StreamId): void {
        if (this.activeClientStreams.delete(streamId)) {
            this.releaseSlot();
        }
    }

    /**
     * The error to raise for a request that cannot proceed because the
     * connection is closing. If the peer sent a GOAWAY, surface that as a
     * `GoawayReceivedError`; otherwise a `ConnectionClosedError`.
     */
    private closingError(): GoawayReceivedError | ConnectionClosedError {
        const goaway = this.receivedGoaway;
        return goaway === undefined
            ? new ConnectionClosedError()
            : new GoawayReceivedError(goaway.lastStreamId, goaway.errorCode, goaway.debugData);
    }

    /** Tear down the connection on a fatal transport / dispatch error. */
    private handleFatal(err: Error): void {
        if (this.closed) {
            return;
        }
        this.closing = true;
        // Best-effort GOAWAY before teardown (RFC 9113 §6.8): the peer learns
        // which stream we last processed and WHY the connection is going away,
        // instead of seeing a bare transport close. A failed write must never
        // mask the real error, so the send is swallowed like `close()`'s.
        try {
            this.sendFrame({
                type: FrameType.GOAWAY,
                flags: 0,
                streamId: 0 as Http2StreamId,
                lastStreamId: this.manager.lastClientStreamId as Http2StreamId,
                errorCode: goawayErrorCode(err),
                debugData: EMPTY_BYTES,
            });
        } catch {
            // best-effort
        }
        // Reject any pending SETTINGS-ACK wait so the caller sees the REAL
        // error (e.g. TLS AEAD decryption failure) immediately — not a masked
        // SettingsAckTimeoutError after the full 5-second timeout window.
        this.settingsAckReject?.(err);
        this.settingsAckReject = null;
        // The hung preface-ping check must not survive (or re-fire on) a dead
        // connection — the shutdown also makes this path safe when the fatal
        // error IS the ping timeout (already left the awaiting state).
        this.prefacePing.shutdown();
        this.manager.off("pingAck", this.onManagerPingAck);
        this.manager.abortAll(err);
        this.activeClientStreams.clear();
        this.drainSlotWaiters();
        this.closed = true;
    }

    // --- read loop + bootstrap -------------------------------------------------

    /**
     * Start the frame read loop. Must be called before awaiting the SETTINGS
     * ACK so frames are actually consumed from the transport.
     */
    public startReadLoop(): void {
        // The read loop starting is the first read activity the preface-ping
        // idle check anchors on (spec + Chrome: the idle clock counts reads).
        this.prefacePing.noteReadActivity();
        // The manager emits connection-level signals we need to react to:
        //   - "goaway": stop accepting new work.
        //   - "streamClosed": free a concurrency slot.
        //   - "headerTableSize": clamp the request encoder's dynamic table.
        //   - "pingAck": clear an in-flight preface ping (matching data only;
        //     kept by reference so close()/fatal can remove exactly it).
        this.manager.on("pingAck", this.onManagerPingAck);
        this.manager.on("goaway", (lastStreamId: Http2StreamId, errorCode: number, debugData: Bytes) => {
            this.receivedGoaway = { lastStreamId, errorCode, debugData };
            this.closing = true;
        });
        this.manager.on("streamClosed", (streamId: Http2StreamId) => {
            this.onStreamClosed(streamId);
        });
        this.manager.on("headerTableSize", (peerLimit: number) => {
            // RFC 9113 §6.5.2: SETTINGS_HEADER_TABLE_SIZE caps the table size
            // our request encoder may use. The encoder announces the clamped
            // limit with a size update on the next header block — only if it
            // actually changed.
            this.hpackEncoder.applyPeerHeaderTableSize(peerLimit);
        });

        // Fire-and-forget the read loop; it runs until the transport closes.
        void this.readLoop();
    }

    /**
     * Leftover bytes from the last transport read that did not form a complete
     * frame. TCP coalesces writes, so a single read() can return more than one
     * frame; we buffer the surplus here instead of dropping it.
     */
    private readBuffer: Bytes = new Uint8Array(0);

    /** Read the next frame header + payload from the transport. */
    private async readOneFrame(): Promise<Frame> {
        // Top up the header buffer from any leftovers, then from the transport,
        // until we have the 9-byte frame header.
        let headerBytes = this.readBuffer;
        while (headerBytes.length < FRAME_HEADER_LENGTH) {
            // oxlint-disable-next-line no-await-in-loop -- each read depends on accumulated bytes; ordering is inherent
            const extra = await this.transport.read();
            headerBytes = concat(headerBytes, extra);
        }
        const header = parseFrameHeader(headerBytes);
        const total = FRAME_HEADER_LENGTH + header.length;

        // Read until we have the full payload (it may have arrived with the
        // header or in subsequent reads).
        let frameBytes = headerBytes;
        while (frameBytes.length < total) {
            // oxlint-disable-next-line no-await-in-loop -- each read depends on accumulated bytes; ordering is inherent
            const extra = await this.transport.read();
            frameBytes = concat(frameBytes, extra);
        }
        // Stash any trailing bytes past this frame for the next call.
        this.readBuffer = frameBytes.subarray(total) as Bytes;
        // Decode the frame body under the typed-error invariant: decodeFrame
        // reads fixed-width fields without per-type length validation, so a
        // hostile payload (e.g. a truncated RST_STREAM) raises a raw RangeError
        // here. Normalising BEFORE the error leaves readOneFrame keeps the
        // fatal path fully typed while the transport.read() awaits above stay
        // outside this try and keep passing through un-wrapped.
        try {
            return parseFrame(frameBytes.subarray(0, total) as Bytes);
        } catch (err) {
            throw toTypedFatalError(err);
        }
    }

    /**
     * Main read loop: read frames, dispatch them to the stream manager. On a
     * transport error or close, tear the connection down.
     */
    private async readLoop(): Promise<void> {
        try {
            while (!this.closed) {
                // oxlint-disable-next-line no-await-in-loop -- live socket read loop: frames must be processed in arrival order
                const frame = await this.readOneFrame();
                // Any frame READ counts as liveness for the preface-ping idle
                // check — its type is irrelevant (Chrome CheckPingStatus);
                // refreshed BEFORE dispatch so even a fatal dispatch error
                // leaves the last-read time truthful.
                this.prefacePing.noteReadActivity();
                try {
                    this.manager.dispatch(frame);
                } catch (err) {
                    // A dispatch error (e.g. malformed HPACK) is fatal for the
                    // connection per RFC 7540 §4.2 — GOAWAY + teardown. Typed
                    // errors of the package pass through as-is; anything else
                    // is normalised (toTypedFatalError) so the fatal path
                    // never leaks an untyped error to a caller.
                    this.handleFatal(toTypedFatalError(err));
                    return;
                }
            }
        } catch (err) {
            // transport.read() rejected: socket closed / error.
            if (!this.closed) {
                this.handleFatal(err instanceof Error ? err : new Error(String(err)));
            }
        }
    }

    /** Resolve once the SETTINGS ACK arrives, or reject after the timeout. */
    /**
     * Resolve when the peer acknowledges our preface SETTINGS.
     *
     * The ACK is REQUIRED of the peer (RFC 9113 §6.5.3) but a conforming
     * client must NOT block requests on it — some real servers acknowledge
     * lazily, only around the first processed request (verified against
     * tls.peet.ws and tools.scrapfly.io, which never ACK a connection that
     * has not sent a request). A missing ACK therefore times out QUIETLY:
     * the promise rejects so strict callers can observe it, but the
     * connection is NOT torn down and requests proceed regardless.
     */
    public waitForSettingsAck(timeoutMs: number): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            this.settingsAckReject = reject;

            // Canonical Clock: ms-first setTimeout returning an opaque TimerHandle.
            const timer = this.clock.setTimeout(timeoutMs, () => {
                this.settingsAckReject = null;
                this.manager.off("settingsAck", onAck);
                reject(new SettingsAckTimeoutError(timeoutMs));
            });

            const onAck = (): void => {
                this.settingsAckReject = null;
                this.clock.clearTimeout(timer);
                this.manager.off("settingsAck", onAck);
                resolve();
            };
            this.manager.once("settingsAck", onAck);
        });
    }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * Canonicalize a pseudo-header name from a profile order list to its wire
 * spelling. Profiles declare bare names ("method"); the wire names are
 * colon-prefixed (":method"). Both spellings must order the same wire header.
 */
function toWirePseudoName(name: string): string {
    return name.startsWith(":") ? name : `:${name}`;
}

/**
 * Map a fatal-path error to the HTTP/2 error code its GOAWAY carries
 * (RFC 9113 §7). Only the failure classes that actually reach the fatal path
 * get a specific code: an HPACK decode/dispatch failure is a COMPRESSION_ERROR,
 * a frame that is too small for its mandatory fields is a FRAME_SIZE_ERROR
 * (RFC 9113 §4.2), an explicit framing violation such as a HEADERS Pad Length
 * that consumes the whole payload is a PROTOCOL_ERROR, and everything else
 * (transport failure, preface-ping timeout, a locally raised typed error) is
 * INTERNAL_ERROR — the connection is closing because this endpoint failed, not
 * because the peer sent a bad frame.
 */
function goawayErrorCode(err: Error): number {
    if (err instanceof HpackError) {
        return GOAWAY_COMPRESSION_ERROR;
    }
    if (err instanceof FrameSizeError) {
        return GOAWAY_FRAME_SIZE_ERROR;
    }
    if (err instanceof FrameParseError) {
        // A RangeError cause is the decoder reading a fixed-width field past
        // the end of the payload: the frame was too SMALL, which RFC 9113
        // §4.2 classifies as FRAME_SIZE_ERROR. Every other decode failure is
        // an explicit protocol rule, hence PROTOCOL_ERROR.
        return err.cause instanceof RangeError ? GOAWAY_FRAME_SIZE_ERROR : GOAWAY_PROTOCOL_ERROR;
    }
    return GOAWAY_INTERNAL_ERROR;
}

/**
 * Normalise an error from the wire-decode/dispatch path for the fatal path.
 *
 * Errors this package already types — every `Http2Error` subclass plus the
 * HPACK layer's `HpackError` — pass through AS-IS. Anything else is a parser
 * assumption failing on hostile bytes (e.g. the raw `RangeError` a truncated
 * RST_STREAM payload raises deep inside a DataView read — decodeFrame reads
 * fixed-width fields without length validation), and per code-standards §16
 * the package's fatal path must never hand a caller an untyped error a
 * consumer cannot classify: it is normalised into `FrameParseError` ("a frame
 * could not be parsed from the wire") with the original error as `cause`.
 *
 * Scope guard: this helper is used ONLY for errors produced by decoding or
 * dispatching WIRE frames. Transport-read failures are not wire-decoder
 * errors and keep passing through the read loop's outer catch UN-wrapped —
 * a caller must be able to see the real socket/TLS error (see
 * tests/error-masking.test.ts).
 */
function toTypedFatalError(err: unknown): Error {
    if (err instanceof Error && (err instanceof Http2Error || err instanceof HpackError)) {
        return err;
    }
    const cause = err instanceof Error ? err : new Error(String(err));
    // Offset 0 = the failed frame's start within the bytes handed to the
    // parser (a RangeError carries no byte position to record).
    return new FrameParseError(0, { cause });
}

/** Concatenate two byte arrays. */
function concat(a: Bytes, b: Bytes): Bytes {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}

/** A random 64-bit opaque value for PING frames. */
function randomUint64(provider: CryptoProvider): bigint {
    const bytes = provider.randomBytes(8);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const hi = BigInt(view.getUint32(0));
    const lo = BigInt(view.getUint32(4));
    return (hi << 32n) | lo;
}

// ---------------------------------------------------------------------------
// connectHttp2
// ---------------------------------------------------------------------------

/**
 * Establish an HTTP/2 connection over an existing transport.
 *
 * Performs the connection preface (client connection preface string + SETTINGS
 * frame) and waits for the peer's SETTINGS ACK.
 */
export async function connectHttp2(options: Http2Options): Promise<Http2Connection> {
    const clock = options.clock ?? systemClock;
    // Validate + resolve the preface-ping config FIRST: an invalid option must
    // fail the connect with a typed InvalidOptionError before a single byte
    // reaches the transport. The HEADERS wire fields (padding + priority) are
    // validated by the connection constructor below — also before any byte.
    const prefacePing = new PrefacePingController(options.prefacePing, clock);
    const id = `http2_${clock.now().toString(36)}` as Http2ConnectionId;
    const timeoutMs = options.settingsAckTimeoutMs ?? DEFAULT_SETTINGS_ACK_TIMEOUT_MS;
    const provider = options.crypto;

    // The one serialization + write path for every frame this connection emits.
    const writeFrame = (frame: Frame): void => {
        const bytes = serializeFrame(frame);
        void options.transport.write(bytes).catch(() => {
            // Write failures surface on the transport's error/close path; the
            // read loop will tear down the connection.
        });
    };

    // Single frame-sending callback shared by the manager and the connection —
    // THE point where stream frames leave the connection, which is why the
    // preface ping lives here (Chrome MaybeSendPrefacePing) and not in stream
    // code: the PING (when the check fires) is written immediately before the
    // HEADERS/DATA frame it precedes, so the two are adjacent on the wire.
    const sendFrame = (frame: Frame): void => {
        const ping = prefacePing.pingBefore(frame);
        if (ping !== undefined) {
            writeFrame(ping);
        }
        writeFrame(frame);
    };

    // Connection-scoped HPACK codec pair (RFC 7541 §4: dynamic-table state is
    // per-connection). The decoder's limit is the table size we advertise to
    // the peer via SETTINGS_HEADER_TABLE_SIZE; it lives in the stream manager,
    // which decodes every inbound header block. The encoder lives on the
    // connection instance and encodes every outbound request.
    const hpackDecoder = new HpackDecoder(
        options.initialSettings?.[Http2Settings.HEADER_TABLE_SIZE] ?? DEFAULT_TABLE_SIZE_LIMIT,
    );
    const manager = createStreamManager(sendFrame, { hpackDecoder });
    const conn = new Http2ConnectionImpl(id, options, manager, sendFrame, provider, prefacePing);

    // Write the client connection preface (RFC 7540 §3.5):
    //   PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n  +  SETTINGS frame.
    await options.transport.write(CLIENT_PREFACE);
    sendFrame({
        type: FrameType.SETTINGS,
        flags: 0,
        streamId: 0 as Http2StreamId,
        ack: false,
        settings: options.initialSettings ?? {},
        ...(options.settingsOrder === undefined ? {} : { settingsOrder: options.settingsOrder }),
        ...(options.settingsGrease === true ? { grease: true } : {}),
    });

    // Optional: connection-level WINDOW_UPDATE (e.g. Chrome advertises a
    // larger connection window early to avoid flow-control stalls).
    if (options.connectionWindowUpdate !== undefined) {
        sendFrame({
            type: FrameType.WINDOW_UPDATE,
            flags: 0,
            streamId: 0 as Http2StreamId,
            windowSizeIncrement: options.connectionWindowUpdate,
        });
    }

    // Optional: PRIORITY frames (dependency tree setup). Sent after SETTINGS +
    // WINDOW_UPDATE but before the read loop starts, matching the Chrome
    // connection preface sequence.
    if (options.priorityFrames !== undefined) {
        for (const spec of options.priorityFrames) {
            sendFrame({
                type: FrameType.PRIORITY,
                flags: 0,
                streamId: spec.streamId,
                exclusive: spec.exclusive,
                streamDependency: spec.streamDependency,
                weight: spec.weight,
            });
        }
    }

    // Start consuming frames BEFORE anything else so the peer's SETTINGS and
    // ACK are processed as they arrive.
    conn.startReadLoop();

    // Do NOT gate the connection on the peer's SETTINGS-ACK: real servers
    // that acknowledge lazily (around the first request) would leave the
    // connection unusable for the whole timeout. The ACK is observed by the
    // read loop; strict callers may still use waitForSettingsAck directly.
    void conn.waitForSettingsAck(timeoutMs).catch(() => {
        // Quietly observed — see waitForSettingsAck. The connection stays
        // usable; a genuinely dead transport surfaces through the read loop.
    });
    return conn;
}
