/**
 * @browsercore/http2 — public API surface.
 *
 * HTTP/2 framing over any duplex byte stream. No knowledge of TLS or TCP.
 * Higher layers (fetch, profiles) compose exclusively through these exports.
 */

export { connectHttp2, Http2ConnectionImpl } from "./connection.js";

export {
    ConnectionClosedError,
    FlowControlError,
    FrameParseError,
    FrameSizeError,
    GoawayReceivedError,
    Http2Error,
    Http2PingTimeoutError,
    InvalidOptionError,
    MalformedHeadersError,
    ResponseHeadersHookError,
    RstStreamError,
    SettingsAckTimeoutError,
    StreamClosedError,
} from "./errors.js";

export {
    FRAME_HEADER_LENGTH,
    DEFAULT_MAX_FRAME_SIZE,
    type FrameHeader,
    parseFrame,
    parseFrameHeader,
    serializeFrame,
} from "./frame/frame.js";

export {
    HpackDecoder,
    HpackEncoder,
    decodeHeaders,
    encodeHeaders,
} from "./hpack/hpack.js";
export type { HeaderField, HeaderBlock } from "./hpack/hpack.js";
export type { HpackEncoderOptions } from "./hpack/encoder.js";
export type { EncodeHeadersOptions } from "./hpack/helpers.js";

export { createStreamManager } from "./stream/stream.js";
export type { Http2Stream, StreamManager, StreamManagerDeps } from "./stream/stream.js";

// Canonical time contract — re-exported from @browsercore/contracts so the
// barrel surface (Clock for Http2Options.clock implementers, TimerHandle for
// their setTimeout returns) survives the deletion of the package-local Clock.
export type { Clock, TimerHandle } from "@browsercore/contracts";

export {
    FrameType,
    Http2Settings,
    systemClock,
    type BaseFrame,
    type ContinuationFrame,
    type DataFrame,
    type DecodedHeaderPair,
    type DecodedHeaders,
    type FlowControlWindow,
    type Frame,
    type GoawayFrame,
    type HeadersFrame,
    type Http2Connection,
    type Http2ConnectionId,
    type Http2Options,
    type Http2Request,
    type Http2Response,
    type Http2SettingsKey,
    type Http2SettingsMap,
    type Http2StreamId,
    type OnResponseHeaders,
    type PingFrame,
    type PrefacePingOptions,
    type PriorityFields,
    type PriorityFrame,
    type PriorityFrameSpec,
    type PushPromiseFrame,
    type RstStreamFrame,
    type SettingsFrame,
    type StreamCloseReason,
    type StreamState,
    type WindowUpdateFrame,
} from "./types.js";

export { DecodedHeadersImpl } from "./types.js";

export { assertNever, createId, generateHttp2GreaseValue } from "./utils.js";
