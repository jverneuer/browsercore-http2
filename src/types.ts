/**
 * Domain types for @browsercore/http2.
 *
 * HTTP/2 framing over any duplex byte stream. This package owns NO knowledge
 * of TLS, TCP, or DNS — it composes exclusively over `@browsercore/transport`.
 */

import type { Transport } from "@browsercore/transport";
import type { Clock, CryptoProvider, EventProvider, TimerHandle } from "@browsercore/contracts";

/** Branded HTTP/2 connection identifier (opaque correlation id). */
export type Http2ConnectionId = string & { __brand: "Http2ConnectionId" };

/** Branded HTTP/2 stream identifier (must be a 31-bit unsigned integer). */
export type Http2StreamId = number & { __brand: "Http2StreamId" };

/** RFC 7540 frame types — const object + value union. */
export const FrameType = {
    DATA: 0x0,
    HEADERS: 0x1,
    PRIORITY: 0x2,
    RST_STREAM: 0x3,
    SETTINGS: 0x4,
    PUSH_PROMISE: 0x5,
    PING: 0x6,
    GOAWAY: 0x7,
    WINDOW_UPDATE: 0x8,
    CONTINUATION: 0x9,
} as const;

export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

/** RFC 7540 SETTINGS identifiers. */
export const Http2Settings = {
    HEADER_TABLE_SIZE: 0x1,
    ENABLE_PUSH: 0x2,
    MAX_CONCURRENT_STREAMS: 0x3,
    INITIAL_WINDOW_SIZE: 0x4,
    MAX_FRAME_SIZE: 0x5,
    MAX_HEADER_LIST_SIZE: 0x6,
} as const;

export type Http2SettingsKey = (typeof Http2Settings)[keyof typeof Http2Settings];

/** A resolved settings map. */
export type Http2SettingsMap = Partial<Record<Http2SettingsKey, number>>;

/** The common HTTP/2 frame header shape — discriminated by `type`. */
export interface BaseFrame {
    readonly type: FrameTypeValue;
    readonly flags: number;
    readonly streamId: Http2StreamId;
}

export interface DataFrame extends BaseFrame {
    readonly type: typeof FrameType.DATA;
    readonly payload: Uint8Array;
}

/**
 * The priority triple shared by PRIORITY frames and HEADERS frames carrying
 * the PRIORITY flag (RFC 7540 §6.2/§6.3): exclusive-dependency bit, 31-bit
 * stream dependency, 8-bit weight.
 *
 * `weight` is the on-wire byte (RFC 7540 §5.3.2: logical weight 1..256
 * encodes as wire 0..255 — the Chrome 131/140 oracle's logical weight 256 is
 * `0xff` here).
 */
export interface PriorityFields {
    readonly exclusive: boolean;
    readonly streamDependency: Http2StreamId;
    readonly weight: number;
}

export interface HeadersFrame extends BaseFrame {
    readonly type: typeof FrameType.HEADERS;
    /** `true` if the END_HEADERS flag (0x4) is set. */
    readonly endHeaders: boolean;
    /** `true` if the END_STREAM flag (0x1) is set. */
    readonly endStream: boolean;
    /** `true` if the PADDED flag (0x8) is set. */
    readonly padded: boolean;
    /**
     * Priority fields — present only when the PRIORITY flag (0x20) is set.
     * Serialized as the 5-byte block preceding the header block fragment
     * (RFC 7540 §6.2). Absent → the payload is the bare header block.
     */
    readonly priority?: PriorityFields;
    /**
     * Padding octets following the header block fragment (RFC 9113 §6.2) —
     * present only when the PADDED flag (0x8) is set; the value is EXACTLY the
     * 8-bit Pad Length field, i.e. the number of trailing zero octets AFTER
     * the field byte itself (the frame grows by `1 + padLength` octets).
     * Absent → no PADDED flag and no Pad Length byte. On the wire the padding
     * octets MUST be zero (RFC 9113 §6.2); this field carries their count, not
     * their bytes — the serializer writes the zeros itself.
     */
    readonly padLength?: number;
    readonly payload: Uint8Array;
}

export interface PriorityFrame extends BaseFrame, PriorityFields {
    readonly type: typeof FrameType.PRIORITY;
}

export interface RstStreamFrame extends BaseFrame {
    readonly type: typeof FrameType.RST_STREAM;
    readonly errorCode: number;
}

export interface SettingsFrame extends BaseFrame {
    readonly type: typeof FrameType.SETTINGS;
    /** `true` if the ACK flag (0x1) is set — payload must be empty. */
    readonly ack: boolean;
    readonly settings: Http2SettingsMap;
    /**
     * Explicit serialization order for the SETTINGS payload (impersonation).
     * When present, ONLY the settings listed here are emitted, in this id
     * order — bypassing the ascending-sort that JavaScript applies to integer
     * object keys. IDs not present in the map are skipped, and IDs in the map
     * but not in this array are silently DROPPED: real browsers send a fixed
     * setting set (Chrome 131/140 oracle: exactly 1, 2, 4, 6), and appending
     * unlisted entries would produce a frame no real client ever sends.
     * Callers wanting a setting on the wire must list it. Absent → natural
     * (sorted) key order with every setting emitted.
     */
    readonly settingsOrder?: readonly number[];
    /**
     * When `true`, prepend a GREASE setting id (RFC 8701 0x?a?a pattern) with
     * value 0 as the FIRST setting. Chrome does this in its connection preface.
     */
    readonly grease?: boolean;
}

export interface PushPromiseFrame extends BaseFrame {
    readonly type: typeof FrameType.PUSH_PROMISE;
    readonly endHeaders: boolean;
    readonly padded: boolean;
    readonly promisedStreamId: Http2StreamId;
    readonly payload: Uint8Array;
}

export interface PingFrame extends BaseFrame {
    readonly type: typeof FrameType.PING;
    /** `true` if the ACK flag (0x1) is set. */
    readonly ack: boolean;
    readonly opaqueData: bigint;
}

export interface GoawayFrame extends BaseFrame {
    readonly type: typeof FrameType.GOAWAY;
    readonly lastStreamId: Http2StreamId;
    readonly errorCode: number;
    readonly debugData: Uint8Array;
}

export interface WindowUpdateFrame extends BaseFrame {
    readonly type: typeof FrameType.WINDOW_UPDATE;
    readonly windowSizeIncrement: number;
}

export interface ContinuationFrame extends BaseFrame {
    readonly type: typeof FrameType.CONTINUATION;
    readonly endHeaders: boolean;
    readonly payload: Uint8Array;
}

/** Every HTTP/2 frame variant — exhaustive discriminated union. */
export type Frame =
    | DataFrame
    | HeadersFrame
    | PriorityFrame
    | RstStreamFrame
    | SettingsFrame
    | PushPromiseFrame
    | PingFrame
    | GoawayFrame
    | WindowUpdateFrame
    | ContinuationFrame;

/**
 * Specification for a PRIORITY frame sent during the connection preface.
 *
 * Mirrors {@link PriorityFrame} without the wire discriminants (`type`/`flags`),
 * so callers can describe dependency-tree setup concisely in {@link Http2Options}.
 */
export interface PriorityFrameSpec extends PriorityFields {
    readonly streamId: Http2StreamId;
}

/** Lifecycle state of an HTTP/2 stream. */
export type StreamState =
    | { readonly state: "idle" }
    | { readonly state: "local_reserved" }
    | { readonly state: "remote_reserved" }
    | { readonly state: "open" }
    | { readonly state: "local_half_closed" }
    | { readonly state: "remote_half_closed" }
    | { readonly state: "closed"; readonly reason: StreamCloseReason };

/** Why a stream entered the `closed` state. */
export type StreamCloseReason =
    | { readonly kind: "rst_stream"; readonly errorCode: number }
    | { readonly kind: "normal" }
    | { readonly kind: "goaway"; readonly lastStreamId: Http2StreamId };

/** A flow-control window — tracks the remaining credit for sends/receives. */
export interface FlowControlWindow {
    /** Current window size in bytes (may be negative after a WINDOW_UPDATE error). */
    readonly size: number;
    /** The initial window size agreed during SETTINGS exchange. */
    readonly initialSize: number;
}

/** Public contract for an HTTP/2 connection. */
export interface Http2Connection {
    /** Opaque identifier for logging / correlation. */
    readonly id: Http2ConnectionId;
    /** Current locally-applied settings (after the peer's SETTINGS ACK). */
    readonly settings: Http2SettingsMap;

    /**
     * Open a new stream, send request headers, and await the full response.
     * Multiplexes concurrently with other in-flight streams.
     */
    request(req: Http2Request): Promise<Http2Response>;

    /** Send a GOAWAY frame, gracefully shutting down the connection. */
    goaway(lastStreamId: Http2StreamId, errorCode: number, debugData?: Uint8Array): Promise<void>;

    /** Send a PING and await the peer's PING ACK. */
    ping(opaqueData?: bigint): Promise<bigint>;

    /** Gracefully close the connection. */
    close(): Promise<void>;

    /**
     * Resolve when the peer acknowledges our preface SETTINGS, or reject with
     * `SettingsAckTimeoutError` after `timeoutMs`. A timeout does NOT tear
     * down the connection — real servers often acknowledge lazily (around
     * the first request), so requests proceed regardless; strict callers use
     * this to observe a missing ACK. See `Http2ConnectionImpl` for details.
     */
    waitForSettingsAck(timeoutMs: number): Promise<void>;
}

/**
 * Observer fired exactly once per request, synchronously, the moment the
 * stream has decoded its response HEADERS — the point Chromium's
 * `HasReceivedResponse()` marks (net/http/http_network_transaction.cc):
 * an informational 1xx HEADERS already counts as "response received", so the
 * hook fires on the 1xx and never again for the final HEADERS. It never fires
 * when the stream ends or fails before any response HEADERS (RST_STREAM,
 * connection death, malformed block) and never for the client's own request
 * HEADERS. @browsercore/fetch uses it to tell a connection that died
 * un-served (safe to resend transparently) from one that died after response
 * headers arrived (not resendable) — `conn.request()` alone cannot express
 * that difference because it only settles once the whole response is
 * materialised.
 */
export type OnResponseHeaders = () => void;

/** A request on an HTTP/2 stream. */
export interface Http2Request {
    readonly method: string;
    readonly scheme: string;
    readonly authority: string;
    readonly path: string;
    readonly headers: ReadonlyMap<string, string>;
    readonly body: Uint8Array | undefined;
    /**
     * Optional {@link OnResponseHeaders} observer for this request. Absent →
     * zero behaviour change (no extra frames, no extra state transitions).
     * A throwing observer never breaks the connection: the request rejects
     * with `ResponseHeadersHookError` and the stream keeps consuming its
     * response so flow control stays in sync.
     */
    readonly onResponseHeaders?: OnResponseHeaders;
}

/** A single decoded header pair, in wire order (no HPACK indexing detail). */
export interface DecodedHeaderPair {
    readonly name: string;
    readonly value: string;
}

/**
 * Decoded HTTP/2 headers — the container handed to consumers after HPACK
 * decode (`Http2Response.headers`, pushed-response headers, the stream
 * manager's `"push"` event payload).
 *
 * Two views over the SAME wire data:
 *
 * - **Flat record (backward compatible):** the container IS a
 *   `ReadonlyMap<string, string>`. Its view keeps one entry per field name
 *   and is LAST-WINS for repeated fields — `get()`/`entries()` return only
 *   the last value a field carried. This is the historic behaviour, kept
 *   exactly for compatibility; RFC 9113 §8.2.3 allows a recipient to rebuild
 *   repeated fields into one comma-separated value, so consumers that only
 *   see the flat record never observe the earlier values.
 * - **Multi-value fidelity:** {@link DecodedHeaders.getHeaderValues} returns
 *   EVERY value a field carried, in wire order — the multi-`Set-Cookie` path
 *   (RFC 9113 §8.2.3: a sender MUST send multiple `Set-Cookie` fields as
 *   separate fields; they are NOT foldable into one comma-joined value).
 *
 * Pseudo-headers stay single-valued here: a block with a duplicate
 * pseudo-header field is malformed (RFC 9113 §8.3) and is rejected at
 * assembly (`MalformedHeadersError`), so this container never carries two
 * values for one pseudo-header name.
 */
export interface DecodedHeaders extends ReadonlyMap<string, string> {
    /**
     * All values for a field, in wire order. Empty array if the field is
     * absent.
     *
     * Lookup matches the field name case-insensitively (HTTP field names are
     * case-insensitive, RFC 9110 §5.1); on the HTTP/2 wire they are lowercase
     * (RFC 9113 §8.2), so passing the lowercase wire name is the norm.
     */
    getHeaderValues(name: string): readonly string[];
}

/**
 * The immutable {@link DecodedHeaders} implementation the stream manager
 * assembles after HPACK decode.
 *
 * The ordered pair list is the fidelity source, threaded from HPACK decode
 * WITHOUT deduplication; the flat record is derived from it (last-wins via
 * `Map.set`). One object, both views — no divergence is possible.
 */
export class DecodedHeadersImpl implements DecodedHeaders {
    /** Every decoded pair, in wire order — duplicates preserved. */
    private readonly orderedPairs: readonly DecodedHeaderPair[];
    /** Derived flat record: last-wins per name, first-occurrence iteration order. */
    private readonly flat: ReadonlyMap<string, string>;

    constructor(pairs: readonly DecodedHeaderPair[]) {
        this.orderedPairs = pairs;
        this.flat = new Map(pairs.map((pair) => [pair.name, pair.value] as const));
    }

    /** @inheritdoc */
    public getHeaderValues(name: string): readonly string[] {
        const needle = name.toLowerCase();
        const values: string[] = [];
        for (const pair of this.orderedPairs) {
            if (pair.name.toLowerCase() === needle) {
                values.push(pair.value);
            }
        }
        return values;
    }

    /** @inheritdoc */
    public get(key: string): string | undefined {
        return this.flat.get(key);
    }

    /** @inheritdoc */
    public has(key: string): boolean {
        return this.flat.has(key);
    }

    /** @inheritdoc */
    public get size(): number {
        return this.flat.size;
    }

    /** @inheritdoc */
    public keys(): MapIterator<string> {
        return this.flat.keys();
    }

    /** @inheritdoc */
    public values(): MapIterator<string> {
        return this.flat.values();
    }

    /** @inheritdoc */
    public entries(): MapIterator<[string, string]> {
        return this.flat.entries();
    }

    /** @inheritdoc */
    public [Symbol.iterator](): MapIterator<[string, string]> {
        return this.flat[Symbol.iterator]();
    }

    /** @inheritdoc */
    public forEach(
        callback: (value: string, key: string, map: ReadonlyMap<string, string>) => void,
        thisArg?: unknown,
    ): void {
        this.flat.forEach(callback, thisArg);
    }
}

/** A response on an HTTP/2 stream. */
export interface Http2Response {
    readonly statusCode: number;
    /**
     * Decoded response headers. Flat view is LAST-WINS for repeated fields
     * (backward compatible); `getHeaderValues(name)` returns every value in
     * wire order — see {@link DecodedHeaders}.
     */
    readonly headers: DecodedHeaders;
    readonly body: Uint8Array;
}

// ---------------------------------------------------------------------------
// Clock (canonical — declared once in @browsercore/contracts, never locally)
// ---------------------------------------------------------------------------

// The Clock interface is imported from @browsercore/contracts (0.2.6) — THE
// canonical time source for the entire stack (replaceability audit 2026-11-16,
// remediation item #6: five package-local Clock shapes collapsed onto one).
// http2 previously declared a local { now, setTimeout(cb, ms), clearTimeout }
// subset here with the runtime's timer token exposed; it now binds the full
// canonical shape — ms-first setTimeout returning an opaque TimerHandle, plus
// monotonic()/sleep() from the same seam.

/**
 * The default, platform-backed clock — the platform globals (`Date.now()`,
 * `performance.now()`, global timers), implementing the full canonical
 * {@link Clock} shape.
 */
export const systemClock: Clock = {
    now: () => Date.now(),
    monotonic: () => performance.now(),
    sleep: (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }),
    setTimeout: (ms: number, fn: () => void) => setTimeout(fn, ms),
    clearTimeout: (handle: TimerHandle) => {
        // TimerHandle is deliberately opaque; the default narrows it back to
        // the concrete runtime timer token so the global clearTimeout accepts it.
        clearTimeout(handle as NodeJS.Timeout);
    },
};

/**
 * Configuration for the optional Chrome-style preface-PING connection check
 * (Chromium 140 net/spdy/spdy_session.cc: MaybeSendPrefacePing /
 * WritePingFrame / CheckPingStatus; idle default kDefaultConnectionAtRiskOfLossSeconds,
 * hung default kHungIntervalSeconds).
 *
 * Absent/undefined → the check is OFF and connection behaviour is byte-for-byte
 * identical to before. Present (even `{}`) → ON with the documented defaults.
 * Both values must be non-negative finite numbers of milliseconds — anything
 * else makes `connectHttp2` reject with `InvalidOptionError` before any byte
 * is written.
 */
export interface PrefacePingOptions {
    /** Send a PING before HEADERS/DATA when no frame was read for this long. Default 10_000 ms. */
    readonly idleMs?: number;
    /** Treat the connection as dead when nothing is read for this long after the PING. Default 10_000 ms. */
    readonly hungMs?: number;
}

/** Options for {@link connectHttp2}. */
export interface Http2Options {
    /** The underlying byte-stream transport (already connected). */
    readonly transport: Transport;
    /** Initial local settings to advertise in the connection preface. */
    readonly initialSettings?: Http2SettingsMap;
    /** Maximum concurrent outbound streams (from peer's SETTINGS). Default 100. */
    readonly maxConcurrentStreams?: number;
    /** Timeout for receiving the peer's SETTINGS ACK. Default 5000ms. */
    readonly settingsAckTimeoutMs?: number;
    /**
     * Clock for protocol timeouts + id generation — the canonical `Clock`
     * from `@browsercore/contracts` (ms-first `setTimeout(ms, fn)` returning
     * an opaque `TimerHandle`; `monotonic()`/`sleep()` share the seam).
     * Defaults to {@link systemClock} — the platform globals. Inject a
     * deterministic clock in tests.
     */
    readonly clock?: Clock;
    /**
     * Crypto provider for non-protocol randomness (e.g. PING opaque data).
     * Required for dependency injection — the package performs zero runtime
     * imports of `@browsercore/crypto`, so the caller must supply a concrete
     * `CryptoProvider` (e.g. the singleton exported by that package).
     */
    readonly crypto: CryptoProvider;

    // --- impersonation: connection preface shape ---------------------------

    /**
     * Explicit serialization order for the preface SETTINGS frame. Controls the
     * on-wire byte order of setting ids — critical for fingerprint fidelity.
     * Absent → natural (sorted) key order.
     */
    readonly settingsOrder?: readonly number[];
    /** Insert a GREASE setting id first in the preface SETTINGS frame. */
    readonly settingsGrease?: boolean;
    /**
     * Connection-level WINDOW_UPDATE increment to send after the preface
     * SETTINGS. Chrome advertises a larger connection window (e.g. 1 572 864
     * − 65 535) early to avoid flow-control stalls.
     */
    readonly connectionWindowUpdate?: number;
    /**
     * PRIORITY frames to send after the preface SETTINGS + WINDOW_UPDATE but
     * before the read loop starts. Chrome sends several to set up its
     * dependency tree (e.g. stream 0 weight 256, stream 3 dependent on 0).
     */
    readonly priorityFrames?: readonly PriorityFrameSpec[];

    // --- impersonation: header block shape --------------------------------

    /**
     * Order of pseudo-headers (`:method`, `:path`, `:scheme`, `:authority`) in
     * request HEADERS frames. Entries may be written with or without the
     * leading colon — profiles declare bare names (`"method"`), wire names are
     * colon-prefixed (`":method"`); both spellings reach the wire in the given
     * order. Absent → the RFC 7540 §8.1.2 default order
     * (`:method :scheme :authority :path`).
     */
    readonly pseudoHeaderOrder?: readonly string[];
    /**
     * Priority fields for request HEADERS frames. When present, every request
     * HEADERS frame sets the PRIORITY flag (0x20) and carries the 5-byte
     * priority block before the header block fragment (RFC 7540 §6.2) — the
     * Chrome 131/140 oracle sends flags 0x25 with
     * `{ exclusive: true, streamDependency: 0, weight: 0xff }` (logical weight
     * 256). Absent → HEADERS without the flag or block (backwards compatible).
     */
    readonly initialPriority?: PriorityFields;
    /**
     * Padding octets appended to every request HEADERS frame (RFC 9113 §6.2):
     * when set to 1..255 every request HEADERS sets the PADDED flag (0x8) and
     * carries the Pad Length byte (the same value) followed by that many zero
     * octets after the header block fragment — the frame grows by
     * `1 + headersPadding` octets. `0`/absent → no PADDED flag, no Pad Length
     * byte (the default wire shape).
     *
     * Profile note: the Chrome 131/140 oracle captures show Chrome's request
     * HEADERS WITHOUT the PADDED flag (flags 0x25 — see
     * browsercore-testing captures/chrome-131/oracle_capture.reference.json),
     * and Chromium 140 never pads HEADERS (quiche's SpdyHeadersIR carries
     * padding fields, but `set_padding_len` has no call sites in
     * net/spdy/spdy_session.cc), so Chrome-mirroring profiles leave this
     * unset. The knob exists for profiles whose own capture data declares
     * padding.
     *
     * Must be an integer 0..255 (the Pad Length field is one byte — RFC 9113
     * §6.2); anything else rejects `connectHttp2` with `InvalidOptionError`
     * before a single byte reaches the transport.
     */
    readonly headersPadding?: number;
    /**
     * Order of regular (non-pseudo) headers in request HEADERS frames. Headers
     * named here are emitted first (in this order); any remaining headers
     * follow in their original insertion order. Absent → insertion order.
     */
    readonly headerOrder?: readonly string[];

    // --- impersonation: HPACK encoder configuration -----------------------

    /** Max HPACK dynamic table size for the request encoder. Default 4096. */
    readonly hpackMaxTableSize?: number;
    /** Whether to Huffman-encode header string literals. Default true. */
    readonly hpackHuffman?: boolean;
    /**
     * Whether to use incremental indexing for regular (non-pseudo) headers.
     * Default false (safe default — no-indexing literals).
     */
    readonly hpackIndexing?: boolean;

    // --- optional Chrome-style connection check ------------------------------

    /**
     * Opt-in Chrome-style preface-PING connection check — mirrors Chromium's
     * MaybeSendPrefacePing so a request sent after an idle period is preceded
     * by the same frame a real browser would send. Before the connection
     * writes a stream's HEADERS frame or a DATA frame with a non-empty
     * payload, if no frame has been READ for `idleMs` it first writes a PING
     * (stream 0, flags 0, opaque data = a per-connection counter starting at
     * 1, incremented for each such PING) and continues immediately — it does
     * NOT wait for the ACK. Any inbound frame (SETTINGS, PING ACK, DATA,
     * WINDOW_UPDATE, …) counts as read activity; writes never count. If
     * nothing is read for `hungMs` after the PING, the connection is torn
     * down through the fatal path and every in-flight request rejects with
     * `Http2PingTimeoutError` (Chromium's ERR_HTTP2_PING_FAILED). At most one
     * such PING is in flight; its matching ACK disarms the hung check; while
     * unacknowledged the check re-arms after each evaluation exactly like
     * Chromium's `SpdySession::CheckPingStatus` — inbound frames postpone the
     * drain, they never cancel it; the public `ping()` API and
     * server-initiated PING answers are unaffected.
     *
     * Absent/undefined → OFF (zero change for existing callers); `{}` → ON
     * with both defaults (10 000 ms — Chromium's
     * kDefaultConnectionAtRiskOfLossSeconds / kHungIntervalSeconds).
     */
    readonly prefacePing?: PrefacePingOptions;
    /**
     * Event provider for connection-level signals (SETTINGS ACK, PING ACK,
     * GOAWAY, stream lifecycle). Injected by the application entrypoint
     * (e.g. browsersmith passes the Node EventEmitter-backed provider).
     * Decouples the stream manager from `node:events`.
     *
     * Required — this package provides no fallback. Inject the runtime
     * EventProvider via the composition root (browsersmith).
     */
    readonly events: EventProvider;
}
