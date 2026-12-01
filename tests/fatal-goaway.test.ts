/**
 * Fatal teardown must announce itself with a GOAWAY before the connection is
 * torn down (RFC 9113 §6.8: an endpoint sends GOAWAY when closing, carrying
 * the highest stream id it processed and the error code).
 *
 * Regression for issue #74 item 2: `handleFatal` used to reject in-flight
 * requests and drop the streams WITHOUT writing any GOAWAY, so the peer saw a
 * bare transport close. These tests observe the raw frame on a scripted
 * in-memory peer and pin both the last-stream-id and the mapped error code.
 */

import { describe, expect, it } from "vitest";
import { testCrypto } from "./fake-transport.js";
import { createFakeTransportPair, type FakeTransport } from "./fake-transport.js";
import { createMockEventProvider } from "./test-helpers.js";
import { connectHttp2 } from "../src/connection.js";
import { parseFrame, parseFrameHeader, serializeFrame, FRAME_HEADER_LENGTH } from "../src/frame/frame.js";
import { HpackError } from "../src/hpack/error.js";
import { FrameParseError, FrameSizeError } from "../src/errors.js";
import { FrameType, type Frame, type Http2Request, type Http2StreamId } from "../src/types.js";

const ID = (n: number): Http2StreamId => n as Http2StreamId;
const decode = new TextDecoder();

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}

/** Read one full frame from the scripted peer's buffered byte queue. */
async function readFrame(peer: FakeTransport): Promise<Frame> {
    while (peer.readBuffer.length < FRAME_HEADER_LENGTH) {
        const extra = await peer.read();
        peer.readBuffer = concat(peer.readBuffer, extra);
    }
    const header = parseFrameHeader(peer.readBuffer);
    const total = FRAME_HEADER_LENGTH + header.length;
    while (peer.readBuffer.length < total) {
        const extra = await peer.read();
        peer.readBuffer = concat(peer.readBuffer, extra);
    }
    const frame = parseFrame(peer.readBuffer.subarray(0, total));
    peer.readBuffer = peer.readBuffer.subarray(total);
    return frame;
}

/** Hand-build a frame with an arbitrary payload (the typed serializer cannot emit malformed frames). */
function rawFrame(type: number, flags: number, streamId: number, payload: Uint8Array): Uint8Array {
    const out = new Uint8Array(FRAME_HEADER_LENGTH + payload.length);
    const view = new DataView(out.buffer);
    view.setUint8(0, (payload.length >>> 16) & 0xff);
    view.setUint8(1, (payload.length >>> 8) & 0xff);
    view.setUint8(2, payload.length & 0xff);
    view.setUint8(3, type);
    view.setUint8(4, flags);
    view.setUint32(5, streamId & 0x7fffffff);
    out.set(payload, FRAME_HEADER_LENGTH);
    return out;
}

function getRequest(): Http2Request {
    return {
        method: "GET",
        scheme: "https",
        authority: "example.com",
        path: "/fatal-goaway",
        headers: new Map(),
        body: undefined,
    };
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
    try {
        await promise;
    } catch (err) {
        return err;
    }
    return new Error("expected the promise to reject, but it resolved");
}

/** Complete the client preface/SETTINGS handshake from the scripted peer side. */
async function handshake(peer: FakeTransport): Promise<void> {
    const preface = await peer.read();
    expect(decode.decode(preface)).toBe("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
    const clientSettings = await readFrame(peer);
    expect(clientSettings.type).toBe(FrameType.SETTINGS);
    await peer.write(
        serializeFrame({
            type: FrameType.SETTINGS,
            flags: 0,
            streamId: ID(0),
            ack: false,
            settings: {},
        }),
    );
    await peer.write(
        serializeFrame({
            type: FrameType.SETTINGS,
            flags: 0x1,
            streamId: ID(0),
            ack: true,
            settings: {},
        }),
    );
}

/** Bound an await so a peer script that never sees its GOAWAY fails loudly. */
function waitFor<T>(promise: Promise<T>, label: string, ms = 2_000): Promise<T> {
    return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms);
        }),
    ]);
}

interface FatalGoawayProbe {
    /** Bytes that make the client's read/dispatch path fatal. */
    readonly malformed: Uint8Array;
    readonly label: string;
}

interface FatalOutcome {
    readonly rejection: unknown;
    readonly goaway: Frame;
    /** The scripted peer's transport state when the GOAWAY arrived. */
    readonly peerStateAtGoaway: string | undefined;
}

/**
 * Drive one fatal probe: the peer completes the handshake, reads the request
 * HEADERS, sends `malformed`, then captures the client's first outbound frame
 * afterwards together with the peer's transport state.
 */
async function driveFatal(probe: FatalGoawayProbe): Promise<FatalOutcome> {
    const { client, server } = createFakeTransportPair();
    let resolveGoaway!: (frame: Frame) => void;
    const goawayReceived = new Promise<Frame>((resolve) => {
        resolveGoaway = resolve;
    });
    let peerStateAtGoaway: string | undefined;

    const serverDone = (async () => {
        await handshake(server);
        const req = await readFrame(server);
        expect(req.type).toBe(FrameType.HEADERS);
        await server.write(probe.malformed);
        // The fatal teardown's GOAWAY: skip unrelated frames (e.g. the
        // SETTINGS ACK triggered by our own handshake SETTINGS) until it lands.
        for (;;) {
            let frame: Frame;
            try {
                frame = await readFrame(server);
            } catch {
                // Transport closed before any GOAWAY arrived; cleanup owns that.
                return;
            }
            if (frame.type === FrameType.GOAWAY) {
                peerStateAtGoaway = server.state.state;
                resolveGoaway(frame);
                break;
            }
        }
        // Keep draining so the client's writes never block; end at close.
        for (;;) {
            try {
                await readFrame(server);
            } catch {
                return;
            }
        }
    })();

    const conn = await connectHttp2({ transport: client, crypto: testCrypto, events: createMockEventProvider() });
    try {
        const rejection = await waitFor(rejectionOf(conn.request(getRequest())), `${probe.label} rejection`);
        const goaway = await waitFor(goawayReceived, `${probe.label} GOAWAY`, 1_500);
        return { rejection, goaway, peerStateAtGoaway };
    } finally {
        await conn.close(); // no-op once handleFatal has torn the connection down
        await client.close();
        await serverDone;
    }
}

/** Assert the GOAWAY both probes must emit: stream 1, the mapped code, pre-close. */
function expectFatalGoaway(outcome: FatalOutcome, errorCode: number): void {
    expect(outcome.goaway.type).toBe(FrameType.GOAWAY);
    if (outcome.goaway.type === FrameType.GOAWAY) {
        // One request was opened (stream 1) before the failure.
        expect(outcome.goaway.lastStreamId).toBe(ID(1));
        expect(outcome.goaway.errorCode).toBe(errorCode);
    }
    // Observed while the transport was still open — the GOAWAY precedes the
    // teardown, not a post-close artifact.
    expect(outcome.peerStateAtGoaway).toBe("open");
}

describe("fatal teardown emits a best-effort GOAWAY first", () => {
    it("writes GOAWAY(FRAME_SIZE_ERROR, lastStreamId=1) before closing on a truncated frame", async () => {
        // Truncated RST_STREAM (declared length 2): the decoder reads a
        // fixed-width field past the payload, which RFC 9113 §4.2 classifies
        // as FRAME_SIZE_ERROR, not PROTOCOL_ERROR.
        const outcome = await driveFatal({
            malformed: rawFrame(0x3, 0, 1, new Uint8Array(2)),
            label: "truncated RST_STREAM",
        });
        expect(outcome.rejection).toBeInstanceOf(FrameParseError);
        expectFatalGoaway(outcome, 0x6); // FRAME_SIZE_ERROR
    });

    it("writes GOAWAY(PROTOCOL_ERROR, lastStreamId=1) before closing on a genuine framing violation", async () => {
        // RFC 9113 §6.2: a HEADERS Pad Length that consumes the whole payload
        // is explicitly a PROTOCOL_ERROR — distinct from a merely short frame.
        const outcome = await driveFatal({
            malformed: rawFrame(0x1, 0x8, 1, new Uint8Array([1])), // PADDED, padLength 1 >= length 1
            label: "HEADERS Pad Length violation",
        });
        expect(outcome.rejection).toBeInstanceOf(FrameParseError);
        expectFatalGoaway(outcome, 0x1); // PROTOCOL_ERROR
    });

    it("writes GOAWAY(COMPRESSION_ERROR, lastStreamId=1) before closing on an HPACK failure", async () => {
        // A response HEADERS block the HPACK decoder cannot read.
        const outcome = await driveFatal({
            malformed: serializeFrame({
                type: FrameType.HEADERS,
                flags: 0x4, // END_HEADERS
                streamId: ID(1),
                endHeaders: true,
                endStream: false,
                padded: false,
                payload: new Uint8Array([0x40, 0x8a]),
            }),
            label: "malformed HPACK response HEADERS",
        });
        expect(outcome.rejection).toBeInstanceOf(HpackError);
        expectFatalGoaway(outcome, 0x9); // COMPRESSION_ERROR
    });

    it("writes GOAWAY(FRAME_SIZE_ERROR, lastStreamId=1) before closing on an invalid SETTINGS length", async () => {
        // RFC 9113 §6.5: a non-ACK SETTINGS payload that is not a multiple of
        // 6 octets is a FRAME_SIZE_ERROR connection error.
        const outcome = await driveFatal({
            malformed: rawFrame(0x4, 0, 0, new Uint8Array(5)),
            label: "malformed SETTINGS length",
        });
        expect(outcome.rejection).toBeInstanceOf(FrameSizeError);
        expectFatalGoaway(outcome, 0x6); // FRAME_SIZE_ERROR
    });
});
