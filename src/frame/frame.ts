/**
 * HTTP/2 frame parser and serializer.
 *
 * Pure wire-format logic — no I/O. The frame header is 9 bytes per RFC 7540
 * §4.1: length (24 bits), type (8 bits), flags (8 bits), reserved + stream id
 * (31 bits).
 */

import { FrameType, type Frame, type Http2SettingsKey, type Http2SettingsMap, type Http2StreamId, type PriorityFields, type SettingsFrame } from "../types.js";
import { assertNever, generateHttp2GreaseValue } from "../utils.js";
import { FrameParseError, FrameSizeError } from "../errors.js";
import { validateFrameType } from "../schemas.js";

/** The fixed 9-byte HTTP/2 frame header length. */
export const FRAME_HEADER_LENGTH = 9;

/** The maximum payload length (2^14 = 16384 by default, negotiable via SETTINGS). */
export const DEFAULT_MAX_FRAME_SIZE = 16_384;

/** Parsed frame header fields. */
export interface FrameHeader {
    readonly type: number;
    readonly flags: number;
    readonly streamId: Http2StreamId;
    readonly length: number;
}

/**
 * Serialize a frame into wire bytes (header + payload).
 *
 * The caller is responsible for splitting oversized payloads across multiple
 * frames — this function writes one frame only.
 */
export function serializeFrame(frame: Frame): Uint8Array {
    const payload = serializePayload(frame);
    const length = payload.length;
    const header = new Uint8Array(FRAME_HEADER_LENGTH);
    const view = new DataView(header.buffer);
    // 24-bit length across bytes 0-2.
    view.setUint8(0, (length >>> 16) & 0xff);
    view.setUint8(1, (length >>> 8) & 0xff);
    view.setUint8(2, length & 0xff);
    view.setUint8(3, frame.type);
    view.setUint8(4, frame.flags);
    // Stream id — top bit is reserved.
    view.setUint32(5, frame.streamId & 0x7fffffff);
    const out = new Uint8Array(FRAME_HEADER_LENGTH + length);
    out.set(header, 0);
    out.set(payload, FRAME_HEADER_LENGTH);
    return out;
}

/**
 * Encode the 5-byte priority block shared by PRIORITY frames (§6.3) and
 * HEADERS frames with the PRIORITY flag (§6.2): exclusive bit + 31-bit stream
 * dependency, then the 8-bit weight.
 */
function serializePriorityFields(fields: PriorityFields): Uint8Array {
    const out = new Uint8Array(5);
    const view = new DataView(out.buffer);
    const exclusive = fields.exclusive ? 0x80000000 : 0;
    view.setUint32(0, Math.trunc(exclusive | (fields.streamDependency & 0x7fffffff)));
    out[4] = fields.weight & 0xff;
    return out;
}

/** Concatenate two payload byte arrays (priority block + header block). */
function concatPayloads(a: Uint8Array, b: Uint8Array): Uint8Array {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}

/**
 * The maximum value of the HEADERS Pad Length field — one byte (RFC 9113 §6.2).
 */
export const MAX_HEADERS_PAD_LENGTH = 255;

/** Size of the fixed promised-stream-id field every PUSH_PROMISE carries (RFC 9113 §6.6). */
const PROMISED_STREAM_ID_BYTES = 4;

/**
 * The maximum value of the priority Weight field — one byte. The encoding is
 * RFC 9113 §6.2 together with RFC 7540 §6.2: the field value plus one is the
 * logical weight between 1 and 256.
 */
export const MAX_PRIORITY_WEIGHT = 255;

/**
 * Wrap the HEADERS payload with padding when the PADDED flag is set (RFC 9113
 * §6.2): the 8-bit Pad Length field (the count of trailing zero octets,
 * excluding the field byte itself) goes FIRST in the payload, before the
 * priority block and the field block fragment, and `padLength` zero octets
 * follow — the RFC mandates zeros on send, and the zero-initialized Uint8Array
 * guarantees exactly that without copying padding bytes around.
 */
function wrapHeadersPayloadWithPadding(
    inner: Uint8Array,
    padLength: number,
): Uint8Array {
    const out = new Uint8Array(1 + inner.length + padLength);
    out[0] = padLength;
    out.set(inner, 1);
    return out;
}

/** Serialize just the payload — dispatches on frame type. */
function serializePayload(frame: Frame): Uint8Array {
    switch (frame.type) {
        case FrameType.DATA:
        case FrameType.PUSH_PROMISE:
        case FrameType.CONTINUATION:
            return frame.payload;
        case FrameType.HEADERS: {
            // Wire payload layout (RFC 9113 §6.2, HEADERS Frame figure):
            //   [Pad Length (8)] [priority block] [field block fragment] [padding]
            // The PRIORITY flag (0x20) puts the 5-byte priority block before
            // the fragment — the Chrome 131/140 oracle sends flags 0x25 with
            // { exclusive: 1, dependency 0, weight 0xff } on requests. The
            // PADDED flag (0x8) puts the Pad Length byte first and `padLength`
            // zero octets after the fragment; its presence — not the `padded`
            // boolean — is the serialize-side source of truth, mirroring how
            // `priority` drives the PRIORITY flag.
            let inner: Uint8Array = frame.payload;
            if (frame.priority !== undefined) {
                inner = concatPayloads(serializePriorityFields(frame.priority), inner);
            }
            return frame.padLength === undefined
                ? inner
                : wrapHeadersPayloadWithPadding(inner, frame.padLength);
        }
        case FrameType.PRIORITY:
            return serializePriorityFields(frame);
        case FrameType.RST_STREAM: {
            const out = new Uint8Array(4);
            new DataView(out.buffer).setUint32(0, Math.trunc(frame.errorCode));
            return out;
        }
        case FrameType.SETTINGS: {
            // SETTINGS ACK frames MUST have an empty payload (RFC 7540 §6.5).
            if (frame.ack) {
                return new Uint8Array(0);
            }
            // Build the ordered list of [id, value] pairs to serialize.
            const entries = collectSettingsEntries(frame);
            const out = new Uint8Array(entries.length * 6);
            const view = new DataView(out.buffer);
            entries.forEach(([id, value], i) => {
                view.setUint16(i * 6, id);
                view.setUint32(i * 6 + 2, Math.trunc(value));
            });
            return out;
        }
        case FrameType.PING: {
            const out = new Uint8Array(8);
            const view = new DataView(out.buffer);
            view.setBigUint64(0, frame.opaqueData);
            return out;
        }
        case FrameType.GOAWAY: {
            const out = new Uint8Array(8 + frame.debugData.length);
            const view = new DataView(out.buffer);
            view.setUint32(0, frame.lastStreamId & 0x7fffffff);
            view.setUint32(4, Math.trunc(frame.errorCode));
            out.set(frame.debugData, 8);
            return out;
        }
        case FrameType.WINDOW_UPDATE: {
            const out = new Uint8Array(4);
            new DataView(out.buffer).setUint32(0, frame.windowSizeIncrement & 0x7fffffff);
            return out;
        }
        default:
            return assertNever(frame);
    }
}

/**
 * Build the ordered `[id, value]` list for a SETTINGS payload.
 *
 * Order precedence:
 *   1. GREASE setting (when `grease` is true) — always first (Chrome pattern).
 *   2. When `settingsOrder` is present: ONLY the settings it lists, in that
 *      order. Unlisted settings are silently DROPPED — real browsers emit a
 *      fixed set (Chrome 131/140 oracle: exactly ids 1, 2, 4, 6), and
 *      appending the leftovers produced a 6-entry frame no real client sends.
 *      Callers wanting a setting on the wire must list it.
 *   3. When `settingsOrder` is absent: all settings in natural
 *      (ascending-sorted) key order — matching pre-impersonation behaviour.
 */
function collectSettingsEntries(frame: SettingsFrame): Array<[number, number]> {
    const entries: Array<[number, number]> = [];

    // GREASE goes first (RFC 8701 — Chrome inserts it before real settings).
    if (frame.grease === true) {
        entries.push([generateHttp2GreaseValue(), 0]);
    }

    const order = frame.settingsOrder;
    const settings = frame.settings as Http2SettingsMap;

    if (order === undefined) {
        // No explicit order — natural key order (ascending for integer keys).
        for (const [key, value] of Object.entries(settings)) {
            if (value !== undefined) {
                entries.push([Number(key), value]);
            }
        }
    } else {
        // Explicit order: emit only the listed ids that have a defined value.
        for (const id of order) {
            const value = settings[id as Http2SettingsKey];
            if (value !== undefined) {
                entries.push([id, value]);
            }
        }
    }

    return entries;
}

/**
 * Parse a 9-byte frame header. Returns the header fields so the caller knows
 * how many payload bytes to read next.
 */
export function parseFrameHeader(buf: Uint8Array): FrameHeader {
    if (buf.length < FRAME_HEADER_LENGTH) {
        throw new FrameParseError(0);
    }
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const length = (view.getUint8(0) << 16) | (view.getUint8(1) << 8) | view.getUint8(2);
    const type = view.getUint8(3);
    const flags = view.getUint8(4);
    const streamId = (view.getUint32(5) & 0x7fffffff) as Http2StreamId;
    return { type, flags, streamId, length };
}

/**
 * Parse a full frame (header + payload) from a buffer.
 *
 * The buffer must contain at least `FRAME_HEADER_LENGTH + header.length` bytes.
 *
 * @throws {RangeError} if the buffer is too short.
 */
export function parseFrame(buf: Uint8Array): Frame {
    const header = parseFrameHeader(buf);
    const payloadStart = FRAME_HEADER_LENGTH;
    const payloadEnd = payloadStart + header.length;
    if (buf.length < payloadEnd) {
        throw new FrameParseError(payloadStart);
    }
    const payload = buf.slice(payloadStart, payloadEnd);
    return decodeFrame(header.type, header.flags, header.streamId, payload);
}

/**
 * Decode the leading 5-byte priority block of a PRIORITY frame or a HEADERS
 * frame with the PRIORITY flag (RFC 7540 §6.2/§6.3): exclusive bit + 31-bit
 * stream dependency, then the 8-bit weight.
 */
function decodePriorityFields(payload: Uint8Array): PriorityFields {
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const depRaw = view.getUint32(0);
    return {
        exclusive: (depRaw & 0x80000000) !== 0,
        streamDependency: (depRaw & 0x7fffffff) as Http2StreamId,
        weight: payload[4] ?? 0,
    };
}

/**
 * Decode a frame body given its header fields and payload bytes.
 *
 * The type byte is validated against known frame types before construction.
 * Each branch constructs a frame object with the correct literal `type`
 * discriminant — no `as Frame` casts. Unknown type bytes are rejected by
 * {@link validateFrameType} and surfaced as a {@link FrameParseError}.
 */
function decodeFrame(type: number, flags: number, streamId: Http2StreamId, payload: Uint8Array): Frame {
    const validType = validateFrameType(type);
    if (validType === undefined) {
        // Unknown frame types MUST be ignored per RFC 7540 §4.1 — return a
        // generic frame so callers can still observe the type.
        return { type: FrameType.DATA, flags, streamId, payload };
    }
    switch (validType) {
        case FrameType.DATA:
            return { type: validType, flags, streamId, payload };
        case FrameType.HEADERS: {
            // Wire payload layout (RFC 9113 §6.2): [Pad Length (8)] optional
            // 5-byte priority block (PRIORITY flag 0x20), the field block
            // fragment, then `padLength` zero octets. Strip padding FIRST so
            // `payload` is always the bare header block fragment downstream
            // HPACK decoding expects — same invariant as the priority strip.
            let body = payload;
            let padLength: number | undefined;
            if ((flags & 0x8) !== 0) {
                const padLengthField = payload[0] ?? 0;
                // RFC 9113 §6.2: "If the length of the padding is the length
                // of the frame payload or greater, the recipient MUST treat
                // this as a connection error of type PROTOCOL_ERROR" — and a
                // PADDED payload too short to carry even the Pad Length byte
                // satisfies that condition. The fatal path surfaces it as a
                // FrameParseError like any other hostile-bytes parse failure.
                if (padLengthField >= payload.length) {
                    throw new FrameParseError(0, {
                        cause: new Error(
                            `HEADERS Pad Length ${padLengthField} consumes the whole ${payload.length}-byte payload`,
                        ),
                    });
                }
                padLength = padLengthField;
                body = payload.subarray(1, payload.length - padLengthField);
            }
            const hasPriority = (flags & 0x20) !== 0;
            const priority = hasPriority ? decodePriorityFields(body) : undefined;
            return {
                type: validType,
                flags,
                streamId,
                endHeaders: (flags & 0x4) !== 0,
                endStream: (flags & 0x1) !== 0,
                padded: (flags & 0x8) !== 0,
                ...(padLength === undefined ? {} : { padLength }),
                ...(priority === undefined ? {} : { priority }),
                payload: hasPriority ? (body.subarray(5) as Uint8Array) : body,
            };
        }
        case FrameType.PRIORITY:
            return {
                type: validType,
                flags,
                streamId,
                ...decodePriorityFields(payload),
            };
        case FrameType.RST_STREAM:
            return {
                type: validType,
                flags,
                streamId,
                errorCode: new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0),
            };
        case FrameType.SETTINGS: {
            // RFC 9113 §6.5: a non-ACK SETTINGS payload MUST be a multiple of
            // 6 octets, and an ACK MUST be empty. Either violation is a
            // FRAME_SIZE_ERROR connection error; silently ignoring the trailing
            // bytes would let a malformed frame through as if it were valid.
            const ack = (flags & 0x1) !== 0;
            if (ack && payload.length > 0) {
                throw new FrameSizeError(
                    payload.length,
                    flags,
                    "the SETTINGS rule that an ACK payload is empty",
                );
            }
            if (!ack && payload.length % 6 !== 0) {
                throw new FrameSizeError(
                    payload.length,
                    flags,
                    "the SETTINGS rule that a payload is a multiple of 6 octets",
                );
            }
            const settings: Record<number, number> = {};
            const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
            for (let i = 0; i + 6 <= payload.length; i += 6) {
                const id = view.getUint16(i);
                const value = view.getUint32(i + 2);
                settings[id] = value;
            }
            return {
                type: validType,
                flags,
                streamId: 0 as Http2StreamId,
                ack,
                settings,
            };
        }
        case FrameType.PUSH_PROMISE: {
            // Wire payload layout (RFC 9113 §6.6): [Pad Length (8)] when the
            // PADDED flag is set, then the 4-byte promised stream id, the field
            // block fragment, and finally `padLength` zero octets. Strip
            // padding FIRST so `payload` is always the bare field block
            // fragment downstream HPACK decoding expects — the same invariant
            // the HEADERS decoder establishes.
            let body = payload;
            if ((flags & 0x8) !== 0) {
                const padLengthField = payload[0] ?? 0;
                // RFC 9113 §6.6 carries the same rule as §6.2 HEADERS: a Pad
                // Length that consumes the whole payload (or leaves nothing
                // for even the promised-stream-id field) is a connection error
                // of type PROTOCOL_ERROR.
                if (padLengthField >= payload.length) {
                    throw new FrameParseError(0, {
                        cause: new Error(
                            `PUSH_PROMISE Pad Length ${padLengthField} consumes the whole ${payload.length}-byte payload`,
                        ),
                    });
                }
                body = payload.subarray(1, payload.length - padLengthField);
            }
            // A stripped body shorter than the fixed id field must be rejected
            // rather than read on: a subarray keeps the whole backing buffer,
            // so a bare DataView would silently consume padding octets as id
            // bytes (RFC 9113 §4.2/§6.6 FRAME_SIZE_ERROR).
            if (body.length < PROMISED_STREAM_ID_BYTES) {
                throw new FrameSizeError(
                    body.length,
                    flags,
                    "the PUSH_PROMISE rule that the promised stream id follows the pad length",
                );
            }
            return {
                type: validType,
                flags,
                streamId,
                endHeaders: (flags & 0x4) !== 0,
                padded: (flags & 0x8) !== 0,
                promisedStreamId: (
                    new DataView(body.buffer, body.byteOffset, PROMISED_STREAM_ID_BYTES).getUint32(0) &
                    0x7fffffff
                ) as Http2StreamId,
                payload: body.slice(PROMISED_STREAM_ID_BYTES),
            };
        }
        case FrameType.PING:
            return {
                type: validType,
                flags,
                streamId: 0 as Http2StreamId,
                ack: (flags & 0x1) !== 0,
                opaqueData: new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getBigUint64(0),
            };
        case FrameType.GOAWAY: {
            const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
            return {
                type: validType,
                flags,
                streamId: 0 as Http2StreamId,
                lastStreamId: (view.getUint32(0) & 0x7fffffff) as Http2StreamId,
                errorCode: view.getUint32(4),
                debugData: payload.slice(8),
            };
        }
        case FrameType.WINDOW_UPDATE:
            return {
                type: validType,
                flags,
                streamId,
                windowSizeIncrement: new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0) &
                    0x7fffffff,
            };
        case FrameType.CONTINUATION:
            return {
                type: validType,
                flags,
                streamId,
                endHeaders: (flags & 0x4) !== 0,
                payload,
            };
        default:
            // Unreachable — validateFrameType narrows to known types only.
            return { type: validType, flags, streamId, payload };
    }
}
