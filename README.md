# @browsercore/http2


[![npm version](https://img.shields.io/npm/v/@browsercore/http2)](https://www.npmjs.com/package/@browsercore/http2)
[![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-http2/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-http2/actions/workflows/ci.yml)

HTTP/2 framing over any duplex byte stream.

## Responsibility

Frame parsing/serialization, HPACK header compression, stream lifecycle
management, flow control (connection + stream level), SETTINGS exchange,
GOAWAY graceful shutdown, PING, and PUSH_PROMISE handling. The package knows
nothing about the underlying transport: it could be plain TCP, TLS, a pipe, or
a test double.

## What it does NOT know about

- TLS / ALPN
- TCP, DNS, or sockets
- HTTP/1.1
- Browser fingerprints

## Install

```sh
npm install @browsercore/http2
```

Requires Node.js 26 or newer.

## Public API

```ts
import { connectHttp2, Http2Settings, GoawayReceivedError } from "@browsercore/http2";

const conn = await connectHttp2({
    transport,
    crypto,
    events,
    initialSettings: { [Http2Settings.ENABLE_PUSH]: 0 },
});

const res = await conn.request({
    method: "GET",
    scheme: "https",
    authority: "example.com",
    path: "/index.html",
    headers: new Map([["accept", "text/html"]]),
    body: undefined,
});

console.log(res.statusCode, res.body);
await conn.ping();
await conn.close();
```

## Types

| Export | Kind | Purpose |
| --- | --- | --- |
| `Http2Connection` | interface | Public contract higher layers depend on |
| `connectHttp2()` | function | Wrap a transport with HTTP/2 |
| `Frame` | discriminated union | Every HTTP/2 frame variant |
| `FrameType` | const object | RFC 7540 frame type ids |
| `StreamState` | discriminated union | RFC 7540 §5.1 states |
| `FlowControlWindow` | interface | Per-stream/connection send window |
| `Http2Error` | class | Base typed error |
| `GoawayReceivedError` | class | Peer sent GOAWAY |
| `RstStreamError` | class | Peer reset a stream |
| `ResponseHeadersHookError` | class | A request's `onResponseHeaders` observer threw |
| `OnResponseHeaders` | type | Callback fired once when a request's response HEADERS decoded |
| `FlowControlError` | class | Send exceeded window |
| `FrameParseError` | class | Malformed frame |
| `FrameSizeError` | class | A frame payload violates an RFC 9113 length rule: SETTINGS not a multiple of 6 / ACK non-empty (§6.5), or a mandatory field that does not fit after padding is stripped, e.g. PUSH_PROMISE's promised-stream-id (§4.2); carries `payloadLength`/`flags`/`rule`, `kind: "FrameSizeError"` |
| `SettingsAckTimeoutError` | class | SETTINGS ACK timed out |
| `Http2PingTimeoutError` | class | Preface PING drew no read within `hungMs`; connection presumed dead (`kind: "PingTimeout"`, carries `idleMs`/`hungMs`) |
| `InvalidOptionError` | class | An option value is invalid (raised at connect, before any byte is written) |
| `ConnectionClosedError` | class | `request()`/`ping()` on a closing or closed connection |
| `StreamClosedError` | class | Frames for, or a response expected from, an already-torn-down stream (carries `streamId`) |
| `MalformedHeadersError` | class | Duplicate pseudo-header in a decoded header block (RFC 9113 §8.3; stream-local, so the connection survives) |
| `HpackEncoderOptions` | interface | HPACK encoder config (table size, Huffman toggle) |
| `PrefacePingOptions` | interface | `prefacePing` option config (`idleMs`, `hungMs`) |
| `EncodeHeadersOptions` | interface | `encodeHeaders()` options (indexing, Huffman, table size) |
| `PriorityFrameSpec` | interface | PRIORITY frame spec for preface sequencing |
| `generateHttp2GreaseValue()` | function | RFC 8701 GREASE value generator (0x?a?a pattern) |
| `Http2ConnectionImpl` | class | Concrete `Http2Connection` implementation |
| `Http2Options` | interface | Options for `connectHttp2()` (see below) |
| `Http2Request` / `Http2Response` | interfaces | Request / response shapes (`Http2Response`: `statusCode`, `headers`, `body`) |
| `Http2ConnectionId` / `Http2StreamId` | branded types | Opaque connection / stream identifiers |
| `Http2Settings` | const object | SETTINGS id table (`HEADER_TABLE_SIZE` 0x1 … `MAX_HEADER_LIST_SIZE` 0x6, RFC 7540 §6.5.2) |
| `Http2SettingsKey` / `Http2SettingsMap` | types | The settings-id union / a settings map keyed by it |
| `StreamCloseReason` | discriminated union | Why a stream ended |
| `FRAME_HEADER_LENGTH` / `DEFAULT_MAX_FRAME_SIZE` | consts | `9` (frame header bytes) / `16_384` (RFC 7540 default max frame size) |
| `FrameHeader` | interface | Parsed frame header (type, flags, streamId, length) |
| `parseFrame()` / `parseFrameHeader()` / `serializeFrame()` | functions | Frame wire codecs |
| `HpackDecoder` / `HpackEncoder` | classes | The connection-scoped HPACK codec pair (RFC 7541 §4) |
| `decodeHeaders()` / `encodeHeaders()` | functions | One-shot header-block decode / encode |
| `HeaderField` / `HeaderBlock` / `DecodedHeaderPair` | types | HPACK field, header block, and ordered decoded pair |
| `DecodedHeaders` / `DecodedHeadersImpl` | interface + class | Response header container: last-wins flat `ReadonlyMap` view plus `getHeaderValues(name)` (every value, wire order) |
| `createStreamManager()` | function | Stream lifecycle, flow control and HPACK decode hub |
| `Http2Stream` / `StreamManager` / `StreamManagerDeps` | interfaces | The stream-manager surface and its injected deps (`StreamManager` also exposes the live `maxConcurrentStreams`, `maxFrameSize`, and `lastClientStreamId`) |
| `DataFrame` / `HeadersFrame` / `PriorityFrame` / `RstStreamFrame` / `SettingsFrame` / `PushPromiseFrame` / `PingFrame` / `GoawayFrame` / `WindowUpdateFrame` / `ContinuationFrame` / `BaseFrame` | types | The typed frame variants behind `Frame` |
| `Clock` / `TimerHandle` | re-export | The canonical `@browsercore/contracts` time contracts |
| `systemClock` | const | Default `Clock`: the platform globals |
| `createId()` / `assertNever()` | functions | Connection-id helper / discriminated-union exhaustiveness check |

## Browser impersonation

`connectHttp2()` accepts impersonation options that control every ordering
vector in the HTTP/2 wire fingerprint:

```ts
import { connectHttp2 } from "@browsercore/http2";
import type { Http2StreamId } from "@browsercore/http2";

// Stream ids are branded: cast plain numbers at the boundary.
const ID = (n: number): Http2StreamId => n as Http2StreamId;

await connectHttp2({
    transport,
    crypto,
    events,
    // SETTINGS frame: explicit id order + optional GREASE. Only listed ids
    // are emitted; unlisted settings are dropped (browsers send a fixed set).
    settingsOrder: [0x1, 0x3, 0x4, 0x5, 0x6],
    settingsGrease: true,
    // Connection-level WINDOW_UPDATE (Chrome sends one early)
    connectionWindowUpdate: 1_572_864,
    // PRIORITY frames for dependency tree setup
    priorityFrames: [
        { streamId: ID(3), streamDependency: ID(0), exclusive: false, weight: 255 },
    ],
    // Pseudo-header order in request HEADERS frames (bare or colon-prefixed
    // names both work, profiles use bare names)
    pseudoHeaderOrder: [":method", ":authority", ":scheme", ":path"],
    // Priority block on request HEADERS frames (PRIORITY flag 0x20; Chrome
    // sends flags 0x25 with exclusive dep 0, weight 0xff = logical 256)
    initialPriority: { exclusive: true, streamDependency: ID(0), weight: 255 },
    // Regular header order in request HEADERS frames
    headerOrder: ["cookie", "accept", "user-agent"],
    // HPACK encoder configuration
    hpackMaxTableSize: 4096,
    hpackHuffman: true,
    hpackIndexing: false,
});
```

HPACK state is connection-scoped: one encoder/decoder pair lives for the
connection's whole lifetime (RFC 7541 §4), so header blocks stay decodable by
the peer across pooled connection reuse. `hpackMaxTableSize` is announced via
a dynamic table size update once per change and is clamped to the peer's
`SETTINGS_HEADER_TABLE_SIZE`.

### Request HEADERS priority + padding

The request HEADERS frame carries the priority block Chrome 140 sends on
every request when `initialPriority` is set, and optional padding via
`headersPadding`; with neither option the frame is unchanged. With
`initialPriority` set, every request HEADERS frame sets the PRIORITY flag
(0x20) and carries the 5-byte priority block before the header block fragment:
`{ exclusive: true, streamDependency: 0, weight: 0xff }` for chrome-140
(logical weight 256; `weight` is the on-the-wire byte; the encoding is
RFC 9113 §6.2 together with RFC 7540 §6.2: add one to the field value to
obtain the logical weight between 1 and 256).
Chrome attaches the block to every stream-creating HEADERS (Chromium 140
net/spdy/spdy_session.cc, `CreateHeaders`: `has_priority = true` on every
request); so does this package, on every `request()`, never once per
connection. Out-of-range values (`weight` outside 0..255,
`streamDependency` outside the 31-bit range) reject `connectHttp2()` with
`InvalidOptionError` before a byte is written.

With the `headersPadding` option (integer 0..255), every request HEADERS
frame also sets the PADDED flag (0x8) and carries the Pad Length byte
followed by that many zero octets after the header block fragment (RFC 9113
§6.2; padding octets MUST be zero on send); the frame grows by
`1 + headersPadding` octets. `0`/absent → no PADDED flag, no Pad Length byte.
chrome-140 leaves it unset: the Chrome capture
(browsercore-testing `captures/chrome-131/oracle_capture.reference.json`,
whose HTTP/2 prelude is byte-identical through 140 per
`captures/chrome-140/http2/settings.bin`) shows request HEADERS with flags
0x25 and no PADDED flag, and Chromium 140's HEADERS write path sets no
padding. The knob exists for profiles whose own captures declare padding.

A frame with either flag is serialized in RFC 9113 §6.2 order:
`[Pad Length][priority block][field block fragment][padding]`. Inbound PADDED
HEADERS and PUSH_PROMISE frames are decoded with the padding stripped; a Pad
Length that consumes the whole payload is rejected as `FrameParseError`
(RFC 9113 §6.2/§6.6 PROTOCOL_ERROR), so a decoded `payload` is always the bare
header block fragment.

Where it stops: this package sends no PRIORITY_UPDATE frames and no
SETTINGS_DEPRECATE_HTTP2_PRIORITIES (id 9), so nothing negotiates the HEADERS
priority block away. RFC 9218-style extended priority is not implemented.
A header block larger than the peer's current `SETTINGS_MAX_FRAME_SIZE` is
split across CONTINUATION frames (RFC 9113 §4.2/§4.3): the priority block,
padding, and `END_STREAM` stay on the HEADERS frame, each CONTINUATION carries
the next fragment of the already-encoded HPACK block, and only the last sets
`END_HEADERS`. The split follows the peer's live setting, so a later SETTINGS
frame raising or lowering `MAX_FRAME_SIZE` changes where the next request
splits.

## Preface PING (opt-in Chrome-style connection check)

Chrome never lets a request go out on a connection it has heard nothing from
for a while: before writing HEADERS (or a DATA frame with a non-empty
payload), a session that has read no frame for 10 s first writes a PING and
continues immediately without waiting for the ACK (Chromium
net/spdy/spdy_session.cc, `MaybeSendPrefacePing`; 10 s idle =
`kDefaultConnectionAtRiskOfLossSeconds`, 10 s hung =
`kHungIntervalSeconds`). If nothing (neither the ACK nor any other frame)
is read for 10 s after that PING, Chrome drains the session
(`ERR_HTTP2_PING_FAILED`). This package mirrors that behaviour behind the
opt-in `prefacePing` option; without the option no such PING is written.

Scope, against the same Chromium source: the two request-path trigger
points of `MaybeSendPrefacePing` (HEADERS and non-empty DATA) are
implemented. Chromium's third call site (the broken-connection heartbeat
`CheckConnectionStatus` (spdy_session.cc ≈ line 3359), rescheduled every
`heartbeat_interval_` but run only on network-activity wakeups via
`MaybeCheckConnectionStatus` (≈ line 2379) for sessions with
`enable_ping_based_connection_checking_`) is not implemented here. And
where Chromium's `OnPing` treats ANY PING ACK arriving while a ping is in
flight as the answer to it, this implementation matches the ACK's opaque
data against the in-flight ping's id, so a stray ACK (the echo of
`ping()`'s random data, or a server-ping echo) can never clear the hung
check.

Enable the mirrored behaviour with the opt-in `prefacePing` option:

```ts
const conn = await connectHttp2({
    transport,
    crypto,
    events,
    // Absent/undefined → OFF. `{}` → ON
    // with both defaults (10_000 ms).
    prefacePing: {
        idleMs: 10_000, // PING before HEADERS/DATA when nothing read this long
        hungMs: 10_000, // connection presumed dead after this much silence
    },
});
```

When enabled and the idle threshold is exceeded, the PING is written at the
single point where stream frames leave the connection, so it sits immediately
before the HEADERS/DATA frame it precedes. Its opaque data is a
per-connection counter starting at `1` and incremented for each such PING
(`1n`, `2n`, `3n`, …); at most one is in flight: a pending request writes
its HEADERS anyway instead of sending a second PING. Any inbound frame
(SETTINGS, PING ACK, DATA, WINDOW_UPDATE, …) counts as read activity; writes
never count. While the PING is unacknowledged, the hung check re-evaluates
exactly like Chromium's `SpdySession::CheckPingStatus`
(net/spdy/spdy_session.cc): it tears the connection down, every in-flight
request rejecting with `Http2PingTimeoutError` (carrying the configured
`idleMs`/`hungMs`), precisely when the read silence has passed `hungMs` or
nothing has been read since the previous evaluation, and re-arms in between,
so inbound frames postpone the drain but never cancel it; only a PING ACK
echoing the in-flight opaque data cancels the check. The public `ping()`
API (random opaque data, awaits the matching ACK) and the automatic
answering of server-initiated PINGs are unaffected and never touch the
counter.

Both values must be non-negative finite numbers of milliseconds; anything
else makes `connectHttp2()` reject with `InvalidOptionError` before a single
byte reaches the transport.

## Response-headers observer (`onResponseHeaders`)

`conn.request()` settles only after the whole response is materialised, so a
rejection cannot say whether response headers had already arrived. Chrome's
transparent resend logic needs exactly that distinction (Chromium 140
net/http/http_network_transaction.cc: `ShouldResendRequest()` =
`stream_->IsConnectionReused() && !HasReceivedResponse()`). A request may
carry an optional observer that fires the moment response HEADERS arrive:

```ts
const res = await conn.request({
    method: "GET",
    scheme: "https",
    authority: "example.com",
    path: "/index.html",
    headers: new Map(),
    body: undefined,
    onResponseHeaders: () => {
        // response HEADERS decoded, so from here on do not resend
    },
});
```

Contract:

- Fired exactly once per request, synchronously, as soon as the stream has
  decoded its response HEADERS. An informational 1xx HEADERS already counts
  (Chromium's `HasReceivedResponse()` counts informational responses as
  received), so the hook fires on the 1xx and never again for the final
  HEADERS.
- Never fired when the stream ends or fails before any response HEADERS
  (RST_STREAM, connection death, malformed response block), never for the
  client's own request HEADERS, and never for server-pushed streams.
- Absent/undefined → the observer is inert: no extra frames on the wire, no
  extra state transitions.
- A throwing observer cannot break the connection: the throw is caught at the
  notify site, never in the frame-dispatch path where an error is fatal for
  the whole connection (RFC 7540 §5.4.1). That one request rejects with
  `ResponseHeadersHookError` (kind `"ResponseHeadersHookError"`, `cause` = the
  thrown value, a non-`Error` throw is normalised to `new Error(String(value))`
  since `cause` is typed `Error | undefined`, plus the `streamId`), and the
  stream stays open and keeps consuming the rest of its response so flow
  control stays in sync. The next request on the same connection succeeds.

### How `request()` rejects when the connection dies before response headers

The fatal path keeps typed errors of this package (every `Http2Error` subclass
plus `HpackError`) as-is, and keeps transport failures un-wrapped. The one
normalisation: a wire-decode/dispatch error that is NOT already typed (for
example the raw `RangeError` a truncated frame payload raises inside the
frame decoder, which reads fixed-width fields without per-type length
validation) is re-raised as `FrameParseError` with the original error as
`cause`, so an untyped error never escapes the package's fatal path.

The fatal teardown itself first writes a best-effort `GOAWAY` (RFC 9113 §6.8)
carrying the highest client stream id this connection opened and the error
code mapped from the failure: `FRAME_SIZE_ERROR` when a frame is too small for
its mandatory fields or a SETTINGS payload length is invalid (RFC 9113 §4.2),
`PROTOCOL_ERROR` for any other explicit framing violation (for example a
HEADERS Pad Length that consumes the whole payload), `COMPRESSION_ERROR` for
an HPACK failure, `INTERNAL_ERROR` otherwise. The send is best-effort — if the
transport is already gone, the write is swallowed and the real error still
reaches the caller.

| Trigger | Rejection | How to match |
| --- | --- | --- |
| Peer `RST_STREAM` on the stream (stream-local; the connection survives) | `RstStreamError`, `kind: "RstStreamError"`, carries `streamId` and the frame's `errorCode` | `instanceof` / `kind` |
| Peer `GOAWAY` covering the stream, and any `request()` started after a GOAWAY | `GoawayReceivedError`, `kind: "GoawayReceivedError"`, carries the frame's `lastStreamId`, `errorCode`, `debugData` | `instanceof` / `kind` |
| Opt-in `prefacePing` hung check drains the connection | `Http2PingTimeoutError`, `kind: "PingTimeout"`, carries `idleMs`/`hungMs` | `instanceof` / `kind` |
| Transport failure (socket error, reset, close) through the fatal path | **The underlying transport error, un-wrapped**: a plain `Error`, NOT an `Http2Error`, carrying NO `kind`. Match by `instanceof Error` plus message/identity | not an `Http2Error` |
| Malformed inbound frame: payload fails frame decoding (e.g. truncated `RST_STREAM`/`PING`/`WINDOW_UPDATE` payload) or an untyped dispatch failure (fatal path) | `FrameParseError`, `kind: "FrameParseError"`; when the decoder raised a raw error (e.g. `RangeError` from a truncated payload) the original error is preserved as `cause` | `instanceof` / `kind` |
| A frame payload violates its length rule: inbound SETTINGS not a multiple of 6 or ACK non-empty (§6.5), or a PUSH_PROMISE whose promised-stream-id is cut off by padding (§4.2) | `FrameSizeError`, `kind: "FrameSizeError"`, carries `payloadLength`/`flags`/`rule`; connection error, torn down with GOAWAY(FRAME_SIZE_ERROR) | `instanceof` / `kind` |
| Undecodable HPACK block (fatal dispatch error) | `HpackError`, `kind: "HpackError"`; defined in this package (`hpack/error.ts`, re-exported by the `hpack` barrel but not by the package barrel) and NOT an `Http2Error` subclass, passed through as-is | match by `kind` |
| `request()` on a closing/closed connection | `ConnectionClosedError`, or `GoawayReceivedError` when a GOAWAY had been received | `instanceof` / `kind` |

## Dependency graph

```
@browsercore/http2
  ├─ @browsercore/transport
  ├─ @browsercore/contracts
  ├─ zod (wire-schema validation, src/schemas.ts)
  └─ @browsercore/crypto (declared in package.json, not imported by any module)
```

`@browsercore/contracts` supplies the `EventProvider` interface the package
implements (injected, never imported from a concrete `node:events` backend)
and the canonical `Clock` injected via `Http2Options.clock` (see below).
No other `@browsercore/*` packages are imported; the package imports no
`node:*` builtins.

## Canonical Clock

`Http2Options.clock` is typed as the canonical `Clock` from
`@browsercore/contracts`, the single time interface every protocol package
injects. The canonical surface:

- `now()`, wall-clock epoch ms (timestamps, ids)
- `monotonic()`, monotonic ms (elapsed/deadline math; never compare against `now()`)
- `sleep(ms)`, promise-based delay
- `setTimeout(ms, fn)` / `clearTimeout(handle)`, ms-first one-shot timers with
  an opaque `TimerHandle` (callers never treat the handle as a `NodeJS.Timeout`
  or number)

http2 uses `now()` (connection ids) and `setTimeout`/`clearTimeout` (the
SETTINGS-ACK quiet timeout). The default `systemClock` delegates to the
platform globals (`Date.now()`, `performance.now()`, global timers) and
implements the full shape. `Clock` / `TimerHandle` are re-exported from this
package's barrel for implementers.

## Position in BrowserCore

```
Application
      │
   @browsercore/http2
      │
   @browsercore/tls
      │
@browsercore/transport
      │
     TCP
```

Every higher networking layer communicates with the network exclusively through the layers below it.

## Contributing

Contributions are welcome: bug reports, reproductions, docs and code alike. Start with [CONTRIBUTING.md](CONTRIBUTING.md); the full guide lives in the [browsersmith repo](https://github.com/jverneuer/browsersmith/blob/main/CONTRIBUTING.md). First timer? Check the [`good first issue`](https://github.com/jverneuer/browsercore-http2/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) label. Security issues: [SECURITY.md](SECURITY.md), never a public issue.

## License

MIT
