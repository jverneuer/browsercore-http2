/**
 * Chrome-style preface-PING connection check (opt-in `prefacePing` option).
 *
 * Mirrors Chromium 140 net/spdy/spdy_session.cc (MaybeSendPrefacePing /
 * WritePingFrame / CheckPingStatus): before a session writes HEADERS or a
 * DATA frame with a non-empty payload, if no frame has been READ for 10 s it
 * first writes a PING and continues immediately; if nothing is then read for
 * 10 s the session is drained (ERR_HTTP2_PING_FAILED). The PING opaque data is
 * a per-connection counter starting at 1, incremented per non-ACK preface
 * PING; at most one such ping is in flight; any inbound frame counts as read
 * activity; writes never count.
 *
 * Everything runs over the in-memory FakeTransport pair against a scripted
 * peer, with a MANUAL Clock: monotonic time moves only through `advance()`,
 * so idle/hung windows are deterministic (no real sleeping). Written frames
 * are parsed from the byte stream with the package's own frame parser, which
 * lets the tests assert exact wire order (PING immediately before HEADERS).
 */

import { describe, expect, it } from "vitest";
import { testCrypto as crypto } from "./fake-transport.js";
import { createFakeTransportPair, type FakeTransport } from "./fake-transport.js";
import { connectHttp2 } from "../src/connection.js";
import { parseFrame, parseFrameHeader, serializeFrame, FRAME_HEADER_LENGTH } from "../src/frame/frame.js";
import { encodeHeaders } from "../src/hpack/hpack.js";
import {
    FrameType,
    Http2Settings,
    Http2ConnectionImpl,
    type Clock,
    type Frame,
    type Http2Connection,
    type Http2Request,
    type Http2Response,
    type Http2StreamId,
    type PrefacePingOptions,
    type TimerHandle,
} from "../src/index.js";
import { ConnectionClosedError, Http2PingTimeoutError, InvalidOptionError } from "../src/index.js";
import { createMockEventProvider } from "./test-helpers.js";

// ---------------------------------------------------------------------------
// deterministic manual Clock
// ---------------------------------------------------------------------------

/** A {@link Clock} whose monotonic time only moves through `advance()`. */
interface ManualClock extends Clock {
    /** Move monotonic time forward, firing every timer due at or before the new instant. */
    advance(ms: number): void;
    /** Number of timers currently scheduled (0 once the hung check is disarmed). */
    pendingTimers(): number;
}

interface ManualTimer {
    at: number;
    readonly fn: () => void;
}

function createManualClock(): ManualClock {
    let monotonicMs = 0;
    let nextToken = 0;
    const scheduled = new Map<TimerHandle, ManualTimer>();
    return {
        now: () => 0,
        monotonic: () => monotonicMs,
        // Not consumed by the code under test (the read loop parks on the fake
        // transport, timers are manual); provided for Clock completeness.
        sleep: (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }),
        setTimeout: (ms: number, fn: () => void) => {
            const token = nextToken;
            nextToken += 1;
            const handle: TimerHandle = { token };
            scheduled.set(handle, { at: monotonicMs + ms, fn });
            return handle;
        },
        clearTimeout: (handle) => {
            scheduled.delete(handle);
        },
        advance: (ms: number) => {
            const target = monotonicMs + ms;
            // Fire due timers earliest-first, each AT its own instant, so
            // deadline math inside a callback sees the exact fire time.
            for (;;) {
                let due: { handle: TimerHandle; timer: ManualTimer } | undefined;
                for (const [handle, timer] of scheduled) {
                    if (timer.at <= target && (due === undefined || timer.at < due.timer.at)) {
                        due = { handle, timer };
                    }
                }
                if (due === undefined) {
                    break;
                }
                scheduled.delete(due.handle);
                monotonicMs = due.timer.at;
                due.timer.fn();
            }
            monotonicMs = target;
        },
        pendingTimers: () => scheduled.size,
    };
}

// ---------------------------------------------------------------------------
// scripted peer + harness
// ---------------------------------------------------------------------------

const STREAM0 = 0 as Http2StreamId;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** One macrotask — enough for the client's read-loop microtasks to settle. */
const tick = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

/** Settle the event loop until `condition` holds (or the test times out). */
async function settleUntil(condition: () => boolean): Promise<void> {
    while (!condition()) {
        await tick();
    }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}

/** Read one full frame from the client->server byte stream (frames may coalesce). */
async function readPeerFrame(server: FakeTransport): Promise<Frame> {
    while (server.readBuffer.length < FRAME_HEADER_LENGTH) {
        server.readBuffer = concatBytes(server.readBuffer, await server.read());
    }
    const header = parseFrameHeader(server.readBuffer);
    const total = FRAME_HEADER_LENGTH + header.length;
    while (server.readBuffer.length < total) {
        server.readBuffer = concatBytes(server.readBuffer, await server.read());
    }
    const frame = parseFrame(server.readBuffer.subarray(0, total));
    server.readBuffer = server.readBuffer.subarray(total);
    return frame;
}

/** A scripted peer: completes the handshake, then serves frames on demand. */
interface Peer {
    /** Next frame the client wrote (parks until it arrives). */
    read(): Promise<Frame>;
    /** Write a frame to the client. */
    write(frame: Frame): Promise<void>;
    /** Resolves once the handshake (including the client's SETTINGS ACK drain) is done. */
    handshake: Promise<void>;
}

function startPeer(server: FakeTransport): Peer {
    const handshake = (async () => {
        const preface = await server.read();
        expect(textDecoder.decode(preface)).toBe("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
        const clientSettings = await readPeerFrame(server);
        expect(clientSettings.type).toBe(FrameType.SETTINGS);
        await server.write(
            serializeFrame({
                type: FrameType.SETTINGS,
                flags: 0,
                streamId: STREAM0,
                ack: false,
                settings: {},
            }),
        );
        await server.write(
            serializeFrame({
                type: FrameType.SETTINGS,
                flags: 0x1,
                streamId: STREAM0,
                ack: true,
                settings: {},
            }),
        );
        // The manager answers our SETTINGS with a SETTINGS ACK — the
        // handshake's last client frame. Drain it so tests read only real
        // traffic, and assert it IS the ACK (nothing else may precede it).
        await tick();
        const ack = await readPeerFrame(server);
        expect(ack.type).toBe(FrameType.SETTINGS);
        expect((ack.flags & 0x1) !== 0).toBe(true);
    })();
    return {
        read: () => readPeerFrame(server),
        write: (frame: Frame) => server.write(serializeFrame(frame)),
        handshake,
    };
}

/** Serve a request stream the way a minimal server does: HEADERS(200) + DATA(END_STREAM). */
async function respond(write: (frame: Frame) => Promise<void>, streamId: Http2StreamId): Promise<void> {
    await write({
        type: FrameType.HEADERS,
        flags: 0x4,
        streamId,
        endHeaders: true,
        endStream: false,
        padded: false,
        payload: encodeHeaders(new Map<string, string>([[":status", "200"]])),
    });
    await write({
        type: FrameType.DATA,
        flags: 0x1,
        streamId,
        payload: textEncoder.encode("ok"),
    });
}

const GET = (path: string, body?: Uint8Array): Http2Request => ({
    method: "GET",
    scheme: "https",
    authority: "example.com",
    path,
    headers: new Map<string, string>(),
    body,
});

async function startConnection(config: {
    clock: ManualClock;
    prefacePing?: PrefacePingOptions;
}): Promise<{ peer: Peer; conn: Http2ConnectionImpl; client: FakeTransport; server: FakeTransport }> {
    const { client, server } = createFakeTransportPair();
    const peer = startPeer(server);
    // connectHttp2 always constructs the concrete impl; the typed view is what
    // white-box assertions in these tests read (e.g. manager listener counts).
    const conn = (await connectHttp2({
        transport: client,
        crypto,
        events: createMockEventProvider(),
        clock: config.clock,
        ...(config.prefacePing === undefined ? {} : { prefacePing: config.prefacePing }),
    })) as Http2ConnectionImpl;
    await peer.handshake;
    return { peer, conn, client, server };
}

/**
 * Send a request and serve it a response. Asserts the FIRST frame written is
 * the request HEADERS — so any use of this helper on an idle-past-idleMs
 * connection doubles as a "no PING was written" assertion.
 */
async function requestAndRespond(
    peer: Peer,
    conn: Http2Connection,
    path: string,
    body?: Uint8Array,
): Promise<Http2Response> {
    const req = conn.request(GET(path, body));
    const headers = await peer.read();
    expect(headers.type).toBe(FrameType.HEADERS);
    await respond(peer.write, headers.streamId);
    return await req;
}

/**
 * Read frames until `predicate` matches. Only WINDOW_UPDATE and SETTINGS
 * frames may be skipped (they legitimately trail responses and settings
 * exchanges); anything else fails loudly so order assertions stay honest.
 */
async function readFrameWhere(
    peer: Peer,
    predicate: (frame: Frame) => boolean,
    waitingFor: string,
): Promise<Frame> {
    for (;;) {
        const frame = await peer.read();
        if (predicate(frame)) {
            return frame;
        }
        if (frame.type !== FrameType.WINDOW_UPDATE && frame.type !== FrameType.SETTINGS) {
            throw new Error(`unexpected frame type ${frame.type} while waiting for ${waitingFor}`);
        }
    }
}

/** A PING frame carrying opaque data, as written by the client preface check. */
const isClientPing = (frame: Frame): boolean => frame.type === FrameType.PING && !frame.ack;

// ---------------------------------------------------------------------------
// tests — numbered per the spec case list
// ---------------------------------------------------------------------------

describe("preface PING (opt-in Chrome-style connection check)", () => {
    it("1. option absent: an idle session then a request writes no PING (off by default)", async () => {
        const clock = createManualClock();
        const { peer, conn, client } = await startConnection({ clock });
        // Far past any idle threshold — proves absence, not timing luck.
        clock.advance(60_000);
        const res = await requestAndRespond(peer, conn, "/plain");
        expect(res.statusCode).toBe(200);
        expect(res.headers.get(":status")).toBe("200");
        await conn.close();
        void client;
    });

    it("2. enabled, idle below idleMs: no PING — HEADERS are written normally", async () => {
        const clock = createManualClock();
        const { peer, conn, client } = await startConnection({
            clock,
            prefacePing: { idleMs: 1_000, hungMs: 10_000 },
        });
        clock.advance(999); // last-read anchored by the handshake at monotonic 0
        const res = await requestAndRespond(peer, conn, "/warm");
        expect(res.statusCode).toBe(200);
        await conn.close();
        void client;
    });

    it("3. enabled, idle beyond idleMs: exactly one PING (stream 0, flags 0, opaque 1n) immediately before HEADERS", async () => {
        const clock = createManualClock();
        const { peer, conn, client } = await startConnection({ clock, prefacePing: {} });
        clock.advance(10_001); // defaults: idle 10_000 — one ms past the threshold
        const req = conn.request(GET("/cold"));
        const ping = await peer.read();
        expect(ping).toMatchObject({ type: FrameType.PING, flags: 0, streamId: 0, ack: false, opaqueData: 1n });
        // Consecutive raw reads: the very next frame is the request HEADERS —
        // PING and HEADERS are adjacent on the wire, nothing in between.
        const headers = await peer.read();
        expect(headers.type).toBe(FrameType.HEADERS);
        await respond(peer.write, headers.streamId);
        expect((await req).statusCode).toBe(200);
        await conn.close();
        void client;
    });

    it("4. the counter increments across ACK-separated idle periods: 1n, 2n, 3n", async () => {
        const clock = createManualClock();
        const { peer, conn, client } = await startConnection({
            clock,
            prefacePing: { idleMs: 100, hungMs: 60_000 },
        });
        for (const expectedOpaque of [1n, 2n, 3n]) {
            clock.advance(101); // idle past idleMs since the handshake/response reads
            const req = conn.request(GET(`/n${expectedOpaque}`));
            const ping = await readFrameWhere(peer, isClientPing, "the preface PING");
            expect(ping).toMatchObject({ flags: 0, streamId: 0, ack: false, opaqueData: expectedOpaque });
            const headers = await peer.read();
            expect(headers.type).toBe(FrameType.HEADERS);
            // ACK the preface ping FIRST, then serve the request — the next
            // idle period starts with the in-flight state cleared.
            await peer.write({
                type: FrameType.PING,
                flags: 0x1,
                streamId: STREAM0,
                ack: true,
                opaqueData: expectedOpaque,
            });
            await respond(peer.write, headers.streamId);
            expect((await req).statusCode).toBe(200);
        }
        await conn.close();
        void client;
    });

    it("5. a request while the preface ping is still in flight sends no second PING — HEADERS still written", async () => {
        const clock = createManualClock();
        // Large hungMs so the armed hung check cannot fire during this test.
        const { peer, conn, client } = await startConnection({
            clock,
            prefacePing: { idleMs: 100, hungMs: 60_000 },
        });
        clock.advance(101);
        const reqA = conn.request(GET("/a"));
        expect(await peer.read()).toMatchObject({ type: FrameType.PING, ack: false, opaqueData: 1n });
        const headersA = await peer.read();
        expect(headersA.type).toBe(FrameType.HEADERS);
        // Idle again while ping 1n is still unACKed — then a second request.
        clock.advance(500);
        const reqB = conn.request(GET("/b"));
        // Raw consecutive read: HEADERS comes straight after HEADERS_A — no
        // second PING was injected while one is in flight.
        const headersB = await peer.read();
        expect(headersB.type).toBe(FrameType.HEADERS);
        await respond(peer.write, headersA.streamId);
        await respond(peer.write, headersB.streamId);
        expect((await reqA).statusCode).toBe(200);
        expect((await reqB).statusCode).toBe(200);
        await conn.close();
        void client;
    });

    it("6. a matching PING ACK clears the in-flight ping and disarms the hung check", async () => {
        const clock = createManualClock();
        const { peer, conn, client } = await startConnection({ clock, prefacePing: {} });
        clock.advance(10_001);
        const req = conn.request(GET("/acked"));
        expect(await peer.read()).toMatchObject({ type: FrameType.PING, opaqueData: 1n });
        const headers = await peer.read();
        expect(headers.type).toBe(FrameType.HEADERS);
        await peer.write({ type: FrameType.PING, flags: 0x1, streamId: STREAM0, ack: true, opaqueData: 1n });
        await respond(peer.write, headers.streamId);
        expect((await req).statusCode).toBe(200);
        await tick();
        // ACK processed: the hung check is disarmed — nothing is pending.
        expect(clock.pendingTimers()).toBe(0);
        // A stray ACK while nothing is in flight is ignored (no state, no timer).
        await peer.write({
            type: FrameType.PING,
            flags: 0x1,
            streamId: STREAM0,
            ack: true,
            opaqueData: 0xdeadn,
        });
        await tick();
        expect(clock.pendingTimers()).toBe(0);
        // Time passing is harmless, and the counter continued past the ACKed 1n.
        clock.advance(60_000);
        const req2 = conn.request(GET("/still-alive"));
        expect(await readFrameWhere(peer, isClientPing, "the second preface PING")).toMatchObject({
            opaqueData: 2n,
        });
        const headers2 = await peer.read();
        expect(headers2.type).toBe(FrameType.HEADERS);
        await peer.write({ type: FrameType.PING, flags: 0x1, streamId: STREAM0, ack: true, opaqueData: 2n });
        await respond(peer.write, headers2.streamId);
        expect((await req2).statusCode).toBe(200);
        await conn.close();
        void client;
    });

    it("7. hung: nothing read past hungMs tears the connection down with Http2PingTimeoutError", { timeout: 5_000 }, async () => {
        // The tight timeout is deliberate: when the feature is removed this
        // test must fail fast (the request would never settle), keeping the
        // removal-proof run quick instead of stalling for the default 30 s.
        const clock = createManualClock();
        const { peer, conn, client } = await startConnection({
            clock,
            prefacePing: { idleMs: 100, hungMs: 200 },
        });
        // Single recording reader: every frame the client writes lands in
        // `seen` in wire order — absence of writes is directly assertable.
        const seen: Frame[] = [];
        const reader = (async () => {
            for (;;) {
                seen.push(await peer.read());
            }
        })().catch(() => {
            // Transport closed at the end of the test — the reader's normal exit.
        });
        clock.advance(101);
        const req = conn.request(GET("/dead-peer"));
        await settleUntil(() => seen.length >= 2);
        expect(seen[0]).toMatchObject({ type: FrameType.PING, ack: false, opaqueData: 1n });
        expect(seen[1]?.type).toBe(FrameType.HEADERS);
        // No ACK, no response — the peer is a black hole. The last read (the
        // handshake) predates the ping, so the silence clause drains at the
        // first evaluation (ping send + hungMs); asserting after hungMs + 1
        // pins the teardown for good.
        clock.advance(201); // hung check expires
        const err: unknown = await req.then(
            () => undefined,
            (e: unknown) => e,
        );
        expect(err instanceof Http2PingTimeoutError).toBe(true);
        if (!(err instanceof Http2PingTimeoutError)) {
            throw new Error("expected Http2PingTimeoutError");
        }
        expect(err.idleMs).toBe(100);
        expect(err.hungMs).toBe(200);
        await tick();
        // Teardown emits its best-effort GOAWAY before ending the connection:
        // the last processed stream (1) and INTERNAL_ERROR for a peer this
        // endpoint itself declared dead (RFC 9113 §6.8).
        expect(seen.length).toBe(3);
        expect(seen[2]).toMatchObject({
            type: FrameType.GOAWAY,
            lastStreamId: 1 as Http2StreamId,
            errorCode: 0x2,
        });
        // The FATAL path also removes the pingAck listener (same rule as close).
        expect(conn.manager.listenerCount("pingAck")).toBe(0);
        // The dead connection refuses new work with the closed-connection error.
        await expect(conn.request(GET("/after-death"))).rejects.toBeInstanceOf(ConnectionClosedError);
        // close() post-fatal is a no-op; shut the transport to end the reader.
        await client.close();
        void reader;
    });

    it("8. a non-ACK inbound frame after the PING postpones the hung drain but never cancels it", async () => {
        // Chromium's CheckPingStatus re-arms while the ping is unacknowledged:
        // an inbound frame refreshes last-read (postponing the drain to
        // last-read + hungMs) but the check stays pending and drains the
        // connection once nothing has been read since its previous evaluation.
        const clock = createManualClock();
        const { peer, conn, client } = await startConnection({
            clock,
            prefacePing: { idleMs: 100, hungMs: 10_000 },
        });
        clock.advance(101);
        const req = conn.request(GET("/alive-peer"));
        expect(await peer.read()).toMatchObject({ type: FrameType.PING, opaqueData: 1n });
        const headers = await peer.read();
        expect(headers.type).toBe(FrameType.HEADERS);
        await respond(peer.write, headers.streamId);
        expect((await req).statusCode).toBe(200);
        await tick(); // response reads anchor lastRead at 101; ping 1n still un-ACKed
        // Inbound traffic 5s later — a server SETTINGS and a server PING. Both
        // count as read activity; both keep their today answers.
        clock.advance(5_000); // monotonic 5_101
        await peer.write({
            type: FrameType.SETTINGS,
            flags: 0,
            streamId: STREAM0,
            ack: false,
            settings: { [Http2Settings.MAX_CONCURRENT_STREAMS]: 7 },
        });
        await peer.write({
            type: FrameType.PING,
            flags: 0,
            streamId: STREAM0,
            ack: false,
            opaqueData: 0x1234n,
        });
        await tick(); // the client reads both (lastRead := 5_101) and answers
        const settingsAck = await readFrameWhere(
            peer,
            (frame) => frame.type === FrameType.SETTINGS && (frame.flags & 0x1) !== 0,
            "the SETTINGS ACK",
        );
        expect(settingsAck).toMatchObject({ streamId: 0 });
        expect(await readFrameWhere(peer, (frame) => frame.type === FrameType.PING && frame.ack, "the PING ACK"))
            .toMatchObject({ ack: true, opaqueData: 0x1234n });
        // A second request stays in flight, unanswered, so the eventual drain
        // surfaces as its rejection reason.
        const req2 = conn.request(GET("/doomed-later"));
        const headers2 = await peer.read();
        expect(headers2.type).toBe(FrameType.HEADERS); // idle check: 5_101 == lastRead → no ping
        // First evaluation at ping-send + hungMs = 10_101: read silence is only
        // 5_000 and the SETTINGS read postdates the previous check → re-arm.
        clock.advance(5_000);
        expect(clock.pendingTimers()).toBe(1); // still pending — postponed, not cancelled
        // Second evaluation at last-read + hungMs = 15_101: nothing has been
        // read since the first evaluation → drain.
        clock.advance(5_000);
        await expect(req2).rejects.toBeInstanceOf(Http2PingTimeoutError);
        // The dead connection refuses new work with the closed-connection error.
        await expect(conn.request(GET("/after-death"))).rejects.toBeInstanceOf(ConnectionClosedError);
        await client.close();
    });

    it("9. close() with a hung check pending: nothing fires afterwards, no error after close", async () => {
        const clock = createManualClock();
        const { peer, conn } = await startConnection({
            clock,
            prefacePing: { idleMs: 100, hungMs: 5_000 },
        });
        const seen: Frame[] = [];
        const reader = (async () => {
            for (;;) {
                seen.push(await peer.read());
            }
        })().catch(() => {
            // conn.close() shuts the transport — the reader's normal exit.
        });
        clock.advance(101);
        const req = conn.request(GET("/closing"));
        await settleUntil(() => seen.length >= 2);
        expect(seen[0]).toMatchObject({ type: FrameType.PING, opaqueData: 1n });
        expect(seen[1]?.type).toBe(FrameType.HEADERS);
        // Hung check still armed (the manual clock holds exactly that timer).
        expect(clock.pendingTimers()).toBe(1);
        // The pingAck listener is registered exactly once (white-box: the
        // manager is exposed on the concrete class for this assertion).
        expect(conn.manager.listenerCount("pingAck")).toBe(1);
        await conn.close();
        // close() disarmed the hung check AND removed the pingAck listener:
        // no timer and none of our listeners survive the connection.
        expect(clock.pendingTimers()).toBe(0);
        expect(conn.manager.listenerCount("pingAck")).toBe(0);
        // The in-flight request was rejected by the close — NOT by a ping timeout.
        await expect(req).rejects.toBeInstanceOf(ConnectionClosedError);
        await settleUntil(() => seen.length >= 3); // drain close()'s own GOAWAY
        expect(seen[2]?.type).toBe(FrameType.GOAWAY);
        // Advancing far past idleMs + hungMs fires nothing: no teardown work,
        // no retry PING, nothing on the wire beyond the close's GOAWAY.
        clock.advance(30_000);
        await tick();
        expect(seen.length).toBe(3);
        void reader;
    });

    it("9b. close() with a RE-ARMED hung check pending: the re-armed timer is cleared, nothing fires afterwards", async () => {
        // The hung check survives its first evaluation when the connection
        // showed read activity (it re-arms). Closing the connection must
        // clear even THAT re-armed timer — no timer and no listener of ours
        // survives close, so advancing the clock afterwards fires nothing.
        const clock = createManualClock();
        const { peer, conn } = await startConnection({
            clock,
            prefacePing: { idleMs: 100, hungMs: 5_000 },
        });
        const seen: Frame[] = [];
        const reader = (async () => {
            for (;;) {
                seen.push(await peer.read());
            }
        })().catch(() => {
            // conn.close() shuts the transport — the reader's normal exit.
        });
        clock.advance(101);
        const req = conn.request(GET("/closing-rearmed"));
        await settleUntil(() => seen.length >= 2);
        expect(seen[0]).toMatchObject({ type: FrameType.PING, opaqueData: 1n });
        expect(seen[1]?.type).toBe(FrameType.HEADERS);
        await respond(peer.write, (seen[1] as Extract<Frame, { type: typeof FrameType.HEADERS }>).streamId);
        expect((await req).statusCode).toBe(200);
        await tick(); // lastRead anchored at 101; ping 1n still un-ACKed
        // An unrelated inbound frame 1s later: read activity since the ping.
        clock.advance(1_000); // monotonic 1_101
        await peer.write({
            type: FrameType.SETTINGS,
            flags: 0,
            streamId: STREAM0,
            ack: false,
            settings: { [Http2Settings.MAX_CONCURRENT_STREAMS]: 7 },
        });
        await tick(); // client reads it (lastRead := 1_101) and answers
        // First evaluation at 101 + 5_000 = 5_101: read silence is only 4_000
        // and the SETTINGS read postdates the previous check → RE-ARM, which
        // schedules the next evaluation at 1_101 + 5_000 = 6_101.
        clock.advance(4_000);
        expect(clock.pendingTimers()).toBe(1); // the re-armed check is pending
        expect(conn.manager.listenerCount("pingAck")).toBe(1);
        await conn.close();
        // close() cleared even the RE-ARMED timer and the pingAck listener.
        expect(clock.pendingTimers()).toBe(0);
        expect(conn.manager.listenerCount("pingAck")).toBe(0);
        // The close rejected the request normally — NOT with a ping timeout.
        // (req already resolved; this proves close() alone rejects new work.)
        await expect(conn.request(GET("/after-close"))).rejects.toBeInstanceOf(ConnectionClosedError);
        // The response's WINDOW_UPDATEs and the SETTINGS-ACK answer trail in
        // the wire; judge by the significant prefix (PING, HEADERS, then
        // close()'s GOAWAY) — the same background rules as readFrameWhere.
        const significant = (): Frame[] =>
            seen.filter((frame) => frame.type !== FrameType.WINDOW_UPDATE && frame.type !== FrameType.SETTINGS);
        await settleUntil(() => significant().length >= 3);
        expect(significant()[2]?.type).toBe(FrameType.GOAWAY);
        // Far past idleMs + hungMs the cleared re-armed evaluation fires
        // nothing: no teardown, no events, nothing on the wire beyond the GOAWAY.
        clock.advance(60_000);
        await tick();
        expect(significant().length).toBe(3);
        void reader;
    });

    it("10. non-empty DATA after idle rides behind one PING; an empty-body request emits no DATA frame to ping", async () => {
        const clock = createManualClock();
        const { peer, conn } = await startConnection({ clock, prefacePing: {} });
        clock.advance(10_001);
        // Non-empty body: HEADERS and DATA both leave as stream frames.
        const req = conn.request(GET("/upload", new Uint8Array(16)));
        expect(await peer.read()).toMatchObject({ type: FrameType.PING, opaqueData: 1n });
        const headers = await peer.read();
        expect(headers.type).toBe(FrameType.HEADERS);
        const data = await peer.read();
        expect(data.type).toBe(FrameType.DATA);
        if (data.type !== FrameType.DATA) {
            throw new Error("expected the third frame to be DATA");
        }
        expect(data.payload.length).toBe(16);
        expect((data.flags & 0x1) !== 0).toBe(true); // END_STREAM rode the DATA
        await respond(peer.write, headers.streamId);
        expect((await req).statusCode).toBe(200);
        // ACK the preface ping so the next idle period starts clean. The tick
        // makes the ORDER deterministic: the client must process the ACK
        // (refreshing last-read at THIS monotonic instant) before the advance.
        await peer.write({ type: FrameType.PING, flags: 0x1, streamId: STREAM0, ack: true, opaqueData: 1n });
        await tick();
        clock.advance(10_001);
        // Empty body (`new Uint8Array(0)`): END_STREAM folds into HEADERS and
        // NO DATA frame exists — so nothing DATA-shaped can trigger a ping.
        const seen: Frame[] = [];
        const reader = (async () => {
            for (;;) {
                seen.push(await peer.read());
            }
        })().catch(() => {
            // conn.close() shuts the transport — the reader's normal exit.
        });
        const req2 = conn.request(GET("/no-body", new Uint8Array(0)));
        // The recording reader sees every frame in wire order; phase A's
        // response left WINDOW_UPDATEs on the wire, so judge phase B by the
        // non-WINDOW_UPDATE prefix (PING, then HEADERS — nothing between).
        await settleUntil(
            () => seen.filter((frame) => frame.type !== FrameType.WINDOW_UPDATE).length >= 2,
        );
        const phaseB = seen.filter((frame) => frame.type !== FrameType.WINDOW_UPDATE);
        expect(phaseB[0]).toMatchObject({ type: FrameType.PING, opaqueData: 2n }); // counter continued
        expect(phaseB[1]?.type).toBe(FrameType.HEADERS);
        if (phaseB[1] === undefined) {
            throw new Error("expected the empty-body request HEADERS");
        }
        await respond(peer.write, phaseB[1].streamId);
        expect((await req2).statusCode).toBe(200);
        await tick();
        // Whole exchange: the preface PING + HEADERS only — no DATA frame at all.
        expect(seen.some((frame) => frame.type === FrameType.DATA)).toBe(false);
        expect(seen.filter((frame) => frame.type === FrameType.PING && !frame.ack)).toHaveLength(1);
        await conn.close();
        void reader;
    });

    it("11. a request with a body after idle pings once — before HEADERS, not again before DATA", async () => {
        const clock = createManualClock();
        const { peer, conn } = await startConnection({ clock, prefacePing: {} });
        const seen: Frame[] = [];
        const reader = (async () => {
            for (;;) {
                seen.push(await peer.read());
            }
        })().catch(() => {
            // conn.close() shuts the transport — the reader's normal exit.
        });
        clock.advance(10_001);
        const req = conn.request(GET("/post", new Uint8Array(16)));
        await settleUntil(() => seen.length >= 3);
        expect(seen[0]).toMatchObject({ type: FrameType.PING, ack: false, opaqueData: 1n });
        expect(seen[1]?.type).toBe(FrameType.HEADERS);
        expect(seen[2]?.type).toBe(FrameType.DATA);
        // The HEADERS ping is in flight — the DATA frame did NOT ping again.
        await respond(
            peer.write,
            (seen[1] as Extract<Frame, { type: typeof FrameType.HEADERS }>).streamId,
        );
        expect((await req).statusCode).toBe(200);
        await tick();
        // Across the entire exchange exactly ONE non-ACK PING was written.
        const clientPings = seen.filter((frame) => frame.type === FrameType.PING && !frame.ack);
        expect(clientPings).toHaveLength(1);
        await conn.close();
        void reader;
    });

    it("12. negative/NaN/infinite idleMs or hungMs reject at connect with InvalidOptionError — before any byte", async () => {
        const cases: ReadonlyArray<{ option: string; value: number }> = [
            { option: "prefacePing.idleMs", value: -1 },
            { option: "prefacePing.idleMs", value: Number.NaN },
            { option: "prefacePing.idleMs", value: Number.POSITIVE_INFINITY },
            { option: "prefacePing.hungMs", value: -0.5 },
            { option: "prefacePing.hungMs", value: Number.NaN },
            { option: "prefacePing.hungMs", value: Number.POSITIVE_INFINITY },
        ];
        for (const invalid of cases) {
            const { client, server } = createFakeTransportPair();
            // Parks immediately; resolves only if the client wrote anything.
            const firstServerRead = server.read();
            const opts: PrefacePingOptions =
                invalid.option === "prefacePing.idleMs"
                    ? { idleMs: invalid.value }
                    : { hungMs: invalid.value };
            const err: unknown = await connectHttp2({
                transport: client,
                crypto,
                events: createMockEventProvider(),
                prefacePing: opts,
            }).then(
                () => undefined,
                (e: unknown) => e,
            );
            expect(err instanceof InvalidOptionError).toBe(true);
            if (!(err instanceof InvalidOptionError)) {
                throw new Error("expected InvalidOptionError");
            }
            expect(err.option).toBe(invalid.option);
            expect(err.value).toBe(invalid.value);
            // Nothing reached the transport: the parked read is still pending
            // after a full macrotask tick.
            const raced = await Promise.race([
                firstServerRead.then(() => "written" as const),
                tick().then(() => "parked" as const),
            ]);
            expect(raced).toBe("parked");
            await client.close();
        }
    });

    it("13. zero thresholds are valid (non-negative) and honored — one ms of idle suffices", async () => {
        const clock = createManualClock();
        const { peer, conn, client } = await startConnection({
            clock,
            prefacePing: { idleMs: 0, hungMs: 5_000 },
        });
        // The idle check is strict (now > lastRead + idleMs), so idleMs 0 pings
        // after a single millisecond — validating that 0 is accepted AND used.
        clock.advance(1);
        const req = conn.request(GET("/zero"));
        expect(await peer.read()).toMatchObject({ type: FrameType.PING, opaqueData: 1n });
        const headers = await peer.read();
        expect(headers.type).toBe(FrameType.HEADERS);
        await peer.write({ type: FrameType.PING, flags: 0x1, streamId: STREAM0, ack: true, opaqueData: 1n });
        await respond(peer.write, headers.streamId);
        expect((await req).statusCode).toBe(200);
        await conn.close();
        void client;
    });

    it("14. the public ping() still works and never touches the preface counter", async () => {
        const clock = createManualClock();
        const { peer, conn, client } = await startConnection({ clock, prefacePing: {} });
        clock.advance(10_001); // idle past the threshold — ping() must not preface-ping
        // NOT awaited yet — the echo arrives only after the ACK below is written.
        const echoed = conn.ping(0x42n);
        // The FIRST frame written is the public PING itself, carrying OUR data
        // (not the counter's 1n) — no preface PING precedes it.
        expect(await peer.read()).toMatchObject({ type: FrameType.PING, ack: false, opaqueData: 0x42n });
        await peer.write({ type: FrameType.PING, flags: 0x1, streamId: STREAM0, ack: true, opaqueData: 0x42n });
        expect(await echoed).toBe(0x42n);
        // Now a request after another idle period: the counter is untouched.
        clock.advance(10_001);
        const req = conn.request(GET("/counter"));
        expect(await peer.read()).toMatchObject({ type: FrameType.PING, ack: false, opaqueData: 1n });
        const headers = await peer.read();
        expect(headers.type).toBe(FrameType.HEADERS);
        // A public ping() while the preface ping is in flight; the server ACKs
        // the PUBLIC ping first — the mismatching ACK must not clear the
        // in-flight preface ping (its hung check stays armed).
        const publicEcho = conn.ping(0x99n);
        expect(await peer.read()).toMatchObject({ type: FrameType.PING, ack: false, opaqueData: 0x99n });
        await peer.write({ type: FrameType.PING, flags: 0x1, streamId: STREAM0, ack: true, opaqueData: 0x99n });
        await tick();
        expect(await publicEcho).toBe(0x99n);
        expect(clock.pendingTimers()).toBe(1); // still armed — mismatch ignored
        // Then the matching ACK arrives: in-flight cleared, hung check disarmed.
        await peer.write({ type: FrameType.PING, flags: 0x1, streamId: STREAM0, ack: true, opaqueData: 1n });
        await tick();
        expect(clock.pendingTimers()).toBe(0);
        await respond(peer.write, headers.streamId);
        expect((await req).statusCode).toBe(200);
        await conn.close();
        void client;
    });
});

// ---------------------------------------------------------------------------
// boundary pins — the controller's comparisons are STRICT, and these tests
// fail if either is mutated to its non-strict form:
//   - idle: `now <= lastRead + idleMs` → no PING. At exactly idleMs the check
//     is equal → no PING; one ms later it fires.
//   - hung: exactly hungMs of read-silence (with a read at the ping instant)
//     RE-ARMS the evaluation instead of draining; one tick later, with
//     nothing read since, the connection is torn down (Chromium's
//     CheckPingStatus re-post + last_read_time_ < last_check_time clause).
// ---------------------------------------------------------------------------

describe("preface-ping boundaries (strict inequalities)", () => {
    it("idle exactly idleMs: no PING — the first written frame is the request HEADERS", async () => {
        const clock = createManualClock();
        const { peer, conn, client } = await startConnection({
            clock,
            prefacePing: { idleMs: 100, hungMs: 60_000 },
        });
        // lastRead anchored at 0 by the handshake; advancing EXACTLY idleMs
        // puts `now == lastRead + idleMs` — the strict check must not fire.
        clock.advance(100);
        const res = await requestAndRespond(peer, conn, "/exact-idle");
        expect(res.statusCode).toBe(200);
        await conn.close();
        void client;
    });

    it("idle idleMs + 1: the PING (opaque 1n) is written immediately before HEADERS", async () => {
        const clock = createManualClock();
        const { peer, conn, client } = await startConnection({
            clock,
            prefacePing: { idleMs: 100, hungMs: 60_000 },
        });
        // One ms past the boundary the strict check fires — and only now.
        clock.advance(101);
        const req = conn.request(GET("/just-past"));
        const ping = await peer.read();
        expect(ping).toMatchObject({ type: FrameType.PING, flags: 0, streamId: 0, ack: false, opaqueData: 1n });
        const headers = await peer.read();
        expect(headers.type).toBe(FrameType.HEADERS);
        await respond(peer.write, headers.streamId);
        expect((await req).statusCode).toBe(200);
        await conn.close();
        void client;
    });

    it("hung exactly hungMs (read anchor at the ping instant): re-armed, not yet drained; one tick later it drains", async () => {
        // Construction that lands the hung evaluation EXACTLY on the boundary:
        // the request is sent one ms after the handshake read (idleMs 0), so
        // the PING is armed at monotonic 1, and the response is read at the
        // SAME instant (no clock advance) — lastRead == arming instant == 1.
        // The evaluation then fires at 1 + hungMs == lastRead + hungMs:
        // equality on the silence clause and a read at the previous check, so
        // Chromium re-arms instead of draining. One tick later, with nothing
        // read since, the connection IS torn down.
        const clock = createManualClock();
        const { peer, conn, client } = await startConnection({
            clock,
            prefacePing: { idleMs: 0, hungMs: 5_000 },
        });
        clock.advance(1);
        const req = conn.request(GET("/boundary"));
        expect(await peer.read()).toMatchObject({ type: FrameType.PING, ack: false, opaqueData: 1n });
        const headers = await peer.read();
        expect(headers.type).toBe(FrameType.HEADERS);
        // Serve the response but do NOT ACK the ping — it stays in flight, so
        // its hung check is what fires below. The reads anchor lastRead at 1.
        await respond(peer.write, headers.streamId);
        expect((await req).statusCode).toBe(200);
        expect(clock.pendingTimers()).toBe(1); // hung check armed at 1 + 5000
        clock.advance(5_000); // evaluation EXACTLY at lastRead + hungMs — equality
        // Equality is not "past" the strict silence bound and the read is not
        // older than the previous check, so the check RE-ARMS (Chromium's
        // zero-delay repost → one discrete tick here). It did NOT consume
        // itself and the connection is not yet torn down.
        expect(clock.pendingTimers()).toBe(1);
        // A second request rides along without a second PING (1n still in
        // flight) and stays unanswered — the drain must reject IT.
        const req2 = conn.request(GET("/doomed"));
        // The response's WINDOW_UPDATEs trail in the wire; skip to the HEADERS.
        const headers2 = await readFrameWhere(peer, (frame) => frame.type === FrameType.HEADERS, "reqB HEADERS");
        expect(headers2.type).toBe(FrameType.HEADERS);
        clock.advance(1); // the re-armed evaluation: nothing read since → drain
        await expect(req2).rejects.toBeInstanceOf(Http2PingTimeoutError);
        await client.close();
    });
});
