/**
 * Connection-level tests for `Http2Request.onResponseHeaders` — the observer
 * @browsercore/fetch uses to see the moment response HEADERS arrive (the
 * point Chromium's `HasReceivedResponse()` marks, net/http/
 * http_network_transaction.cc) so it can tell a connection that died
 * un-served (transparently resendable) from one that died after response
 * headers (not resendable). `conn.request()` cannot express that: it settles
 * only after the whole response is materialised.
 *
 * Every test runs a real `Http2ConnectionImpl` over the in-memory fake
 * transport pair against a scripted peer whose frames are parsed from the
 * bytes the client actually wrote. All awaits are bounded; no wall-clock
 * logic exists in the implementation, so no fake clock is needed here.
 */

import { describe, expect, it } from "vitest";
import { testCrypto } from "./fake-transport.js";
import { createFakeTransportPair, type FakeTransport } from "./fake-transport.js";
import { createMockEventProvider } from "./test-helpers.js";
import { connectHttp2 } from "../src/connection.js";
import { parseFrame, serializeFrame, FRAME_HEADER_LENGTH } from "../src/frame/frame.js";
import { encodeHeaders } from "../src/hpack/hpack.js";
import {
    FrameType,
    type Frame,
    type Http2Request,
    type Http2StreamId,
    type Http2Response,
} from "../src/types.js";
import {
    GoawayReceivedError,
    Http2Error,
    ResponseHeadersHookError,
    RstStreamError,
} from "../src/errors.js";

const ID = (n: number): Http2StreamId => n as Http2StreamId;
const text = new TextEncoder();
const decode = new TextDecoder();

/** Read one full frame from the raw byte queue the scripted peer receives. */
async function readFrame(server: FakeTransport): Promise<Frame> {
    // FakeTransport delivers all buffered bytes per read() (simulating TCP
    // coalescing), so a single read can contain multiple frames. Drain the
    // transport's readBuffer first, top it up from the transport until we have
    // a full frame, then stash any trailing bytes back in readBuffer.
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

/** A GET with no body (END_STREAM folded into HEADERS). */
function getRequest(onResponseHeaders?: () => void): Http2Request {
    return {
        method: "GET",
        scheme: "https",
        authority: "example.com",
        path: "/hook",
        headers: new Map([["user-agent", "hook-test"]]),
        body: new Uint8Array(0),
        // exactOptionalPropertyTypes: an explicit undefined must not be a
        // present property, so the field is only set when a hook is given.
        ...(onResponseHeaders === undefined ? {} : { onResponseHeaders }),
    };
}

/**
 * Complete the handshake from the scripted peer side: read the client
 * connection preface + SETTINGS, reply with our SETTINGS + a SETTINGS ACK.
 */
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

/** A HEADERS response block (END_HEADERS, never END_STREAM). */
async function sendHeadersOnly(server: FakeTransport, streamId: Http2StreamId, status: string): Promise<void> {
    await server.write(
        serializeFrame({
            type: FrameType.HEADERS,
            flags: 0x4,
            streamId,
            endHeaders: true,
            endStream: false,
            padded: false,
            payload: encodeHeaders(
                new Map([
                    [":status", status],
                    ["content-type", "text/plain"],
                ]),
            ),
        }),
    );
}

/** A full response: HEADERS (200) + DATA carrying END_STREAM. */
async function sendFullResponse(server: FakeTransport, streamId: Http2StreamId): Promise<void> {
    await sendHeadersOnly(server, streamId, "200");
    await server.write(
        serializeFrame({
            type: FrameType.DATA,
            flags: 0x1,
            streamId,
            payload: text.encode("payload"),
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

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve: () => void = () => {
        /* replaced by the executor */
    };
    const promise = new Promise<void>((r) => {
        resolve = r;
    });
    return { promise, resolve };
}

/**
 * Capture the exact bytes a fresh connection writes for one request. No peer
 * script runs: the client's writes land in the peer's buffer untouched and
 * are drained once the request HEADERS are out (they are written after a
 * single microtask — the macrotask below flushes them deterministically).
 * The request never completes; it is abandoned with the connection.
 */
async function captureClientBytes(hook: (() => void) | undefined): Promise<Uint8Array> {
    const { client, server } = createFakeTransportPair();
    const conn = await connectHttp2({ transport: client, crypto: testCrypto, events: createMockEventProvider() });
    void conn.request(getRequest(hook)).catch(() => {
        /* abandoned with the connection */
    });
    await waitFor(
        new Promise<void>((resolve) => {
            setTimeout(resolve, 10);
        }),
        "the client's request bytes to land in the peer buffer",
    );
    const bytes = await server.read();
    await conn.close();
    return bytes;
}

describe("onResponseHeaders hook", () => {
    it("a. fires exactly once, before request() resolves, for a normal response", async () => {
        const { client, server } = createFakeTransportPair();
        const events: string[] = [];
        // Scripted peer: serve every request with HEADERS + DATA + END_STREAM.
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
                    await sendFullResponse(server, frame.streamId);
                }
            }
        })();

        const conn = await connectHttp2({ transport: client, crypto: testCrypto, events: createMockEventProvider() });
        const res: Http2Response = await waitFor(
            conn.request(
                getRequest(() => {
                    events.push("headers");
                }),
            ),
            "the response",
        );
        events.push("resolved");

        expect(events).toEqual(["headers", "resolved"]);
        expect(res.statusCode).toBe(200);

        await conn.close();
        await serverDone;
    });

    it("b. does not fire when the peer sends RST_STREAM before HEADERS; rejects with RstStreamError", async () => {
        const { client, server } = createFakeTransportPair();
        let hookCalls = 0;
        const serverDone = (async () => {
            await handshake(server);
            const req = await readFrame(server);
            expect(req.type).toBe(FrameType.HEADERS);
            await server.write(
                serializeFrame({
                    type: FrameType.RST_STREAM,
                    flags: 0,
                    streamId: req.streamId,
                    errorCode: 0x8, // CANCEL
                }),
            );
            // Keep consuming frames so the client's writes never block.
            for (;;) {
                try {
                    await readFrame(server);
                } catch {
                    return; // transport closed
                }
            }
        })();

        const conn = await connectHttp2({ transport: client, crypto: testCrypto, events: createMockEventProvider() });
        const err = await waitFor(
            rejectionOf(
                conn.request(
                    getRequest(() => {
                        hookCalls += 1;
                    }),
                ),
            ),
            "the RST_STREAM rejection",
        );

        expect(err).toBeInstanceOf(RstStreamError);
        // The frame's error code surfaces on the error (pinned from the wire).
        expect((err as RstStreamError).errorCode).toBe(0x8);
        expect((err as RstStreamError).streamId).toBe(ID(1));
        expect(hookCalls).toBe(0);

        await conn.close();
        await serverDone;
    });

    it("c. does not fire when the connection dies before HEADERS; the raw transport error passes through un-wrapped", async () => {
        const { client, server } = createFakeTransportPair();
        let hookCalls = 0;
        const serverDone = (async () => {
            await handshake(server);
            const req = await readFrame(server);
            expect(req.type).toBe(FrameType.HEADERS);
            // Kill the connection BEFORE any response HEADERS: the client's
            // pending transport read rejects with the transport's own error.
            await server.close();
        })();

        const conn = await connectHttp2({ transport: client, crypto: testCrypto, events: createMockEventProvider() });
        const err = await waitFor(
            rejectionOf(
                conn.request(
                    getRequest(() => {
                        hookCalls += 1;
                    }),
                ),
            ),
            "the transport-death rejection",
        );

        expect(hookCalls).toBe(0);
        // The fatal path forwards the underlying transport error AS-IS: a
        // plain Error, NOT an @browsercore/http2 error — there is no kind to
        // match on, so callers match by instanceof Error / message. This pins
        // the README's "passes through un-wrapped" statement.
        expect(err).toBeInstanceOf(Error);
        expect(err).not.toBeInstanceOf(Http2Error);
        expect((err as Error).message).toContain("transport closed");

        await serverDone;
    });

    it("d. fires for a 1xx HEADERS and never again for the final HEADERS", async () => {
        const { client, server } = createFakeTransportPair();
        let hookCalls = 0;
        const sawHeaders = deferred();
        // Scripted peer: 100 (informational, END_HEADERS only), WAIT for the
        // client's hook to fire, and only then send the final response. The
        // wait is what proves the hook fired at the 1xx — the final HEADERS
        // do not exist on the wire yet when it does.
        const serverDone = (async () => {
            await handshake(server);
            const req = await readFrame(server);
            expect(req.type).toBe(FrameType.HEADERS);
            await sendHeadersOnly(server, req.streamId, "100");
            await waitFor(sawHeaders.promise, "the hook firing on the 1xx HEADERS");
            await sendFullResponse(server, req.streamId);
        })();

        const conn = await connectHttp2({ transport: client, crypto: testCrypto, events: createMockEventProvider() });
        const res: Http2Response = await waitFor(
            conn.request(
                getRequest(() => {
                    hookCalls += 1;
                    sawHeaders.resolve();
                }),
            ),
            "the final response",
        );

        expect(hookCalls).toBe(1);
        expect(res.statusCode).toBe(200);

        await conn.close();
        await serverDone;
    });

    it("e. a throwing hook rejects that request with ResponseHeadersHookError; the connection stays open and serves the next request", async () => {
        const { client, server } = createFakeTransportPair();
        const boom = new Error("hook exploded");
        /** Every frame the client wrote after the handshake, as read by the peer. */
        const peerFrames: Frame[] = [];
        const serverDone = (async () => {
            await handshake(server);
            for (;;) {
                let frame: Frame;
                try {
                    frame = await readFrame(server);
                } catch {
                    return; // transport closed
                }
                peerFrames.push(frame);
                if (frame.type === FrameType.HEADERS) {
                    await sendFullResponse(server, frame.streamId);
                }
            }
        })();

        const conn = await connectHttp2({ transport: client, crypto: testCrypto, events: createMockEventProvider() });
        const err = await waitFor(
            rejectionOf(
                conn.request(
                    getRequest(() => {
                        throw boom;
                    }),
                ),
            ),
            "the hook rejection",
        );

        expect(err).toBeInstanceOf(ResponseHeadersHookError);
        expect(err).toBeInstanceOf(Http2Error);
        expect((err as ResponseHeadersHookError).kind).toBe("ResponseHeadersHookError");
        expect((err as ResponseHeadersHookError).cause).toBe(boom);
        expect((err as ResponseHeadersHookError).streamId).toBe(ID(1));

        // The exception never reached the frame-dispatch path: the connection
        // is not closing (a closing/closed connection rejects request() with
        // ConnectionClosedError/GoawayReceivedError instead of serving it) and
        // wrote neither GOAWAY nor RST_STREAM for the throw.
        const res2: Http2Response = await waitFor(conn.request(getRequest()), "the follow-up response");
        expect(res2.statusCode).toBe(200);
        const peerFrameTypes = peerFrames.map((f) => f.type);
        expect(peerFrameTypes).not.toContain(FrameType.GOAWAY);
        expect(peerFrameTypes).not.toContain(FrameType.RST_STREAM);

        await conn.close();
        await serverDone;
    });

    it("f. writes byte-identical request bytes with and without the hook", async () => {
        const withHook = await captureClientBytes(() => {
            /* observed, inert */
        });
        const withoutHook = await captureClientBytes(undefined);
        expect(withHook).toEqual(withoutHook);
    });
});

describe("typed errors expose the wire frame's fields (README error list)", () => {
    it("g. GoawayReceivedError carries errorCode + lastStreamId from the GOAWAY frame (NO_ERROR and non-zero)", async () => {
        // Part 1 — a stream in flight when GOAWAY(NO_ERROR, lastStreamId=0)
        // arrives rejects with the frame's exact fields.
        {
            const { client, server } = createFakeTransportPair();
            const serverDone = (async () => {
                await handshake(server);
                const req = await readFrame(server);
                expect(req.type).toBe(FrameType.HEADERS);
                await server.write(
                    serializeFrame({
                        type: FrameType.GOAWAY,
                        flags: 0,
                        streamId: ID(0),
                        lastStreamId: ID(0),
                        errorCode: 0, // NO_ERROR
                        debugData: new Uint8Array(0),
                    }),
                );
                for (;;) {
                    try {
                        await readFrame(server);
                    } catch {
                        return; // transport closed
                    }
                }
            })();

            const conn = await connectHttp2({
                transport: client,
                crypto: testCrypto,
                events: createMockEventProvider(),
            });
            const err = await waitFor(
                rejectionOf(conn.request(getRequest())),
                "the in-flight GOAWAY rejection",
            );
            expect(err).toBeInstanceOf(GoawayReceivedError);
            expect((err as GoawayReceivedError).errorCode).toBe(0);
            expect((err as GoawayReceivedError).lastStreamId).toBe(ID(0));
            await conn.close();
            await serverDone;
        }

        // Part 2 — after the peer GOAWAYs with a NON-zero lastStreamId and a
        // non-zero code, a NEW request rejects with those exact fields (the
        // post-GOAWAY `closingError` path reconstructs them from the frame).
        {
            const { client, server } = createFakeTransportPair();
            const serverDone = (async () => {
                await handshake(server);
                const req = await readFrame(server);
                expect(req.type).toBe(FrameType.HEADERS);
                await sendFullResponse(server, req.streamId);
                await server.write(
                    serializeFrame({
                        type: FrameType.GOAWAY,
                        flags: 0,
                        streamId: ID(0),
                        lastStreamId: req.streamId,
                        errorCode: 0x2, // INTERNAL_ERROR
                        debugData: new Uint8Array(0),
                    }),
                );
                for (;;) {
                    try {
                        await readFrame(server);
                    } catch {
                        return; // transport closed
                    }
                }
            })();

            const conn = await connectHttp2({
                transport: client,
                crypto: testCrypto,
                events: createMockEventProvider(),
            });
            const res: Http2Response = await waitFor(conn.request(getRequest()), "the first response");
            expect(res.statusCode).toBe(200);
            const err = await waitFor(
                rejectionOf(conn.request(getRequest())),
                "the post-GOAWAY rejection",
            );
            expect(err).toBeInstanceOf(GoawayReceivedError);
            expect((err as GoawayReceivedError).lastStreamId).toBe(ID(1));
            expect((err as GoawayReceivedError).errorCode).toBe(0x2);
            await conn.close();
            await serverDone;
        }
    });
});
