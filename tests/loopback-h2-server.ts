/**
 * Loopback HTTP/2-over-TLS peer for framing tests.
 *
 * `FakeTransport` proves framing logic against a scripted byte queue, but it
 * cannot enforce a peer's SETTINGS_MAX_FRAME_SIZE: only a real HTTP/2
 * implementation rejects an oversized frame (nghttp2 answers GOAWAY with
 * FRAME_SIZE_ERROR, RFC 9113 §4.2). This helper starts `node:http2`'s secure
 * server on 127.0.0.1 and wraps the client-side TLS socket in the `Transport`
 * surface @browsercore/http2 consumes, so the package runs its normal
 * connect/request path over a real loopback wire.
 *
 * Test-only material: the embedded keypair is a throwaway self-signed
 * certificate for `localhost`/127.0.0.1, generated for these tests. It guards
 * nothing and must never be used outside this suite; the client disables
 * certificate validation (`rejectUnauthorized: false`) because the trust
 * anchor is irrelevant on loopback.
 */

import { EventEmitter } from "node:events";
import http2 from "node:http2";
import tls from "node:tls";
import type { AddressInfo } from "node:net";
import type { Transport, TransportId, TransportState, CloseReason } from "@browsercore/transport";

/** Throwaway self-signed loopback certificate (CN=localhost, SAN localhost/127.0.0.1). */
const LOOPBACK_CERT = `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUUNJsEa+7jQFFBPl3pFAEEL6OEeQwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIwMTE2MzQwMFoXDTM2MTEy
ODE2MzQwMFowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEA60kzD5OFFqbkX7YOqboV1FN3X1zkKI8I5DfFwfR3gMYr
936XkjP+wpB7zlmrvQm9OdxDQr9yyZHLM1ZkcraJXGY5F9Bf6zt1JK/NIWr6pWh2
aU7y+qkY7J7NHcry8Hk0iM1oiqtO5OzhsQJlovSxoPeJeTD6X0d8mjTahKxZuh7K
jvZfs84oY3brTvxSboyGQF28UiMg+370qytw+2AjDLGOGOa6Y/ZEH+EoZ6mfHjrL
mfMwdUxjBOgTMjZeW4Ti8Sk/hZ1Dm1A3a33oSAVAemzDJUCVxwBeJBRYAL8+Z0/p
bQvPWh87azD4Ls9Ypd4Hp+vSkTps4NwY2PeDEry0yQIDAQABo28wbTAdBgNVHQ4E
FgQUELnRbSRNt1BtxrC0z7+79sAhQ5kwHwYDVR0jBBgwFoAUELnRbSRNt1BtxrC0
z7+79sAhQ5kwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SH
BH8AAAEwDQYJKoZIhvcNAQELBQADggEBAN0y6mEyVGeh1KaxsAtKM5GYd5y++120
y9ykSxGbDRXOY5dX4qYD8D7b65cVyFXvbQ8DGDUSXKnkoKBTVFKtx8cdb9JU/K0h
Nf46azvM7SeHryPoXQex2IV1zi6T3wIaqv8YmN7TR5Y2DvLr4LkSV/xiM2SWws8y
K1I6Pp4WuJeUvBEGaHtUASloSJTCQAL+xioVkRlE62IHhKEiChpQ+eEFt6gAP7TL
zXdk9toeMsKqu/FJikffk6+d84i3xX+eJ7l6TsibqCi/pROcFXiqnyWkrkvsRToj
irOrrNWWJBcBgx/KA/751S2H2HOBhAXGrzvOA2t7x1EVqtZMUowbx+E=
-----END CERTIFICATE-----`;

/** Matching private key for {@link LOOPBACK_CERT}. */
const LOOPBACK_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDrSTMPk4UWpuRf
tg6puhXUU3dfXOQojwjkN8XB9HeAxiv3fpeSM/7CkHvOWau9Cb053ENCv3LJkcsz
VmRytolcZjkX0F/rO3Ukr80havqlaHZpTvL6qRjsns0dyvLweTSIzWiKq07k7OGx
AmWi9LGg94l5MPpfR3yaNNqErFm6HsqO9l+zzihjdutO/FJujIZAXbxSIyD7fvSr
K3D7YCMMsY4Y5rpj9kQf4ShnqZ8eOsuZ8zB1TGME6BMyNl5bhOLxKT+FnUObUDdr
fehIBUB6bMMlQJXHAF4kFFgAvz5nT+ltC89aHztrMPguz1il3gen69KROmzg3BjY
94MSvLTJAgMBAAECggEAQLOCbRgeExqV1pQT+CyJ8Dd7rie3PkgHI+sKYMm/SxQz
5v1S5QuTVSGySg5yoatZ891USbin8jI7dMSfHsR/hX8+2AOfPOq+zfXiLPxkLLRL
S65ANxnlFrycn0K+B87s2WnTA78UFPPnJGwKUwODDUbE8SS81RKteyJprO5QRlPG
V3zUAvzQ8esNCsXepm3MjLSzLplu52pWsscNBxAAjQltmAk8d15Q7+zv3MiahAnb
aI4Qojo2P6DPCW2e582dqrtEPoTU4IMG2+PocmzesrmZ88VtWHeOVkXnPGCcZ+4D
gaqQDJ+6ESCRdyrj+VmiDRZ5dXBVth7xx9DO0RC4GQKBgQD3voUfjjem5ZbGhexd
6VoMzZxeTv3t1iGLdHVHBfynI5qhY8R5g9WdvZkBfWglpH5/eBUChYSlgJthVPOO
DxFc81hL0BoWNQPLMELqzs+u+REocWdzPvnv0LhAl9xq0UQEmCSoS9xpWiwlZ+Yc
ce9+QTrW3oIUJDOiD+ULY2l52wKBgQDzIGYtioQRodeisyU+AxMCzVYQuCnPKPvS
bW6ozmyb6dtecHSpsuNdps7RLbGeHW1Tg1IaReDKeVGD1lHWcX15be+mJ051HXUW
BfOI7pug6LyOm+ES4QxitV6vB0W875aDTj1olIAIoSHgyWf0aHeJcp2va1RT/G22
z2YulqTHKwKBgQDDaS591mKFLUDBNC9dX8tcn+1/4dSe/bCV2/UJYWqItyentxbp
NhiPhFYke7NjRZ1Vk/UWeRRIqulkW2qEmdP7OiJiIjIBZC2q3lVZ+miMPf7PpKuR
lpH0G/DJWj9MreV1rj/z02p2Wt7JXmt98kySjIcJppZ5pphncxwZ4H740wKBgADi
Bzz3Gc+ulMfkeqgk/rat5DgfUxeLgI6dEx/N0Bso2EEZi3LqUWUPrASac+CtHq6E
9ZFe25ggpKkj6BwtQVVljs89qU1HlBtGXkILC8mjzrt92W1mH9Nj8ToVfq1W+Wb0
q8hrcaOWYjccxCHhFz4KioQOkbnUWtmlGyvkJCkNAoGAAXjowKsEI594Vji+dGHv
X/cTiAdr9BPPAqWsuvLCn6zf/T1wyEOT9zLsnJPxJVfuXQ1VMeWBSRRiWEboFQMi
YPUW01c2cuppuPE+ifDdBSVwjU8lmvBK5l4iB0oKpEk1N3fFsoc1L40DOG0VxaV/
wYMIlhrnmiczw5kMHNIUJo4=
-----END PRIVATE KEY-----`;

/** A request the loopback server observed (headers in wire order). */
export interface ObservedRequest {
    readonly method: string | undefined;
    readonly path: string | undefined;
    readonly headers: ReadonlyMap<string, string>;
}

export interface LoopbackH2ServerOptions {
    /**
     * Advertise this SETTINGS_MAX_FRAME_SIZE (RFC 9113 §6.5.2). Defaults to
     * node:http2's own default (16384), which is the limit under test.
     */
    readonly maxFrameSize?: number;
}

/**
 * A running loopback HTTP/2-over-TLS server. Records every request's headers
 * and answers each stream `200` with a short body.
 */
export class LoopbackH2Server {
    public readonly requests: ObservedRequest[] = [];
    private readonly server: http2.Http2SecureServer;
    private readonly sessions = new Set<http2.ServerHttp2Session>();

    private constructor(server: http2.Http2SecureServer) {
        this.server = server;
        server.on("session", (session: http2.ServerHttp2Session) => {
            this.sessions.add(session);
            session.once("close", () => {
                this.sessions.delete(session);
            });
        });
    }

    /** Port the server listens on (loopback). */
    public get port(): number {
        const address: AddressInfo | string | null = this.server.address();
        if (address === null || typeof address === "string") {
            throw new Error("loopback server is not listening");
        }
        return address.port;
    }

    /** Start the server on an ephemeral loopback port. */
    public static async start(options: LoopbackH2ServerOptions = {}): Promise<LoopbackH2Server> {
        const settings =
            options.maxFrameSize === undefined ? undefined : { maxFrameSize: options.maxFrameSize };
        const server = http2.createSecureServer({ key: LOOPBACK_KEY, cert: LOOPBACK_CERT, settings });
        const instance = new LoopbackH2Server(server);
        server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
            instance.requests.push({
                method: headerValue(headers[":method"]),
                path: headerValue(headers[":path"]),
                headers: new Map(
                    Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
                ),
            });
            stream.respond({ ":status": 200 });
            stream.end("ok");
        });
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => resolve());
        });
        return instance;
    }

    /** Stop listening and drop every live session so the port is released. */
    public async close(): Promise<void> {
        for (const session of this.sessions) {
            session.destroy();
        }
        await new Promise<void>((resolve) => {
            this.server.close(() => resolve());
        });
    }
}

/** Narrow a node:http2 header value (string | string[] | undefined) to a string. */
function headerValue(value: string | string[] | undefined): string | undefined {
    return typeof value === "string" ? value : undefined;
}

/**
 * Minimal `Transport` over a connected TLS socket — the seam browsersmith's
 * Node adapter fills in production. Buffers coalesced reads exactly like the
 * fake transport does, so the read loop sees the same byte-stream semantics.
 */
export class TlsClientTransport extends EventEmitter implements Transport {
    public readonly id: TransportId;
    private _state: TransportState = { state: "open" };
    private buffer: Uint8Array = new Uint8Array(0);
    private pendingRead: ((data: Uint8Array) => void) | undefined;
    private pendingReject: ((err: Error) => void) | undefined;

    public constructor(private readonly socket: tls.TLSSocket) {
        super();
        this.id = `tls_${socket.remotePort ?? 0}` as TransportId;
        socket.on("data", (chunk: Buffer) => {
            this.buffer = concat(this.buffer, new Uint8Array(chunk));
            this.resolvePendingRead();
        });
        socket.on("error", (err: Error) => {
            this.rejectPendingRead(err);
        });
        socket.on("close", () => {
            this._state = { state: "closed", reason: { kind: "remote_close" } };
            this.rejectPendingRead(new Error("transport closed"));
            this.emit("close", false);
        });
    }

    public get state(): TransportState {
        return this._state;
    }

    public read(): Promise<Uint8Array> {
        if (this.buffer.length > 0) {
            const data = this.buffer;
            this.buffer = new Uint8Array(0);
            return Promise.resolve(data);
        }
        if (this._state.state !== "open") {
            return Promise.reject(new Error(`transport ${this.id} is ${this._state.state}`));
        }
        return new Promise<Uint8Array>((resolve, reject) => {
            this.pendingRead = resolve;
            this.pendingReject = reject;
        });
    }

    public write(data: Uint8Array): Promise<void> {
        if (this._state.state !== "open") {
            return Promise.reject(new Error(`transport ${this.id} is ${this._state.state}`));
        }
        return new Promise<void>((resolve, reject) => {
            this.socket.write(data, (err?: Error | null) => {
                if (err !== undefined && err !== null) {
                    reject(err);
                    return;
                }
                resolve();
            });
        });
    }

    public close(reason?: CloseReason): Promise<void> {
        if (this._state.state === "closed") {
            return Promise.resolve();
        }
        this._state = { state: "closed", reason: reason ?? { kind: "client_close" } };
        this.socket.destroy();
        this.rejectPendingRead(new Error("transport closed"));
        return Promise.resolve();
    }

    private resolvePendingRead(): void {
        const resolve = this.pendingRead;
        if (resolve === undefined) {
            return;
        }
        this.pendingRead = undefined;
        this.pendingReject = undefined;
        const data = this.buffer;
        this.buffer = new Uint8Array(0);
        resolve(data);
    }

    private rejectPendingRead(err: Error): void {
        const reject = this.pendingReject;
        if (reject === undefined) {
            return;
        }
        this.pendingRead = undefined;
        this.pendingReject = undefined;
        reject(err);
    }
}

/** Dial the loopback server and resolve once the TLS + ALPN handshake finished. */
export async function connectLoopbackTls(port: number): Promise<TlsClientTransport> {
    const socket = tls.connect({
        host: "127.0.0.1",
        port,
        servername: "localhost",
        ALPNProtocols: ["h2"],
        rejectUnauthorized: false,
    });
    await new Promise<void>((resolve, reject) => {
        socket.once("secureConnect", () => resolve());
        socket.once("error", reject);
    });
    return new TlsClientTransport(socket);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}
