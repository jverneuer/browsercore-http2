/**
 * Outbound HEADERS framing across CONTINUATION (RFC 9113 §4.2/§4.3).
 *
 * Regression for issue #74 item 3: a request header block larger than the
 * peer's SETTINGS_MAX_FRAME_SIZE used to go on the wire as one oversized
 * HEADERS frame, and the peer killed the connection with GOAWAY
 * FRAME_SIZE_ERROR (measured: 40,000-char cookie against a default-limit
 * 16384 peer). The connection must split the ALREADY-ENCODED HPACK block at
 * the peer's CURRENT max frame size into HEADERS + CONTINUATION frames.
 *
 * Two kinds of evidence:
 *   - end-to-end against node:http2 over loopback TLS (the only peer that
 *     actually enforces the limit), and
 *   - white-box frame inspection of the connection's own send path, which
 *     pins the exact split point when the peer advertises 16384 vs 32768 and
 *     after a mid-connection SETTINGS update.
 */

import { describe, expect, it } from "vitest";
import { connectHttp2, Http2ConnectionImpl } from "../src/connection.js";
import { createStreamManager } from "../src/stream/stream.js";
import { FakeTransport, testCrypto } from "./fake-transport.js";
import { createMockEventProvider } from "./test-helpers.js";
import { encodeHeaders } from "../src/hpack/hpack.js";
import { serializeFrame, FRAME_HEADER_LENGTH } from "../src/frame/frame.js";
import {
    FrameType,
    type Frame,
    type Http2ConnectionId,
    type Http2Options,
    type Http2Request,
    type Http2StreamId,
} from "../src/types.js";
import { LoopbackH2Server, connectLoopbackTls } from "./loopback-h2-server.js";

const ID = (n: number): Http2StreamId => n as Http2StreamId;
const CONN_ID = "continuation" as Http2ConnectionId;

/**
 * Deterministic incompressible text (a 62-symbol alphabet driven by an LCG) so
 * the encoded block size is stable across runs while Huffman cannot shrink it
 * anywhere near the 16 KiB default limit.
 */
function randomText(length: number): string {
    const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let seed = 123_456_789;
    let out = "";
    for (let i = 0; i < length; i++) {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        out += alphabet[Math.floor(seed / 65_536) % alphabet.length];
    }
    return out;
}

/** Cookie value whose HPACK block is ~32 KB — larger than 16384, under 32768. */
const BIG_COOKIE_VALUE = randomText(40_000);
/** Cookie value whose HPACK block needs THREE 16384-byte frames. */
const HUGE_COOKIE_VALUE = randomText(60_000);

function cookieRequest(value: string): Http2Request {
    return {
        method: "GET",
        scheme: "https",
        authority: "example.com",
        path: "/cookie",
        headers: new Map([["cookie", value]]),
        body: undefined,
    };
}

function bigCookieRequest(): Http2Request {
    return cookieRequest(BIG_COOKIE_VALUE);
}

/** The block the connection's encoder produces for the given cookie value. */
function expectedBlock(value: string): Uint8Array {
    return encodeHeaders(
        new Map([
            [":method", "GET"],
            [":scheme", "https"],
            [":authority", "example.com"],
            [":path", "/cookie"],
            ["cookie", value],
        ]),
    );
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
    let total = 0;
    for (const part of parts) {
        total += part.length;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

/** A directly-constructed connection recording every frame it sends. */
function makeRecordingConn(options: Partial<Http2Options> = {}): { conn: Http2ConnectionImpl; frames: Frame[] } {
    const transport = new FakeTransport("c");
    const frames: Frame[] = [];
    const sendFrame = (frame: Frame): void => {
        frames.push(frame);
    };
    const manager = createStreamManager(sendFrame);
    const baseOptions = { transport, crypto: testCrypto, events: createMockEventProvider(), ...options };
    const conn = new Http2ConnectionImpl(CONN_ID, baseOptions, manager, sendFrame, testCrypto);
    return { conn, frames };
}

/** Flush the microtask queue so request()'s send path has run synchronously. */
async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 10; i++) {
        await Promise.resolve();
    }
}

/** HEADERS + CONTINUATION frames of one request, in send order. */
function headerFramesOf(frames: readonly Frame[]): Frame[] {
    return frames.filter((frame) => frame.type === FrameType.HEADERS || frame.type === FrameType.CONTINUATION);
}

describe("outbound HEADERS splitting across CONTINUATION", () => {
    it("delivers a 40,000-character cookie to a real h2 peer with the default 16384 limit", async () => {
        // The issue's triage repro: this request used to die with
        // GOAWAY errorCode=6 (FRAME_SIZE_ERROR) because one ~32 KB HEADERS
        // frame exceeded the peer's 16384 payload limit.
        const server = await LoopbackH2Server.start();
        const transport = await connectLoopbackTls(server.port);
        const conn = await connectHttp2({ transport, crypto: testCrypto, events: createMockEventProvider() });

        try {
            const res = await conn.request(bigCookieRequest());
            expect(res.statusCode).toBe(200);
            expect(server.requests).toHaveLength(1);
            expect(server.requests[0]?.headers.get("cookie")).toBe(BIG_COOKIE_VALUE);
        } finally {
            await conn.close();
            await server.close();
        }
    });

    it("delivers a padded, prioritized oversized HEADERS sequence to a real h2 peer", async () => {
        // The PADDED/PRIORITY fields sit in the HEADERS frame only; a real
        // nghttp2 peer must still reassemble the split block.
        const server = await LoopbackH2Server.start();
        const transport = await connectLoopbackTls(server.port);
        const conn = await connectHttp2({
            transport,
            crypto: testCrypto,
            events: createMockEventProvider(),
            headersPadding: 16,
            initialPriority: { exclusive: true, streamDependency: ID(0), weight: 255 },
        });

        try {
            const res = await conn.request(bigCookieRequest());
            expect(res.statusCode).toBe(200);
            expect(server.requests[0]?.headers.get("cookie")).toBe(BIG_COOKIE_VALUE);
        } finally {
            await conn.close();
            await server.close();
        }
    });

    it("splits the already-encoded block at the peer's advertised 16384 limit", async () => {
        const block = expectedBlock(BIG_COOKIE_VALUE);
        expect(block.length).toBeGreaterThan(16_384);
        const { conn, frames } = makeRecordingConn();
        const pending = conn.request(bigCookieRequest()).catch(() => undefined);
        await flushMicrotasks();

        const headerFrames = headerFramesOf(frames);
        expect(headerFrames.length).toBeGreaterThanOrEqual(2);
        const first = headerFrames[0];
        const last = headerFrames[headerFrames.length - 1];
        expect(first?.type).toBe(FrameType.HEADERS);
        expect(last?.type).toBe(FrameType.CONTINUATION);
        // Every frame respects the 16384 payload budget.
        for (const frame of headerFrames) {
            if (frame.type === FrameType.HEADERS || frame.type === FrameType.CONTINUATION) {
                expect(frame.payload.length).toBeLessThanOrEqual(16_384);
            }
        }
        // The first fragment fills the whole budget; the rest are full too.
        if (first?.type === FrameType.HEADERS) {
            expect(first.payload.length).toBe(16_384);
            expect(first.endHeaders).toBe(false);
        }
        if (last?.type === FrameType.CONTINUATION) {
            expect(last.endHeaders).toBe(true);
        }
        // Fragments reassemble to EXACTLY the encoder's output — no re-encode.
        const fragments = headerFrames.map((frame) =>
            frame.type === FrameType.HEADERS || frame.type === FrameType.CONTINUATION ? frame.payload : new Uint8Array(0),
        );
        expect(concatBytes(fragments)).toEqual(block);

        await conn.close();
        await pending;
    });

    it("emits multiple CONTINUATION frames with END_HEADERS only on the last", async () => {
        const block = expectedBlock(HUGE_COOKIE_VALUE);
        expect(block.length).toBeGreaterThan(2 * 16_384);
        const { conn, frames } = makeRecordingConn();
        const pending = conn.request(cookieRequest(HUGE_COOKIE_VALUE)).catch(() => undefined);
        await flushMicrotasks();

        const headerFrames = headerFramesOf(frames);
        expect(headerFrames.length).toBeGreaterThanOrEqual(3);
        const first = headerFrames[0];
        expect(first?.type).toBe(FrameType.HEADERS);
        if (first?.type === FrameType.HEADERS) {
            expect(first.payload.length).toBe(16_384);
            expect(first.endHeaders).toBe(false);
        }
        for (let i = 1; i < headerFrames.length - 1; i++) {
            const frame = headerFrames[i];
            if (frame?.type === FrameType.CONTINUATION) {
                expect(frame.payload.length).toBe(16_384);
                expect(frame.endHeaders).toBe(false);
            }
        }
        const last = headerFrames[headerFrames.length - 1];
        if (last?.type === FrameType.CONTINUATION) {
            expect(last.endHeaders).toBe(true);
        }
        const fragments = headerFrames.map((frame) =>
            frame.type === FrameType.HEADERS || frame.type === FrameType.CONTINUATION ? frame.payload : new Uint8Array(0),
        );
        expect(concatBytes(fragments)).toEqual(block);

        await conn.close();
        await pending;
    });

    it("uses the peer's CURRENT max frame size: a later SETTINGS update changes the split point", async () => {
        const block = expectedBlock(BIG_COOKIE_VALUE);
        expect(block.length).toBeLessThanOrEqual(32_768);
        const { conn, frames } = makeRecordingConn();
        const manager = conn.manager;

        // First request: default 16384 splits the block.
        const first = conn.request(bigCookieRequest()).catch(() => undefined);
        await flushMicrotasks();
        expect(headerFramesOf(frames).length).toBeGreaterThanOrEqual(2);

        // The peer now advertises 32768; the manager applies it and ACKs.
        manager.dispatch({
            type: FrameType.SETTINGS,
            flags: 0,
            streamId: ID(0),
            ack: false,
            settings: { [0x5]: 32_768 },
        });
        expect(manager.maxFrameSize).toBe(32_768);
        const beforeSecond = frames.length;

        // Second request: the same block now fits one HEADERS frame.
        const second = conn.request(bigCookieRequest()).catch(() => undefined);
        await flushMicrotasks();
        const secondFrames = headerFramesOf(frames.slice(beforeSecond));
        expect(secondFrames).toHaveLength(1);
        const only = secondFrames[0];
        expect(only?.type).toBe(FrameType.HEADERS);
        if (only?.type === FrameType.HEADERS) {
            expect(only.payload).toEqual(block);
            expect(only.endHeaders).toBe(true);
        }

        await conn.close();
        await first;
        await second;
    });

    it("counts the priority block and padding toward the first frame's payload budget", async () => {
        const { conn, frames } = makeRecordingConn({
            initialPriority: { exclusive: true, streamDependency: ID(0), weight: 255 },
            headersPadding: 10,
        });
        const pending = conn.request(bigCookieRequest()).catch(() => undefined);
        await flushMicrotasks();

        const headerFrames = headerFramesOf(frames);
        expect(headerFrames.length).toBeGreaterThanOrEqual(2);
        const first = headerFrames[0];
        expect(first?.type).toBe(FrameType.HEADERS);
        if (first?.type !== FrameType.HEADERS) {
            throw new Error("expected a HEADERS frame first");
        }
        // The serialized first frame is exactly the 16384-byte payload budget:
        // 5-byte priority block + 1 pad-length byte + 10 padding octets leave
        // 16368 octets for the first fragment (RFC 9113 §6.2 layout).
        expect(serializeFrame(first).length - FRAME_HEADER_LENGTH).toBe(16_384);
        expect(first.payload.length).toBe(16_384 - 5 - 11);
        expect(first.padded).toBe(true);
        expect(first.priority).toEqual({ exclusive: true, streamDependency: ID(0), weight: 255 });
        for (let i = 1; i < headerFrames.length; i++) {
            const frame = headerFrames[i];
            if (frame?.type === FrameType.CONTINUATION) {
                expect(frame.payload.length).toBeLessThanOrEqual(16_384);
                expect(frame.streamId).toBe(first.streamId);
            }
        }

        await conn.close();
        await pending;
    });
});
