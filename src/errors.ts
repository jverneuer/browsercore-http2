/**
 * Typed errors for @browsercore/http2.
 *
 * Errors are part of the API — every failure mode is an explicit type so callers
 * can match on `kind` instead of parsing messages.
 */

import type { Http2StreamId } from "./types.js";

/** Discriminator union for all HTTP/2 error kinds. */
export type Http2ErrorKind =
    | "Http2Error"
    | "GoawayReceivedError"
    | "RstStreamError"
    | "FlowControlError"
    | "FrameParseError"
    | "SettingsAckTimeoutError"
    | "PingTimeout"
    | "InvalidOptionError"
    | "ConnectionClosedError"
    | "StreamClosedError"
    | "MalformedHeadersError"
    | "ResponseHeadersHookError"
    | "FrameSizeError";

/** Base class for all HTTP/2 errors. */
export class Http2Error extends Error {
    public readonly kind: Http2ErrorKind = "Http2Error";
    public override readonly cause: Error | undefined;

    constructor(message: string, options?: { cause?: Error }) {
        super(message, options);
        this.name = new.target.name;
        this.cause = options?.cause;
    }
}

/** The peer sent a GOAWAY — the connection is going down. */
export class GoawayReceivedError extends Http2Error {
    public override readonly kind = "GoawayReceivedError" as const;
    public readonly lastStreamId: Http2StreamId;
    public readonly errorCode: number;
    public readonly debugData: Uint8Array;
    public override readonly cause: Error | undefined;

    constructor(
        lastStreamId: Http2StreamId,
        errorCode: number,
        debugData: Uint8Array,
        options?: { cause?: Error },
    ) {
        super(`GOAWAY received: lastStreamId=${lastStreamId}, errorCode=${errorCode}`);
        this.name = "GoawayReceivedError";
        this.lastStreamId = lastStreamId;
        this.errorCode = errorCode;
        this.debugData = debugData;
        this.cause = options?.cause;
    }
}

/** The peer reset a specific stream with RST_STREAM. */
export class RstStreamError extends Http2Error {
    public override readonly kind = "RstStreamError" as const;
    public readonly streamId: Http2StreamId;
    public readonly errorCode: number;
    public override readonly cause: Error | undefined;

    constructor(streamId: Http2StreamId, errorCode: number, options?: { cause?: Error }) {
        super(`RST_STREAM on stream ${streamId}: errorCode=${errorCode}`);
        this.name = "RstStreamError";
        this.streamId = streamId;
        this.errorCode = errorCode;
        this.cause = options?.cause;
    }
}

/** A flow-control window was violated (send exceeded the peer's window). */
export class FlowControlError extends Http2Error {
    public override readonly kind = "FlowControlError" as const;
    public readonly streamId: number | undefined;
    public readonly windowSize: number;
    public readonly attempted: number;
    public override readonly cause: Error | undefined;

    constructor(
        windowSize: number,
        attempted: number,
        streamId?: number,
        options?: { cause?: Error },
    ) {
        super(
            `Flow control violation: attempted ${attempted} bytes against window ${windowSize} (stream ${streamId ?? "connection"})`,
        );
        this.name = "FlowControlError";
        this.streamId = streamId;
        this.windowSize = windowSize;
        this.attempted = attempted;
        this.cause = options?.cause;
    }
}

/** A frame could not be parsed from the wire. */
export class FrameParseError extends Http2Error {
    public override readonly kind = "FrameParseError" as const;
    public readonly offset: number;
    public override readonly cause: Error | undefined;

    constructor(offset: number, options?: { cause?: Error }) {
        super(`Frame parse error at offset ${offset}`);
        this.name = "FrameParseError";
        this.offset = offset;
        this.cause = options?.cause;
    }
}

/**
 * A frame payload violated an RFC 9113 length rule: a SETTINGS payload that
 * is not a multiple of 6 octets, a SETTINGS ACK carrying a payload, or a
 * frame whose mandatory fixed-width fields do not fit (e.g. a PUSH_PROMISE
 * promised-stream-id cut off by padding). All are connection errors of type
 * FRAME_SIZE_ERROR, so the fatal path tears the connection down with this
 * typed error.
 */
export class FrameSizeError extends Http2Error {
    public override readonly kind = "FrameSizeError" as const;
    /**
     * The measured length that broke the rule, in octets — the whole payload
     * for SETTINGS, the post-padding body for a stripped PUSH_PROMISE.
     */
    public readonly payloadLength: number;
    /** The offending frame's flags byte (distinguishes e.g. SETTINGS ACK). */
    public readonly flags: number;
    /** Which length rule was violated (diagnostics; match on `kind`). */
    public readonly rule: string;
    /** The RFC 9113 §7 code this maps to on the wire. */
    public readonly errorCode = 0x6 as const;

    constructor(payloadLength: number, flags: number, rule: string) {
        super(`frame payload of ${payloadLength} octets violates ${rule} (RFC 9113 FRAME_SIZE_ERROR)`);
        this.name = "FrameSizeError";
        this.payloadLength = payloadLength;
        this.flags = flags;
        this.rule = rule;
    }
}

/** The peer acknowledged our SETTINGS frame never arrived within the timeout. */
export class SettingsAckTimeoutError extends Http2Error {
    public override readonly kind = "SettingsAckTimeoutError" as const;
    public readonly timeoutMs: number;
    public override readonly cause: Error | undefined;

    constructor(timeoutMs: number, options?: { cause?: Error }) {
        super(`SETTINGS ACK not received within ${timeoutMs}ms`);
        this.name = "SettingsAckTimeoutError";
        this.timeoutMs = timeoutMs;
        this.cause = options?.cause;
    }
}

/**
 * A Chrome-style preface PING (the opt-in `prefacePing` option) was written
 * and nothing — neither its ACK nor any other frame — was read for `hungMs`
 * afterwards, so the connection is presumed dead (Chromium's
 * ERR_HTTP2_PING_FAILED drain path, net/spdy/spdy_session.cc CheckPingStatus).
 * Raised through the connection's fatal teardown: every in-flight stream
 * rejects with this error.
 */
export class Http2PingTimeoutError extends Http2Error {
    public override readonly kind = "PingTimeout" as const;
    /** The configured idle threshold that triggered the PING. */
    public readonly idleMs: number;
    /** The configured hung threshold that declared the connection dead. */
    public readonly hungMs: number;
    public override readonly cause: Error | undefined;

    constructor(idleMs: number, hungMs: number, options?: { cause?: Error }) {
        super(`preface PING not acknowledged: nothing read for ${hungMs}ms after it (idleMs=${idleMs})`, options);
        this.name = "Http2PingTimeoutError";
        this.idleMs = idleMs;
        this.hungMs = hungMs;
        this.cause = options?.cause;
    }
}

/**
 * An option value passed to `connectHttp2` is invalid (e.g. a negative or
 * non-finite `prefacePing.idleMs`). Raised at connect — before a single byte
 * reaches the transport — so a misconfigured connection never touches the wire.
 */
export class InvalidOptionError extends Http2Error {
    public override readonly kind = "InvalidOptionError" as const;
    /** The dotted option path (e.g. `prefacePing.idleMs`). */
    public readonly option: string;
    /** The rejected value exactly as passed. */
    public readonly value: unknown;

    constructor(option: string, value: unknown, requirement: string) {
        super(`option "${option}" must be ${requirement}; got ${String(value)}`);
        this.name = "InvalidOptionError";
        this.option = option;
        this.value = value;
    }
}

/**
 * The connection is closed (or closing) and cannot accept new work.
 * Raised by `request()` / `ping()` when the connection has been shut down.
 */
export class ConnectionClosedError extends Http2Error {
    public override readonly kind = "ConnectionClosedError" as const;
    public override readonly cause: Error | undefined;

    constructor(options?: { cause?: Error }) {
        super("connection is closed");
        this.name = "ConnectionClosedError";
        this.cause = options?.cause;
    }
}

/**
 * A stream is closed (or closing) and cannot accept further frames.
 * Raised when the local side attempts to write to or expects a response from
 * a stream that has already been torn down.
 */
export class StreamClosedError extends Http2Error {
    public override readonly kind = "StreamClosedError" as const;
    public readonly streamId: Http2StreamId;
    public override readonly cause: Error | undefined;

    constructor(streamId: Http2StreamId, options?: { cause?: Error }) {
        super(`stream ${streamId} is closed`);
        this.name = "StreamClosedError";
        this.streamId = streamId;
        this.cause = options?.cause;
    }
}

/**
 * A decoded header block is malformed: a pseudo-header field appeared more
 * than once. Pseudo-headers MUST be unique in a header block (RFC 9113 §8.3)
 * — duplicates make the request or response malformed, which is a STREAM
 * error, so the affected stream is torn down while the connection stays up.
 */
export class MalformedHeadersError extends Http2Error {
    public override readonly kind = "MalformedHeadersError" as const;
    public readonly streamId: Http2StreamId;
    /** The duplicated pseudo-header name (e.g. `":path"`). */
    public readonly field: string;

    constructor(streamId: Http2StreamId, field: string) {
        super(
            `malformed header block on stream ${streamId}: duplicate pseudo-header "${field}" (RFC 9113 §8.3)`,
        );
        this.name = "MalformedHeadersError";
        this.streamId = streamId;
        this.field = field;
    }
}

/**
 * A request's `onResponseHeaders` observer threw when the stream decoded its
 * response HEADERS. This is a REQUEST-local failure by construction: the
 * stream manager catches the throw at the notify site (never in the frame
 * dispatch path — a dispatch error is fatal for the whole connection per
 * RFC 7540 §5.4.1), rejects only this request with it, and leaves the stream
 * open so it keeps consuming the rest of its response. The original thrown
 * value is preserved as `cause` — a non-`Error` throw (a hook may throw any
 * value) is normalised to `new Error(String(value))` first, because `cause`
 * is typed `Error | undefined`; the connection itself is unaffected.
 */
export class ResponseHeadersHookError extends Http2Error {
    public override readonly kind = "ResponseHeadersHookError" as const;
    public readonly streamId: Http2StreamId;
    public override readonly cause: Error | undefined;

    constructor(streamId: Http2StreamId, options?: { cause?: Error }) {
        super(`onResponseHeaders hook threw on stream ${streamId}`, options);
        this.name = "ResponseHeadersHookError";
        this.streamId = streamId;
        this.cause = options?.cause;
    }
}
