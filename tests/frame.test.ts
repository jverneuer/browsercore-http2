/**
 * Frame serialize/parse round-trip tests for every HTTP/2 frame type.
 *
 * PLAN.md Step 2: "Full frame parse/serialize for each type." The existing
 * http2.test.ts only covered SETTINGS; this file exercises every Frame variant
 * through serializeFrame + parseFrame, plus the parse-error paths and the
 * unknown-type fallback.
 */

import { describe, expect, it } from "vitest";
import { serializeFrame, parseFrame, parseFrameHeader } from "../src/frame/frame.js";
import { FRAME_HEADER_LENGTH } from "../src/frame/frame.js";
import { FrameParseError, FrameSizeError } from "../src/errors.js";
import type { Frame, Http2StreamId } from "../src/types.js";
import { FrameType } from "../src/types.js";

const ID = (n: number): Http2StreamId => n as Http2StreamId;

/** Assert that a frame survives a serialize -> parse round trip unchanged. */
function roundTrip(frame: Frame): void {
    const bytes = serializeFrame(frame);
    const parsed = parseFrame(bytes);
    expect(parsed.type).toBe(frame.type);
    expect(parsed.flags).toBe(frame.flags);
    expect(parsed.streamId).toBe(frame.streamId);
}

describe("DATA frame", () => {
    it("round-trips a bare DATA frame", () => {
        roundTrip({
            type: FrameType.DATA,
            flags: 0,
            streamId: ID(1),
            payload: new Uint8Array([1, 2, 3]),
        });
    });

    it("round-trips DATA with END_STREAM flag", () => {
        roundTrip({
            type: FrameType.DATA,
            flags: 0x1,
            streamId: ID(5),
            payload: new Uint8Array([9]),
        });
    });

    it("round-trips padded DATA (PADDED flag 0x8)", () => {
        roundTrip({
            type: FrameType.DATA,
            flags: 0x8,
            streamId: ID(1),
            payload: new Uint8Array([0, 0x61, 0x62]), // padLen=0 + "ab"
        });
    });
});

describe("HEADERS frame", () => {
    // The HEADERS parser extracts the flag-derived booleans and passes the
    // payload through verbatim — EXCEPT when the PRIORITY flag (0x20) is set:
    // the leading 5-byte priority block is then exposed as `priority` and
    // stripped from the payload (RFC 7540 §6.2).
    it("round-trips HEADERS with END_HEADERS flag", () => {
        const frame: Frame = {
            type: FrameType.HEADERS,
            flags: 0x4, // END_HEADERS
            streamId: ID(1),
            endHeaders: true,
            endStream: false,
            padded: false,
            payload: new Uint8Array([0x80, 0, 0, 0, 200]),
        };
        const parsed = parseFrame(serializeFrame(frame));
        expect(parsed.type).toBe(FrameType.HEADERS);
        expect((parsed as { endHeaders: boolean }).endHeaders).toBe(true);
        expect((parsed as { payload: Uint8Array }).payload).toEqual(
            new Uint8Array([0x80, 0, 0, 0, 200]),
        );
    });

    it("round-trips HEADERS with END_STREAM + END_HEADERS", () => {
        const frame: Frame = {
            type: FrameType.HEADERS,
            flags: 0x5, // END_HEADERS | END_STREAM
            streamId: ID(3),
            endHeaders: true,
            endStream: true,
            padded: false,
            payload: new Uint8Array(0),
        };
        const parsed = parseFrame(serializeFrame(frame));
        expect((parsed as { endStream: boolean }).endStream).toBe(true);
    });

    it("serializes + decodes the 5-byte priority block when PRIORITY flag 0x20 is set", () => {
        // Chrome 131/140 oracle: flags 0x25 with
        // { exclusive: true, streamDependency: 0, weight: 0xff }.
        const frame: Frame = {
            type: FrameType.HEADERS,
            flags: 0x25, // END_STREAM | END_HEADERS | PRIORITY
            streamId: ID(1),
            endHeaders: true,
            endStream: true,
            padded: false,
            priority: { exclusive: true, streamDependency: ID(0), weight: 255 },
            payload: new Uint8Array([0x82, 0x87]), // :method GET, :scheme https
        };
        const bytes = serializeFrame(frame);
        // Wire: 5-byte priority block prefixes the header block fragment.
        expect(Array.from(bytes.subarray(FRAME_HEADER_LENGTH, FRAME_HEADER_LENGTH + 5))).toEqual([
            0x80, 0x00, 0x00, 0x00, 0xff,
        ]);
        expect(Array.from(bytes.subarray(FRAME_HEADER_LENGTH + 5))).toEqual([0x82, 0x87]);
        // Decode: the block is exposed as `priority` and stripped from payload.
        const parsed = parseFrame(bytes) as { priority?: { exclusive: boolean; streamDependency: Http2StreamId; weight: number }; payload: Uint8Array };
        expect(parsed.priority).toEqual({ exclusive: true, streamDependency: ID(0), weight: 255 });
        expect(Array.from(parsed.payload)).toEqual([0x82, 0x87]);
    });
});

describe("PRIORITY frame", () => {
    it("round-trips a PRIORITY frame with the exclusive bit", () => {
        const frame: Frame = {
            type: FrameType.PRIORITY,
            flags: 0,
            streamId: ID(0),
            exclusive: true,
            streamDependency: ID(7),
            weight: 128,
        };
        const parsed = parseFrame(serializeFrame(frame));
        expect(parsed.type).toBe(FrameType.PRIORITY);
        expect((parsed as { exclusive: boolean }).exclusive).toBe(true);
        expect((parsed as { streamDependency: Http2StreamId }).streamDependency).toBe(ID(7));
        expect((parsed as { weight: number }).weight).toBe(128);
    });
});

describe("RST_STREAM frame", () => {
    it("round-trips a RST_STREAM frame with an error code", () => {
        const frame: Frame = {
            type: FrameType.RST_STREAM,
            flags: 0,
            streamId: ID(1),
            errorCode: 0x2, // INTERNAL_ERROR
        };
        const parsed = parseFrame(serializeFrame(frame));
        expect(parsed.type).toBe(FrameType.RST_STREAM);
        expect((parsed as { errorCode: number }).errorCode).toBe(0x2);
    });
});

describe("SETTINGS frame", () => {
    it("round-trips an ACK (empty) settings frame", () => {
        const frame: Frame = {
            type: FrameType.SETTINGS,
            flags: 0x1, // ACK
            streamId: ID(0),
            ack: true,
            settings: {},
        };
        const parsed = parseFrame(serializeFrame(frame));
        expect((parsed as { ack: boolean }).ack).toBe(true);
        expect((parsed as { settings: Record<number, number> }).settings).toEqual({});
    });

    it("round-trips a settings frame with multiple entries", () => {
        const frame: Frame = {
            type: FrameType.SETTINGS,
            flags: 0,
            streamId: ID(0),
            ack: false,
            settings: { [0x1]: 4096, [0x3]: 100 },
        };
        const parsed = parseFrame(serializeFrame(frame));
        const s = (parsed as { settings: Record<number, number> }).settings;
        expect(s[0x1]).toBe(4096);
        expect(s[0x3]).toBe(100);
    });

    it("rejects a non-ACK SETTINGS payload whose length is not a multiple of 6", () => {
        // RFC 9113 §6.5: a length other than a multiple of 6 octets is a
        // FRAME_SIZE_ERROR connection error. The old decoder silently ignored
        // the trailing bytes and accepted the frame.
        for (const length of [1, 5, 7]) {
            const parsed = (): unknown =>
                parseFrame(rawWireFrame(FrameType.SETTINGS, 0, 0, new Uint8Array(length)));
            expect(parsed).toThrow(FrameSizeError);
            try {
                parsed();
            } catch (err) {
                expect(err).toBeInstanceOf(FrameSizeError);
                expect((err as FrameSizeError).kind).toBe("FrameSizeError");
                expect((err as FrameSizeError).flags & 0x1).toBe(0);
                expect((err as FrameSizeError).payloadLength).toBe(length);
            }
        }
    });

    it("rejects a SETTINGS ACK that carries a payload", () => {
        // RFC 9113 §6.5: an ACK with a length other than 0 is a
        // FRAME_SIZE_ERROR connection error.
        const parsed = (): unknown =>
            parseFrame(rawWireFrame(FrameType.SETTINGS, 0x1, 0, new Uint8Array(6)));
        expect(parsed).toThrow(FrameSizeError);
        try {
            parsed();
        } catch (err) {
            expect((err as FrameSizeError).kind).toBe("FrameSizeError");
            expect((err as FrameSizeError).flags & 0x1).toBe(1);
            expect((err as FrameSizeError).payloadLength).toBe(6);
            expect((err as FrameSizeError).errorCode).toBe(0x6);
        }
    });
});

/** Hand-build a raw frame; the typed serializer cannot express every wire shape under test. */
function rawWireFrame(type: number, flags: number, streamId: number, payload: Uint8Array): Uint8Array {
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

describe("PUSH_PROMISE frame", () => {
    it("strips PADDED padding so the payload is the bare header block fragment", () => {
        // RFC 9113 §6.10 payload: [Pad Length (8)][promised stream id (4)]
        // [field block fragment][padding]. The decoder must recover the same
        // `payload`/`promisedStreamId` values a non-padded frame carries.
        const promised = ID(2);
        const fragment = new Uint8Array([0xbe]);
        const padLength = 3;
        const wirePayload = new Uint8Array(1 + 4 + fragment.length + padLength);
        wirePayload[0] = padLength;
        new DataView(wirePayload.buffer).setUint32(1, promised & 0x7fffffff);
        wirePayload.set(fragment, 5);
        const parsed = parseFrame(
            rawWireFrame(FrameType.PUSH_PROMISE, 0x4 | 0x8, 1, wirePayload),
        );
        expect(parsed.type).toBe(FrameType.PUSH_PROMISE);
        if (parsed.type === FrameType.PUSH_PROMISE) {
            expect(parsed.promisedStreamId).toBe(promised);
            expect(parsed.payload).toEqual(fragment);
            expect(parsed.padded).toBe(true);
            expect(parsed.endHeaders).toBe(true);
        }
    });

    it("rejects a PADDED PUSH_PROMISE whose Pad Length consumes the whole payload", () => {
        // Mirrors the HEADERS rule (RFC 9113 §6.2/§6.6): a Pad Length equal
        // to or greater than the payload length leaves no field block and is
        // a PROTOCOL_ERROR connection error.
        const wirePayload = new Uint8Array([1]); // padLength 1 >= payload length 1
        expect(() => parseFrame(rawWireFrame(FrameType.PUSH_PROMISE, 0x8, 1, wirePayload))).toThrow(
            FrameParseError,
        );
        // An empty PADDED payload carries no Pad Length byte at all, which
        // satisfies the same condition (0 >= 0).
        expect(() => parseFrame(rawWireFrame(FrameType.PUSH_PROMISE, 0x8, 1, new Uint8Array(0)))).toThrow(
            FrameParseError,
        );
    });

    it("rejects a padded PUSH_PROMISE whose promised-stream-id is cut short", () => {
        // After the pad byte and trailing padding are stripped, fewer than 4
        // octets must remain for the promised stream id; RFC 9113 §4.2 makes
        // that a FRAME_SIZE_ERROR. Reading on anyway would silently consume
        // padding octets as id bytes (the defect under test).
        const filler = 0xab;
        for (const [length, pad] of [[5, 4], [6, 4], [7, 4], [8, 4]] as const) {
            const wirePayload = new Uint8Array(length).fill(filler);
            wirePayload[0] = pad;
            let caught: unknown;
            try {
                parseFrame(rawWireFrame(FrameType.PUSH_PROMISE, 0x8, 1, wirePayload));
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(FrameSizeError);
            expect((caught as FrameSizeError).kind).toBe("FrameSizeError");
            expect((caught as FrameSizeError).errorCode).toBe(0x6);
        }
        // A non-padded payload shorter than the id field is the same error.
        expect(() =>
            parseFrame(rawWireFrame(FrameType.PUSH_PROMISE, 0x4, 1, new Uint8Array(3)))
        ).toThrow(FrameSizeError);
        // Boundary: exactly 4 octets survive the strip — accepted and decoded.
        const promised = ID(2);
        const boundary = new Uint8Array(9);
        boundary[0] = 4;
        new DataView(boundary.buffer).setUint32(1, promised & 0x7fffffff);
        const parsed = parseFrame(rawWireFrame(FrameType.PUSH_PROMISE, 0x8, 1, boundary));
        if (parsed.type === FrameType.PUSH_PROMISE) {
            expect(parsed.promisedStreamId).toBe(promised);
            expect(parsed.payload).toEqual(new Uint8Array(0));
        }
    });

    it("round-trips a PUSH_PROMISE frame with a promised stream id", () => {
        // PUSH_PROMISE wire payload is the 4-byte promised stream id followed by
        // the header-block fragment. serializePayload returns payload as-is, so
        // the caller builds these wire bytes (the promisedStreamId field is a
        // parsed-out convenience that serialize does not re-encode).
        const promised = ID(2);
        const fragment = new Uint8Array([0xBE]);
        const wire = new Uint8Array(4 + fragment.length);
        new DataView(wire.buffer).setUint32(0, promised & 0x7fffffff);
        wire.set(fragment, 4);
        const frame: Frame = {
            type: FrameType.PUSH_PROMISE,
            flags: 0x4, // END_HEADERS
            streamId: ID(1),
            endHeaders: true,
            padded: false,
            promisedStreamId: promised,
            payload: wire,
        };
        const parsed = parseFrame(serializeFrame(frame));
        expect(parsed.type).toBe(FrameType.PUSH_PROMISE);
        expect((parsed as { promisedStreamId: Http2StreamId }).promisedStreamId).toBe(promised);
        expect((parsed as { payload: Uint8Array }).payload).toEqual(fragment);
    });
});

describe("PING frame", () => {
    it("round-trips a PING frame and its ACK", () => {
        const opaque = 0xfedcba9876543210n;
        for (const ack of [false, true]) {
            const frame: Frame = {
                type: FrameType.PING,
                flags: ack ? 0x1 : 0,
                streamId: ID(0),
                ack,
                opaqueData: opaque,
            };
            const parsed = parseFrame(serializeFrame(frame));
            expect((parsed as { opaqueData: bigint }).opaqueData).toBe(opaque);
            expect((parsed as { ack: boolean }).ack).toBe(ack);
        }
    });
});

describe("GOAWAY frame", () => {
    it("round-trips a GOAWAY frame with debug data", () => {
        const frame: Frame = {
            type: FrameType.GOAWAY,
            flags: 0,
            streamId: ID(0),
            lastStreamId: ID(11),
            errorCode: 0x1,
            debugData: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
        };
        const parsed = parseFrame(serializeFrame(frame));
        expect(parsed.type).toBe(FrameType.GOAWAY);
        expect((parsed as { lastStreamId: Http2StreamId }).lastStreamId).toBe(ID(11));
        expect((parsed as { errorCode: number }).errorCode).toBe(0x1);
        expect((parsed as { debugData: Uint8Array }).debugData).toEqual(
            new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
        );
    });
});

describe("WINDOW_UPDATE frame", () => {
    it("round-trips a connection-level WINDOW_UPDATE", () => {
        const frame: Frame = {
            type: FrameType.WINDOW_UPDATE,
            flags: 0,
            streamId: ID(0),
            windowSizeIncrement: 66635,
        };
        const parsed = parseFrame(serializeFrame(frame));
        expect(parsed.type).toBe(FrameType.WINDOW_UPDATE);
        expect((parsed as { windowSizeIncrement: number }).windowSizeIncrement).toBe(66635);
    });

    it("round-trips a stream-level WINDOW_UPDATE", () => {
        const frame: Frame = {
            type: FrameType.WINDOW_UPDATE,
            flags: 0,
            streamId: ID(5),
            windowSizeIncrement: 1024,
        };
        const parsed = parseFrame(serializeFrame(frame));
        expect((parsed as { streamId: Http2StreamId }).streamId).toBe(ID(5));
        expect((parsed as { windowSizeIncrement: number }).windowSizeIncrement).toBe(1024);
    });
});

describe("CONTINUATION frame", () => {
    it("round-trips a CONTINUATION frame with END_HEADERS", () => {
        const frame: Frame = {
            type: FrameType.CONTINUATION,
            flags: 0x4, // END_HEADERS
            streamId: ID(1),
            endHeaders: true,
            payload: new Uint8Array([0x01, 0x02, 0x03]),
        };
        const parsed = parseFrame(serializeFrame(frame));
        expect(parsed.type).toBe(FrameType.CONTINUATION);
        expect((parsed as { endHeaders: boolean }).endHeaders).toBe(true);
        expect((parsed as { payload: Uint8Array }).payload).toEqual(new Uint8Array([0x01, 0x02, 0x03]));
    });
});

describe("parse error paths", () => {
    it("throws FrameParseError when the buffer is too short for a frame header", () => {
        const buf = new Uint8Array([0, 0, 0, 0]); // only 4 bytes, header needs 9
        expect(() => parseFrameHeader(buf)).toThrow(FrameParseError);
        expect(() => parseFrame(buf)).toThrow(FrameParseError);
    });

    it("throws FrameParseError when the buffer is too short for the advertised payload", () => {
        // Header advertises a 10-byte payload but the buffer only has 3 more bytes.
        const header = new Uint8Array(FRAME_HEADER_LENGTH);
        const view = new DataView(header.buffer);
        view.setUint8(0, 0);
        view.setUint8(1, 0);
        view.setUint8(2, 10); // length = 10
        view.setUint8(3, FrameType.DATA);
        const buf = new Uint8Array([...header, 1, 2, 3]);
        expect(() => parseFrame(buf)).toThrow(FrameParseError);
    });

    it("parses an unknown frame type into a generic frame (RFC 7540 §4.1)", () => {
        // Type 0xFF is reserved; the parser must ignore it gracefully.
        const header = new Uint8Array(FRAME_HEADER_LENGTH);
        const view = new DataView(header.buffer);
        view.setUint8(2, 2); // length = 2
        view.setUint8(3, 0xFF); // unknown type
        view.setUint32(5, 0);
        const buf = new Uint8Array([...header, 0xAA, 0xBB]);
        const parsed = parseFrame(buf);
        // The fallback returns a DATA-shaped frame carrying the raw payload —
        // narrow the Frame union before reading `payload`.
        expect(parsed.type).toBe(FrameType.DATA);
        if (parsed.type === FrameType.DATA) {
            expect(parsed.payload).toEqual(new Uint8Array([0xAA, 0xBB]));
        }
    });
});
