// Phone-side (initiator) of the relay E2E channel.
//
// Opens ONE relay-bridged WebSocket ("__alma_e2e__") to the desktop and
// multiplexes every backend HTTP request and WebSocket over it, encrypted.
// The renderer keeps calling ordinary fetch()/new WebSocket(); the iOS
// interceptor routes those here so the relay only sees ciphertext.
//
// Isomorphic: pass a WebSocket implementation (Node `ws`) or rely on the
// global one (browser). Returns real Response objects and a WebSocket-like
// shim so the existing renderer code is unchanged.

import { deriveRoutingToken } from './crypto';
import { E2ESession } from './session';

export type E2EClientState = 'connecting' | 'ready' | 'closed' | 'error';

type WebSocketCtor = new (url: string) => WebSocketLike;

interface WebSocketLike {
    binaryType: string;
    readyState: number;
    onopen: ((ev: unknown) => void) | null;
    onmessage: ((ev: { data: unknown }) => void) | null;
    onclose: ((ev: unknown) => void) | null;
    onerror: ((ev: unknown) => void) | null;
    send(data: string | ArrayBufferView | ArrayBuffer): void;
    close(code?: number, reason?: string): void;
}

const enc = new TextEncoder();

async function toBytes(body: unknown): Promise<Uint8Array | null> {
    if (body == null) return null;
    if (typeof body === 'string') return enc.encode(body);
    if (body instanceof Uint8Array) return body;
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    // Blob / URLSearchParams / FormData / streams — let Response normalize it.
    const buf = await new Response(body as BodyInit).arrayBuffer();
    return new Uint8Array(buf);
}

function normalizeHeaders(init?: HeadersInit): Record<string, string> {
    const out: Record<string, string> = {};
    if (!init) return out;
    if (init instanceof Headers) {
        init.forEach((v, k) => (out[k] = v));
    } else if (Array.isArray(init)) {
        for (const [k, v] of init) out[k.toLowerCase()] = v;
    } else {
        for (const [k, v] of Object.entries(init)) out[k.toLowerCase()] = String(v);
    }
    return out;
}

interface HttpCall {
    resolveHead: (v: { status: number; headers: Record<string, string> }) => void;
    rejectHead: (e: Error) => void;
    enqueue: ((chunk: Uint8Array) => void) | null;
    close: (() => void) | null;
    fail: ((message: string | Error) => void) | null;
    headSent: boolean;
    cleanup?: () => void;
}

function withAbort<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
    if (!signal) return promise;
    const reason = () => signal.reason ?? new DOMException('Request aborted', 'AbortError');
    if (signal.aborted) return Promise.reject(reason());
    return new Promise((resolve, reject) => {
        const abort = () => {
            signal.removeEventListener('abort', abort);
            reject(reason());
        };
        signal.addEventListener('abort', abort, { once: true });
        promise.then(
            value => {
                signal.removeEventListener('abort', abort);
                resolve(value);
            },
            error => {
                signal.removeEventListener('abort', abort);
                reject(error);
            }
        );
    });
}

export class RelayE2EClient {
    private wsBase: string;
    private directUrl?: string;
    private connectTimeoutMs: number;
    private code: string;
    private WebSocketImpl: WebSocketCtor;
    private onStateChange?: (state: E2EClientState, error?: string) => void;

    private ws: WebSocketLike | null = null;
    private session: E2ESession | null = null;
    private state: E2EClientState = 'closed';
    private counter = 0;
    private readyWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
    private httpCalls = new Map<string, HttpCall>();
    private bridges = new Map<string, TunneledWebSocket>();
    private closedByUser = false;
    private connectTimer?: ReturnType<typeof setTimeout>;
    private connectionEpoch = 0;

    constructor(opts: {
        serverUrl: string;
        code: string;
        /**
         * Dial this tunnel socket as is instead of the relay's routed one: the
         * host's LAN-direct listener (ws://host:port/__alma_e2e__). Same
         * handshake, so a wrong host just fails it.
         */
        directUrl?: string;
        connectTimeoutMs?: number;
        WebSocketImpl?: WebSocketCtor;
        onStateChange?: (state: E2EClientState, error?: string) => void;
    }) {
        this.wsBase = opts.serverUrl.replace(/\/+$/, '').replace(/^http/, 'ws');
        this.directUrl = opts.directUrl;
        this.connectTimeoutMs = opts.connectTimeoutMs ?? 20_000;
        this.code = opts.code;
        this.WebSocketImpl = opts.WebSocketImpl ?? (globalThis.WebSocket as unknown as WebSocketCtor);
        this.onStateChange = opts.onStateChange;
    }

    getState(): E2EClientState {
        return this.state;
    }

    /** Requests still waiting on the host; a route switch now would fail them. */
    inFlight(): number {
        return this.httpCalls.size;
    }

    async connect(): Promise<void> {
        if (this.state === 'connecting' || this.state === 'ready') return this.ready();
        this.closedByUser = false;
        this.setState('connecting');
        const epoch = ++this.connectionEpoch;
        let routingToken: string;
        let ws: WebSocketLike;
        try {
            routingToken = await deriveRoutingToken(this.code);
            if (epoch !== this.connectionEpoch) throw new Error('Client disconnected during pairing');
            ws = new this.WebSocketImpl(this.directUrl ?? `${this.wsBase}/c/${routingToken}/__alma_e2e__`);
        } catch (error) {
            if (epoch === this.connectionEpoch) this.fail(error instanceof Error ? error.message : String(error));
            throw error;
        }
        ws.binaryType = 'arraybuffer';
        this.ws = ws;
        this.connectTimer = setTimeout(() => {
            this.fail('Encrypted relay connection timed out');
            ws.close();
        }, this.connectTimeoutMs);

        const session = new E2ESession({
            role: 'initiator',
            code: this.code,
            compressFrames: typeof process === 'undefined' || process.env.ALMA_NO_RELAY_WS_COMPRESS !== '1',
            send: data => {
                if (typeof data === 'string') ws.send(data);
                else ws.send(data);
            },
            onReady: () => {
                if (this.ws !== ws) return;
                this.setState('ready');
                for (const w of this.readyWaiters) w.resolve();
                this.readyWaiters = [];
            },
            onFrame: frame => this.onInnerFrame(frame),
            onError: message => this.fail(message),
        });
        this.session = session;

        ws.onopen = () => {
            if (this.ws !== ws) return;
            void session.start();
        };
        ws.onmessage = ev => {
            if (this.ws !== ws) return;
            const data = ev.data;
            if (typeof data === 'string') void session.onMessage(data);
            else if (data instanceof ArrayBuffer) void session.onMessage(new Uint8Array(data));
            else if (ArrayBuffer.isView(data)) void session.onMessage(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        };
        ws.onclose = () => {
            if (this.ws === ws) this.handleClose('Relay tunnel closed');
        };
        ws.onerror = () => {
            if (this.ws !== ws) return;
            if (this.state === 'connecting') this.fail('Failed to open relay tunnel');
        };

        return this.ready();
    }

    ready(): Promise<void> {
        if (this.state === 'ready') return Promise.resolve();
        if (this.state === 'error' || this.state === 'closed') return Promise.reject(new Error('E2E tunnel not connected'));
        return new Promise((resolve, reject) => this.readyWaiters.push({ resolve, reject }));
    }

    close(): void {
        this.connectionEpoch++;
        this.closedByUser = true;
        this.setState('closed');
        const ws = this.ws;
        this.ws = null;
        this.handleClose('Client disconnected');
        try {
            ws?.close();
        } catch {
            /* ignore */
        }
    }

    async fetch(path: string, init?: RequestInit): Promise<Response> {
        if (init?.signal?.aborted) throw init.signal.reason ?? new DOMException('Request aborted', 'AbortError');
        await withAbort(this.connect(), init?.signal);
        const id = `h${++this.counter}`;
        const method = (init?.method || 'GET').toUpperCase();
        const headers = normalizeHeaders(init?.headers);
        const body = method === 'GET' || method === 'HEAD' ? null : await toBytes(init?.body);
        if (init?.signal?.aborted) throw init.signal.reason ?? new DOMException('Request aborted', 'AbortError');

        const head = new Promise<{ status: number; headers: Record<string, string> }>((resolve, reject) => {
            const call: HttpCall = { resolveHead: resolve, rejectHead: reject, enqueue: null, close: null, fail: null, headSent: false };
            this.httpCalls.set(id, call);
        });

        const stream = new ReadableStream<Uint8Array>({
            start: controller => {
                const call = this.httpCalls.get(id)!;
                call.enqueue = chunk => {
                    try {
                        controller.enqueue(chunk);
                    } catch {
                        /* consumer gone */
                    }
                };
                call.close = () => {
                    try {
                        controller.close();
                    } catch {
                        /* already closed */
                    }
                };
                call.fail = message => {
                    try {
                        controller.error(message instanceof Error ? message : new Error(message));
                    } catch {
                        /* already errored */
                    }
                };
            },
            cancel: () => {
                const call = this.httpCalls.get(id);
                call?.cleanup?.();
                if (this.httpCalls.delete(id)) void this.session?.sendFrame({ t: 'hcancel', id }).catch(() => {});
            },
        });
        const signal = init?.signal;
        if (signal) {
            const abort = () => {
                const call = this.httpCalls.get(id);
                if (!call) return;
                this.httpCalls.delete(id);
                call.cleanup?.();
                const error = signal.reason ?? new DOMException('Request aborted', 'AbortError');
                call.rejectHead(error);
                call.fail?.(error);
                void this.session?.sendFrame({ t: 'hcancel', id }).catch(() => {});
            };
            this.httpCalls.get(id)!.cleanup = () => signal.removeEventListener('abort', abort);
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
        }
        // Observe the head immediately: cancellation may occur while encryption
        // is in flight, before sendFrame completes.
        const request = this.httpCalls.has(id) ? this.session!.sendFrame({ t: 'hreq', id, method, path, headers, b: body ?? undefined }) : Promise.resolve();
        const [res] = await Promise.all([head, request]).catch(error => {
            const call = this.httpCalls.get(id);
            this.httpCalls.delete(id);
            call?.cleanup?.();
            call?.fail?.(error);
            throw error;
        });
        return new Response(res.status === 204 || res.status === 304 ? null : stream, {
            status: res.status,
            headers: new Headers(res.headers),
        });
    }

    openWebSocket(path: string): WebSocketLike {
        const id = `w${++this.counter}`;
        const bridge = new TunneledWebSocket(id, frame => this.session?.sendFrame(frame));
        this.bridges.set(id, bridge);
        void this.connect()
            .then(() => {
                if (bridge.readyState >= 2) {
                    this.bridges.delete(id);
                    return;
                }
                return this.session!.sendFrame({ t: 'wopen', id, path });
            })
            .catch(e => bridge._fail(e instanceof Error ? e.message : String(e)));
        return bridge;
    }

    private onInnerFrame(frame: Record<string, unknown>): void {
        const id = String(frame.id ?? '');
        switch (frame.t) {
            case 'hres': {
                const call = this.httpCalls.get(id);
                if (!call) return;
                const status = Number(frame.status);
                // Never default a missing/zero/negative/1xx status to 200:
                // only a real final HTTP status (2xx-5xx) is accepted.
                if (!Number.isInteger(status) || status < 200 || status > 599) {
                    call.headSent = true;
                    call.rejectHead(new Error('Invalid HTTP status from host'));
                    break;
                }
                call.headSent = true;
                call.resolveHead({ status, headers: (frame.headers as Record<string, string>) || {} });
                break;
            }
            case 'hchunk': {
                if (frame.b instanceof Uint8Array) this.httpCalls.get(id)?.enqueue?.(frame.b);
                break;
            }
            case 'hend': {
                const call = this.httpCalls.get(id);
                if (!call) return;
                this.httpCalls.delete(id);
                call.cleanup?.();
                call.close?.();
                break;
            }
            case 'herr': {
                const call = this.httpCalls.get(id);
                if (!call) return;
                this.httpCalls.delete(id);
                call.cleanup?.();
                if (!call.headSent) call.rejectHead(new Error(String(frame.message || 'Upstream error')));
                else call.fail?.(String(frame.message || 'Upstream error'));
                break;
            }
            case 'wopened':
                this.bridges.get(id)?._open();
                break;
            case 'werr':
                this.bridges.get(id)?._fail(String(frame.message || 'Desktop could not open the socket'));
                this.bridges.delete(id);
                break;
            case 'wmsg': {
                const bridge = this.bridges.get(id);
                if (!bridge) return;
                if (typeof frame.s === 'string') bridge._deliver(frame.s);
                else if (frame.b instanceof Uint8Array) bridge._deliver(frame.b.buffer.slice(frame.b.byteOffset, frame.b.byteOffset + frame.b.byteLength));
                break;
            }
            case 'wclose':
                this.bridges.get(id)?._closed(Number(frame.code) || 1000, String(frame.reason || ''));
                this.bridges.delete(id);
                break;
        }
    }

    private handleClose(reason: string): void {
        for (const waiter of this.readyWaiters) waiter.reject(new Error(reason));
        this.readyWaiters = [];
        for (const call of this.httpCalls.values()) {
            call.cleanup?.();
            if (!call.headSent) call.rejectHead(new Error(reason));
            else call.fail?.(reason);
        }
        this.httpCalls.clear();
        for (const bridge of this.bridges.values()) bridge._closed(1006, reason);
        this.bridges.clear();
        if (!this.closedByUser && this.state !== 'error') this.setState('closed');
    }

    private fail(message: string): void {
        this.setState('error', message);
        for (const w of this.readyWaiters) w.reject(new Error(message));
        this.readyWaiters = [];
        this.handleClose(message);
    }

    private setState(state: E2EClientState, error?: string): void {
        if (state !== 'connecting' && this.connectTimer) {
            clearTimeout(this.connectTimer);
            this.connectTimer = undefined;
        }
        this.state = state;
        this.onStateChange?.(state, error);
    }
}

/** A WebSocket-compatible shim backed by the encrypted tunnel. */
class TunneledWebSocket implements WebSocketLike {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    binaryType = 'blob';
    readyState = 0;
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;

    private sendQueue: Array<Record<string, unknown>> = [];

    constructor(
        private readonly id: string,
        private readonly emit: (frame: Record<string, unknown>) => void
    ) {}

    send(data: string | ArrayBufferView | ArrayBuffer): void {
        if (this.readyState >= 2) throw new DOMException('WebSocket is closed', 'InvalidStateError');
        let frame: Record<string, unknown>;
        if (typeof data === 'string') {
            frame = { t: 'wmsg', id: this.id, s: data };
        } else {
            // Copied: the frame may be sealed after the caller reuses its buffer.
            const bytes = data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
            frame = { t: 'wmsg', id: this.id, b: bytes };
        }
        if (this.readyState === 1) this.emit(frame);
        else this.sendQueue.push(frame);
    }

    close(code?: number, reason?: string): void {
        if (this.readyState === 3) return;
        this.readyState = 2;
        this.emit({ t: 'wclose', id: this.id, code, reason });
        this._closed(code || 1000, reason || '');
    }

    _open(): void {
        if (this.readyState >= 2) return;
        this.readyState = 1;
        this.onopen?.({});
        for (const frame of this.sendQueue) this.emit(frame);
        this.sendQueue = [];
    }

    _deliver(data: unknown): void {
        this.onmessage?.({ data });
    }

    _fail(message: string): void {
        this.onerror?.({ message });
        this._closed(1011, message);
    }

    _closed(code: number, reason: string): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose?.({ code, reason });
    }
}
