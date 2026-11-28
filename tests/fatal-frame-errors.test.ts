/**
 * Fatal-path typed-error invariant: a malformed inbound frame that makes the
 * frame decoder throw an untyped error (a raw `RangeError` from a fixed-width
 * DataView read on a truncated payload — decodeFrame does no per-type length
 * validation) must reach an in-flight request as the package's typed
 * `FrameParseError` (kind `FrameParseError`, original error preserved as
 * `cause`), never as the raw error, and must tear the connection down through
 * the existing fatal path. Transport-read failures are deliberately NOT
 * normalised — they keep passing through un-wrapped (tests/error-masking.test.ts,
 * and the transport-death case in tests/response-headers-hook.test.ts).
 *
 * Regression for the adversarial-review probe: before the normalisation, a
 * truncated RST_STREAM (declared length 2) made the in-flight request reject
 * with a plain `RangeError` ("Offset is outside the bounds of the DataView")
 * — no `kind`, not an `Http2Error` — so a consumer matching the documented
 * error list misclassified it.
 */

import { describe, expect, it } from "vitest";
import { testCrypto } from "./fake-transport.js";
import { createFakeTransportPair, type FakeTransport } from "./fake-transport.js";
import { createMockEventProvider } from "./test-helpers.js";
import { connectHttp2 } from "../src/connection.js";
import { parseFrame, serializeFrame, FRAME_HEADER_LENGTH } from "../src/frame/frame.js";
import { encodeHeaders } from "../src/hpack/hpack.js";
import { FrameType, type Frame, type Http2Request, type Http2StreamId, type Http2Response } from "../src/types.js";
import { ConnectionClosedError, FrameParseError, Http2Error } from "../src/errors.js";

const ID = (n: number): Http2StreamId => n as Http2StreamId;
const decode = new TextDecoder();

/** Read one full frame from the raw byte queue the scripted peer receives. */
async function readFrame(server: FakeTransport): Promise<Frame> {
    // FakeTransport delivers all buffered bytes per read() (simulating TCP
    // coalescing); drain readBuffer first, top up from the transport until a
    // full frame is available, stash the trailing bytes back.
    while (server.readBuffer.length < FRAME_HEADER_LENGTH) {
        const extra = await server.read();
        server.readBuffer = concat(server.readBuffer, extra);
    }
    const header = parseFrameHeaderBytes(server.readBuffer);
    const total = FRAME_HEADER_LENGTH + header.length;
    while (server.readBuffer.length < total) {
        const extra = await server.read();
        server.readBuffer = concat(server.readBuffer, extra);
    }
    const frame = parseFrame(server.readBuffer.subarray(0, total) as Uint8Array<ArrayBufferLike>);
    server.readBuffer = server.readBuffer.subarray(total);
    return frame;
}

/** Parse just the header fields from raw bytes (mirrors frame.parseFrameHeader). */
function parseFrameHeaderBytes(buf: Uint8Array): { length: number; type: number; flags: number; streamId: number } {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const length = (view.getUint8(0) << 16) | (view.getUint8(1) << 8) | view.getUint8(2);
    const type = view.getUint8(3);
    const flags = view.getUint8(4);
    const streamId = view.getUint32(5) & 0x7fffffff;
    return { length, type, flags, streamId };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}

/**
 * Hand-build a frame with an ARBITRARY declared payload length — the typed
 * `serializeFrame` cannot produce malformed frames, which is exactly the point.
 */
function rawFrame(type: number, flags: number, streamId: number, payload: Uint8Array): Uint8Array {
    const out = new Uint8Array(9 + payload.length);
    const view = new DataView(out.buffer);
    view.setUint8(0, (payload.length >>> 16) & 0xff);
    view.setUint8(1, (payload.length >>> 8) & 0xff);
    view.setUint8(2, payload.length & 0xff);
    view.setUint8(3, type);
    view.setUint8(4, flags);
    view.setUint32(5, streamId & 0x7fffffff);
    out.set(payload, 9);
    return out;
}

/** A GET with no body (END_STREAM folded into HEADERS). */
function getRequest(): Http2Request {
    return {
        method: "GET",
        scheme: "https",
        authority: "example.com",
        path: "/fatal",
        headers: new Map(),
        body: new Uint8Array(0),
    };
}

/** Complete the handshake from the scripted peer side. */
async function handshake(server: FakeTransport): Promise<void> {
    const preface = await server.read();
    expect(decode.decode(preface)).toBe("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
    const clientSettings = await readFrame(server);
    expect(clientSettings.type).toBe(FrameType.SETTINGS);
    await server.write(
        serializeFrame({
            type: FrameType.SETTINGS,
            flags: 0,
            streamId: ID(0),
            ack: false,
            settings: { [0x4]: 65535 },
        }),
    );
    await server.write(
        serializeFrame({
            type: FrameType.SETTINGS,
            flags: 0x1,
            streamId: ID(0),
            ack: true,
            settings: {},
        }),
    );
}

/** Resolve an error from a promise expected to reject (rejections are data here). */
async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
    try {
        await p;
    } catch (err) {
        return err;
    }
    return new Error("expected the promise to reject, but it resolved");
}

/** Bound any await so a hung peer script fails the test with a precise message. */
function waitFor<T>(p: Promise<T>, label: string, ms = 2_000): Promise<T> {
    return Promise.race([
        p,
        new Promise<never>((_, reject) => {
            setTimeout(() => {
                reject(new Error(`timed out after ${ms}ms waiting for ${label}`));
            }, ms);
        }),
    ]);
}

/**
 * Drive one malformed-frame probe end to end: a request is in flight when the
 * peer writes `malformed`; the request must reject with the typed
 * `FrameParseError` (cause = the raw decoder error) and the connection must be
 * torn down (a follow-up request is refused with ConnectionClosedError).
 */
async function expectMalformedFrameIsTyped(malformed: Uint8Array, label: string): Promise<void> {
    const { client, server } = createFakeTransportPair();
    const serverDone = (async () => {
        await handshake(server);
        const req = await readFrame(server);
        expect(req.type).toBe(FrameType.HEADERS);
        await server.write(malformed);
        // Keep consuming so the client's remaining writes never block.
        for (;;) {
            try {
                await readFrame(server);
            } catch {
                return; // transport closed
            }
        }
    })();

    const conn = await connectHttp2({ transport: client, crypto: testCrypto, events: createMockEventProvider() });
    const err = await waitFor(rejectionOf(conn.request(getRequest())), `the ${label} rejection`);

    // Typed, not raw: instanceof AND kind, with the original decoder error
    // (a RangeError from the out-of-bounds DataView read) preserved as cause.
    expect(err, label).toBeInstanceOf(FrameParseError);
    expect(err, label).toBeInstanceOf(Http2Error);
    expect((err as FrameParseError).kind).toBe("FrameParseError");
    expect((err as FrameParseError).cause, label).toBeInstanceOf(RangeError);

    // The fatal path tore the connection down: a follow-up request cannot start.
    const err2 = await waitFor(rejectionOf(conn.request(getRequest())), `the post-${label} refusal`);
    expect(err2).toBeInstanceOf(ConnectionClosedError);

    await conn.close();
    // The fatal path marks the connection closed WITHOUT closing the
    // transport, so conn.close() above returned immediately; the transport
    // itself must be closed to release the scripted peer's read loop.
    await client.close();
    await serverDone;
}

describe("fatal frame-dispatch errors are typed (FrameParseError, cause preserved)", () => {
    it("truncated RST_STREAM (declared length 2) rejects the in-flight request with FrameParseError", async () => {
        // The adversarial reviewer's exact probe: RST_STREAM declares a 2-byte
        // payload; decodeFrame's getUint32(0) reads 4 bytes out of bounds.
        await expectMalformedFrameIsTyped(rawFrame(0x3, 0, 1, new Uint8Array(2)), "truncated RST_STREAM");
    });

    it("truncated PING (declared length 4) rejects the in-flight request with FrameParseError", async () => {
        // getBigUint64(0) reads 8 bytes out of a 4-byte payload.
        await expectMalformedFrameIsTyped(rawFrame(0x6, 0, 0, new Uint8Array(4)), "truncated PING");
    });

    it("truncated WINDOW_UPDATE (declared length 2) rejects the in-flight request with FrameParseError", async () => {
        // getUint32(0) reads 4 bytes out of a 2-byte payload.
        await expectMalformedFrameIsTyped(rawFrame(0x8, 0, 1, new Uint8Array(2)), "truncated WINDOW_UPDATE");
    });

    it("a WELL-FORMED stream still resolves normally after the normalisation (dispatch path untouched for valid frames)", async () => {
        // Guard against the normalisation over-triggering: a complete, valid
        // exchange must be unaffected end to end.
        const { client, server } = createFakeTransportPair();
        const serverDone = (async () => {
            await handshake(server);
            for (;;) {
                let frame: Frame;
                try {
                    frame = await readFrame(server);
                } catch {
                    return; // transport closed
                }
                if (frame.type === FrameType.HEADERS) {
                    await server.write(
                        serializeFrame({
                            type: FrameType.HEADERS,
                            flags: 0x4 | 0x1, // END_HEADERS | END_STREAM
                            streamId: frame.streamId,
                            endHeaders: true,
                            endStream: true,
                            padded: false,
                            payload: encodeHeaders(new Map([[":status", "204"]])),
                        }),
                    );
                }
            }
        })();

        const conn = await connectHttp2({ transport: client, crypto: testCrypto, events: createMockEventProvider() });
        const res: Http2Response = await waitFor(conn.request(getRequest()), "the valid response");
        expect(res.statusCode).toBe(204);

        await conn.close();
        await serverDone;
    });
});
