/**
 * HEADERS-frame wire-parity tests — the frame exactly as Chrome 140 sends it.
 *
 * ORACLE (the wire capture wins over issue text):
 * - browsercore-testing captures/chrome-131/oracle_capture.reference.json — a
 *   real Chrome capture against tls.peet.ws (the chrome-140 prelude is
 *   byte-identical through 140 per captures/chrome-140/http2/settings.bin):
 *   request HEADERS carry flags 0x25 = END_STREAM (0x1) | END_HEADERS (0x4) |
 *   PRIORITY (0x20) — the PADDED flag (0x8) is NOT set and no padding bytes
 *   exist; the priority block is `80 00 00 00 ff` (exclusive=1, depends_on=0,
 *   logical weight 256 → wire byte 0xff).
 * - Chromium 140.0.7339.80 net/spdy/spdy_session.cc `CreateHeaders`:
 *   `has_priority = true` unconditionally (≈line 1077) and the SpdyHeadersIR
 *   setters (≈lines 1092-1096) attach weight/parent/exclusive on EVERY
 *   stream-creating HEADERS — the write path (SpdyStream::SendRequestHeaders →
 *   EnqueueStreamWrite(HEADERS) → CreateHeaders) sets no padding anywhere. The
 *   pinned-quiche SpdyHeadersIR carries padding fields (padded_,
 *   padding_payload_len_, set_padding_len — spdy_protocol.h ≈691-728, and
 *   spdy_framing.cc serializes PADDED HEADERS), but Chromium 140 never sets
 *   them: `set_padding_len` has no call sites in spdy_session.cc.
 *   Issue #33's "Chrome adds small padding to initial HEADERS frames" is
 *   contradicted by BOTH the capture and the source — the capture wins, so the
 *   chrome-140 wire shape has NO padding; `headersPadding` exists for profiles
 *   whose own capture data declares padding.
 * - RFC 9113 §6.2: a PADDED HEADERS payload is [Pad Length (8)]
 *   [priority block] [field block fragment] [padding], the padding octets MUST
 *   be zero on send, and padding as long as (or longer than) the payload is a
 *   connection error of type PROTOCOL_ERROR.
 *
 * PRIORITY_UPDATE / extended priority: this package implements neither
 * PRIORITY_UPDATE nor SETTINGS_DEPRECATE_HTTP2_PRIORITIES (id 9), so the
 * HEADERS priority block stands alone — nothing negotiates it away. Chrome 140
 * sends no PRIORITY_UPDATE from the client either (`ShouldSendPriorityUpdate`
 * has no call sites at 140.0.7339.80).
 */

import { describe, expect, it } from "vitest";
import { testCrypto, createFakeTransportPair, FakeTransport } from "./fake-transport.js";
import { createMockEventProvider } from "./test-helpers.js";
import { connectHttp2 } from "../src/connection.js";
import { serializeFrame, parseFrame, parseFrameHeader, FRAME_HEADER_LENGTH } from "../src/frame/frame.js";
import { HpackDecoder } from "../src/hpack/hpack.js";
import { FrameType } from "../src/types.js";
import { FrameParseError, InvalidOptionError } from "../src/errors.js";
import type { Frame, Http2Request, Http2StreamId } from "../src/types.js";

const ID = (n: number): Http2StreamId => n as Http2StreamId;

/** Concatenate two byte arrays. */
function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}

/** Render bytes as lowercase hex pairs, space-separated. */
function toHex(bytes: Uint8Array): string {
    return Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(" ");
}

/** Read one full frame's RAW wire bytes (header + payload), unparsed. */
async function readRawFrame(t: FakeTransport): Promise<Uint8Array> {
    let buf = t.readBuffer;
    while (buf.length < FRAME_HEADER_LENGTH) {
        const extra = await t.read();
        buf = concat(buf, extra);
    }
    const header = parseFrameHeader(buf);
    const total = FRAME_HEADER_LENGTH + header.length;
    while (buf.length < total) {
        const extra = await t.read();
        buf = concat(buf, extra);
    }
    t.readBuffer = buf.subarray(total);
    return buf.subarray(0, total);
}

/** Read raw bytes of the client's first HEADERS frame, skipping other frames. */
async function readRawHeadersFrame(server: FakeTransport): Promise<Uint8Array> {
    let raw: Uint8Array;
    do {
        raw = await readRawFrame(server);
    } while (parseFrameHeader(raw).type !== FrameType.HEADERS);
    return raw;
}

/** A server that completes the SETTINGS handshake (own SETTINGS + ACK). */
async function serverHandshake(server: FakeTransport): Promise<void> {
    await server.read(); // drain preface (PRI string + SETTINGS)
    await server.write(
        serializeFrame({
            type: FrameType.SETTINGS,
            flags: 0,
            streamId: ID(0),
            ack: false,
            settings: {},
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

/** A minimal response HEADERS (:status 200, END_STREAM) for the given stream. */
function responseOk(streamId: Http2StreamId): Frame {
    return {
        type: FrameType.HEADERS,
        flags: 0x5, // END_STREAM | END_HEADERS
        streamId,
        endHeaders: true,
        endStream: true,
        padded: false,
        payload: new Uint8Array([0x88]), // indexed static entry 8 = :status 200
    };
}

/** The fixed request every test sends — stable input for golden bytes. */
const goldenReq: Http2Request = {
    method: "GET",
    scheme: "https",
    authority: "example.com",
    path: "/index.html",
    headers: new Map([
        ["accept", "text/html"],
        ["user-agent", "ua-test/1"],
    ]),
    body: undefined,
};

/**
 * The chrome-140 connect options under test: priority block on every request
 * HEADERS (the capture's `80 00 00 00 ff`), NO padding (the capture has no
 * PADDED flag), pseudo-header order m,a,s,p, deterministic HPACK (defaults:
 * Huffman on, no indexing, 4096-byte table → no size-update prefix).
 */
function chrome140Options() {
    return {
        crypto: testCrypto,
        events: createMockEventProvider(),
        pseudoHeaderOrder: ["method", "authority", "scheme", "path"],
        headerOrder: ["accept", "user-agent"],
        initialPriority: { exclusive: true, streamDependency: ID(0), weight: 0xff },
    } as const;
}

/** The capture's request-HEADERS priority block: excl bit + dep 0 + weight 0xff. */
const ORACLE_PRIORITY_BLOCK = [0x80, 0x00, 0x00, 0x00, 0xff];

// =========================================================================
// Golden bytes — chrome-140 HEADERS frame with a fixed header set
// =========================================================================

describe("golden bytes: chrome-140 request HEADERS", () => {
    it("emits the exact oracle wire shape: flags 0x25, priority block 80 00 00 00 ff, no padding", async () => {
        const { client, server } = createFakeTransportPair();
        const serverDone = (async () => {
            await serverHandshake(server);
            const raw = await readRawHeadersFrame(server);
            // GOLDEN — full frame bytes with the fixed header set above.
            // Segments:
            //   00 00 25          length 37 = 5-byte priority block + 32-byte HPACK
            //   01                HEADERS
            //   25                END_STREAM | END_HEADERS | PRIORITY — capture
            //                     oracle; NO PADDED flag (0x8)
            //   00 00 00 01       stream 1
            //   80 00 00 00 ff    priority block — capture oracle (exclusive,
            //                     depends_on 0, logical weight 256 = wire 0xff)
            //   82 01 88 ...      HPACK fragment — deterministic encoder output
            //                     for the fixed header set (indexed static
            //                     entries for exact matches, literal-without-
            //                     indexing with static name refs otherwise)
            expect(toHex(raw)).toBe(
                "00 00 25 01 25 00 00 00 01 80 00 00 00 ff 82 01 88 2f 91 d3 5d 05 5c 87 a7 87 " +
                "85 0f 04 87 49 7c a5 89 d3 4d 1f 0f 2b 86 b4 6b 24 a8 4b 01",
            );
            // The parsed frame mirrors the same oracle facts.
            const parsed = parseFrame(raw);
            expect(parsed.type).toBe(FrameType.HEADERS);
            if (parsed.type !== FrameType.HEADERS) {
                return;
            }
            expect(parsed.endStream).toBe(true);
            expect(parsed.endHeaders).toBe(true);
            expect(parsed.padded).toBe(false);
            expect(parsed.padLength).toBeUndefined();
            expect(parsed.priority).toEqual({ exclusive: true, streamDependency: ID(0), weight: 0xff });
            // The fragment decodes to the exact header sequence (m,a,s,p).
            const headers = new HpackDecoder().decode(parsed.payload);
            expect(headers.map((h) => `${h.name}: ${h.value}`)).toEqual([
                ":method: GET",
                ":authority: example.com",
                ":scheme: https",
                ":path: /index.html",
                "accept: text/html",
                "user-agent: ua-test/1",
            ]);
            await server.write(serializeFrame(responseOk(parseFrameHeader(raw).streamId)));
        })();
        const conn = await connectHttp2({ transport: client, ...chrome140Options() });
        await conn.request(goldenReq);
        await conn.close();
        await serverDone;
    });

    it("attaches the priority block to EVERY request HEADERS (per-stream, not once)", async () => {
        const { client, server } = createFakeTransportPair();
        const serverDone = (async () => {
            await serverHandshake(server);
            // Chrome attaches the block on every stream-creating HEADERS
            // (spdy_session.cc CreateHeaders: has_priority = true, one HEADERS
            // per stream) — so both requests must carry it.
            for (let i = 0; i < 2; i++) {
                const raw = await readRawHeadersFrame(server);
                expect(raw[4]! & 0x20).toBe(0x20);
                const block = raw.subarray(FRAME_HEADER_LENGTH, FRAME_HEADER_LENGTH + 5);
                expect(Array.from(block)).toEqual(ORACLE_PRIORITY_BLOCK);
                await server.write(serializeFrame(responseOk(parseFrameHeader(raw).streamId)));
            }
        })();
        const conn = await connectHttp2({ transport: client, ...chrome140Options() });
        await conn.request(goldenReq);
        await conn.request(goldenReq);
        await conn.close();
        await serverDone;
    });
});

// =========================================================================
// HEADERS padding (headersPadding option, RFC 9113 §6.2)
// =========================================================================

describe("HEADERS padding: headersPadding option", () => {
    it("sets PADDED, writes the Pad Length byte first and zero octets last when padding is configured", async () => {
        const { client, server } = createFakeTransportPair();
        const serverDone = (async () => {
            await serverHandshake(server);
            const raw = await readRawHeadersFrame(server);
            // PADDED joins the capture's flag set: 0x25 | 0x8.
            expect(raw[4]).toBe(0x2d);
            const parsed = parseFrame(raw);
            if (parsed.type !== FrameType.HEADERS) {
                throw new Error("expected HEADERS");
            }
            expect(parsed.padded).toBe(true);
            expect(parsed.padLength).toBe(12);
            expect(parsed.priority).toEqual({ exclusive: true, streamDependency: ID(0), weight: 0xff });
            // Layout per RFC 9113 §6.2: [Pad Length][priority][fragment][zeros].
            expect(raw[FRAME_HEADER_LENGTH]).toBe(12);
            const priorityBlock = raw.subarray(FRAME_HEADER_LENGTH + 1, FRAME_HEADER_LENGTH + 6);
            expect(Array.from(priorityBlock)).toEqual(ORACLE_PRIORITY_BLOCK);
            // The last 12 bytes are the zero padding octets (MUST be zero).
            const padding = raw.subarray(raw.length - 12);
            expect(padding.every((b) => b === 0)).toBe(true);
            // What remains between priority block and padding is the bare
            // HPACK fragment — identical to the unpadded encoding.
            const fragment = parsed.payload;
            const headers = new HpackDecoder().decode(fragment);
            expect(headers[0]?.name).toBe(":method");
            expect(headers[0]?.value).toBe("GET");
            // Frame length accounting: payload = 1 + 5 + fragment + 12.
            expect(parseFrameHeader(raw).length).toBe(1 + 5 + fragment.length + 12);
            await server.write(serializeFrame(responseOk(parseFrameHeader(raw).streamId)));
        })();
        const conn = await connectHttp2({
            transport: client,
            ...chrome140Options(),
            headersPadding: 12,
        });
        await conn.request(goldenReq);
        await conn.close();
        await serverDone;
    });

    it("keeps the bare chrome-140 bytes for headersPadding 0 and absent (byte-identical)", async () => {
        /** Run one request with (or without) the padding option, return the client's HEADERS raw bytes. */
        const captureHeaders = async (headersPadding: number | undefined): Promise<Uint8Array> => {
            const { client, server } = createFakeTransportPair();
            let raw: Uint8Array = new Uint8Array(0);
            const serverDone = (async () => {
                await serverHandshake(server);
                raw = await readRawHeadersFrame(server);
                await server.write(serializeFrame(responseOk(parseFrameHeader(raw).streamId)));
            })();
            const conn = await connectHttp2({
                transport: client,
                ...chrome140Options(),
                ...(headersPadding === undefined ? {} : { headersPadding }),
            });
            await conn.request(goldenReq);
            await conn.close();
            await serverDone;
            return raw;
        };
        const absent = await captureHeaders(undefined);
        const zero = await captureHeaders(0);
        // headersPadding: 0 is the OFF value — byte-identical to the option
        // being absent, which is the capture's wire shape.
        expect(toHex(zero)).toBe(toHex(absent));
        // Both carry NO PADDED flag — the capture's flags byte 0x25.
        expect(absent[4]).toBe(0x25);
        expect(zero[4]).toBe(0x25);
    });

    it("rejects headersPadding outside 0..255 with InvalidOptionError before any byte is written", async () => {
        for (const bad of [-1, 256, 1.5, Number.NaN]) {
            const { client, server } = createFakeTransportPair();
            const err: unknown = await connectHttp2({
                transport: client,
                crypto: testCrypto,
                events: createMockEventProvider(),
                headersPadding: bad,
            }).then(
                () => null,
                (e: unknown) => e,
            );
            expect(err).toBeInstanceOf(InvalidOptionError);
            expect((err as InvalidOptionError).option).toBe("headersPadding");
            // The typed rejection happens before the connection preface — the
            // peer has received nothing.
            expect(server.readBuffer.length).toBe(0);
        }
    });
});

// =========================================================================
// HEADERS padding — frame codec level (RFC 9113 §6.2)
// =========================================================================

describe("HEADERS padding: frame codec", () => {
    it("round-trips a padded HEADERS frame through serialize + parse", () => {
        const frame: Frame = {
            type: FrameType.HEADERS,
            flags: 0x2d, // END_STREAM | PADDED | END_HEADERS | PRIORITY
            streamId: ID(3),
            endHeaders: true,
            endStream: true,
            padded: true,
            padLength: 4,
            priority: { exclusive: false, streamDependency: ID(0), weight: 16 },
            payload: new Uint8Array([0x88]),
        };
        const raw = serializeFrame(frame);
        // Payload = 1 (Pad Length) + 5 (priority) + 1 (fragment) + 4 (zeros).
        expect((raw[0]! << 16) | (raw[1]! << 8) | raw[2]!).toBe(11);
        expect(raw[4]).toBe(0x2d);
        expect(raw[FRAME_HEADER_LENGTH]).toBe(4);
        const parsed = parseFrame(raw);
        if (parsed.type !== FrameType.HEADERS) {
            throw new Error("expected HEADERS");
        }
        expect(parsed.padded).toBe(true);
        expect(parsed.padLength).toBe(4);
        expect(parsed.priority).toEqual({ exclusive: false, streamDependency: ID(0), weight: 16 });
        // `payload` is the bare fragment — padding stripped, HPACK-ready.
        expect(Array.from(parsed.payload)).toEqual([0x88]);
    });

    it("throws FrameParseError (RFC 9113 §6.2 PROTOCOL_ERROR) when padding consumes the payload", () => {
        // Payload [Pad Length=5][4 bytes] — padding 5 >= payload 5.
        const raw = new Uint8Array([
            0x00, 0x00, 0x05, // length 5
            0x01, 0x08, // HEADERS, PADDED
            0x00, 0x00, 0x00, 0x01, // stream 1
            0x05, 0x61, 0x62, 0x63, 0x64, // padLen 5 + 4 bytes
        ]);
        expect(() => parseFrame(raw)).toThrow(FrameParseError);
        // The RFC's rule is carried on the cause — the typed error's own
        // message stays the uniform "at offset N" shape.
        try {
            parseFrame(raw);
        } catch (e) {
            expect((e as FrameParseError).cause?.message).toMatch(/consumes the whole/);
        }
    });

    it("accepts the boundary case: padding one byte shorter than the payload leaves an empty fragment", () => {
        // Payload [Pad Length=4][4 bytes] — padding 4 < payload 5 → legal,
        // fragment is empty (RFC 9113 §6.2 note: a frame grows by one octet
        // with a zero Pad Length; here the fragment length is 0).
        const raw = new Uint8Array([
            0x00, 0x00, 0x05, // length 5
            0x01, 0x08, // HEADERS, PADDED
            0x00, 0x00, 0x00, 0x01, // stream 1
            0x04, 0x61, 0x62, 0x63, 0x64, // padLen 4 + 4 zero-value bytes
        ]);
        const parsed = parseFrame(raw);
        if (parsed.type !== FrameType.HEADERS) {
            throw new Error("expected HEADERS");
        }
        expect(parsed.padded).toBe(true);
        expect(parsed.padLength).toBe(4);
        expect(parsed.payload.length).toBe(0);
    });
});

// =========================================================================
// initialPriority validation (options boundary)
// =========================================================================

describe("initialPriority: option validation", () => {
    it("rejects a weight outside the 8-bit field with InvalidOptionError before any byte is written", async () => {
        for (const bad of [256, -1, 1.5]) {
            const { client, server } = createFakeTransportPair();
            const err: unknown = await connectHttp2({
                transport: client,
                crypto: testCrypto,
                events: createMockEventProvider(),
                initialPriority: { exclusive: true, streamDependency: ID(0), weight: bad },
            }).then(
                () => null,
                (e: unknown) => e,
            );
            expect(err).toBeInstanceOf(InvalidOptionError);
            expect((err as InvalidOptionError).option).toBe("initialPriority.weight");
            expect(server.readBuffer.length).toBe(0);
        }
    });

    it("rejects a streamDependency outside the 31-bit stream id range", async () => {
        const { client, server } = createFakeTransportPair();
        const err: unknown = await connectHttp2({
            transport: client,
            crypto: testCrypto,
            events: createMockEventProvider(),
            initialPriority: { exclusive: true, streamDependency: 0x80000000 as Http2StreamId, weight: 0xff },
        }).then(
            () => null,
            (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(InvalidOptionError);
        expect((err as InvalidOptionError).option).toBe("initialPriority.streamDependency");
        expect(server.readBuffer.length).toBe(0);
    });

    it("accepts the oracle values (exclusive, dep 0, wire weight 0xff) and starts the connection", async () => {
        const { client, server } = createFakeTransportPair();
        const serverDone = (async () => {
            await serverHandshake(server);
            const raw = await readRawHeadersFrame(server);
            expect(Array.from(raw.subarray(FRAME_HEADER_LENGTH, FRAME_HEADER_LENGTH + 5))).toEqual(
                ORACLE_PRIORITY_BLOCK,
            );
            await server.write(serializeFrame(responseOk(parseFrameHeader(raw).streamId)));
        })();
        const conn = await connectHttp2({
            transport: client,
            crypto: testCrypto,
            events: createMockEventProvider(),
            initialPriority: { exclusive: true, streamDependency: ID(0), weight: 0xff },
        });
        await conn.request(goldenReq);
        await conn.close();
        await serverDone;
    });
});
