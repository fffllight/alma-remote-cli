import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
interface Options {
    onReady: () => void;
    onFrame: (frame: Record<string, unknown>) => void;
}
const peer = vi.hoisted(() => ({ frames: [] as Record<string, unknown>[], sessions: [] as Options[] }));
vi.mock('./crypto', () => ({
    deriveRoutingToken: async () => 'routing-token',
}));
vi.mock('./session', () => ({
    E2ESession: class {
        constructor(private opts: Options) {
            peer.sessions.push(opts);
        }
        async start() {
            this.opts.onReady();
        }
        async sendFrame(frame: Record<string, unknown>) {
            peer.frames.push(frame);
        }
    },
}));
import { RelayE2EClient } from './client';
class Socket {
    static instances: Socket[] = [];
    binaryType = '';
    readyState = 0;
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(_url: string) {
        Socket.instances.push(this);
    }
    send() {}
    close() {
        this.readyState = 3;
        this.onclose?.({});
    }
}
describe('encrypted relay cancellation and connection lifecycle', () => {
    let client: RelayE2EClient;
    const flush = async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
    };
    const open = async () => {
        await flush();
        Socket.instances[Socket.instances.length - 1].onopen?.({});
        await flush();
    };
    beforeEach(() => {
        vi.useFakeTimers();
        peer.frames = [];
        peer.sessions = [];
        Socket.instances = [];
        client = new RelayE2EClient({ serverUrl: 'https://relay.test', code: 'key', WebSocketImpl: Socket });
    });
    afterEach(() => {
        client.close();
        vi.useRealTimers();
    });
    it('times out a never-opening connection instead of leaving every panel loading forever', async () => {
        const pending = client.connect();
        const rejected = expect(pending).rejects.toThrow('timed out');
        await flush();
        await vi.advanceTimersByTimeAsync(20_000);
        await rejected;
        expect(client.getState()).toBe('error');
    });
    it('rejects readiness waiters immediately on close', async () => {
        const pending = client.connect();
        const rejected = expect(pending).rejects.toThrow('disconnected');
        await flush();
        client.close();
        await rejected;
    });
    it('does not create a socket after closing during routing-key derivation', async () => {
        const pending = client.connect();
        const rejected = expect(pending).rejects.toThrow('disconnected');
        client.close();
        await rejected;
        expect(Socket.instances).toHaveLength(0);
        expect(client.getState()).toBe('closed');
    });
    it('honors an AbortSignal while waiting to connect', async () => {
        const controller = new AbortController();
        const pending = client.fetch('/api/slow', { signal: controller.signal });
        const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        controller.abort();
        await rejected;
        expect(peer.frames).toHaveLength(0);
        await open(); // underlying shared connection can still serve other callers
    });
    it('aborts an HTTP call before response headers and cancels it at the host', async () => {
        const controller = new AbortController();
        const pending = client.fetch('/api/slow', { signal: controller.signal });
        await open();
        const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        controller.abort();
        await rejected;
        expect(peer.frames.map(frame => frame.t)).toEqual(['hreq', 'hcancel']);
        expect(client['httpCalls'].size).toBe(0);
    });
    it('aborts a streaming body after response headers', async () => {
        const controller = new AbortController();
        const pending = client.fetch('/api/stream', { signal: controller.signal });
        await open();
        const id = peer.frames[0].id;
        peer.sessions[0].onFrame({ t: 'hres', id, status: 200 });
        const response = await pending;
        const body = response.text();
        const rejected = expect(body).rejects.toMatchObject({ name: 'AbortError' });
        controller.abort();
        await rejected;
        expect(client['httpCalls'].size).toBe(0);
    });
    it('does not open a host WebSocket that was closed before pairing completed', async () => {
        const socket = client.openWebSocket('/ws/threads');
        socket.close();
        await open();
        expect(peer.frames.some(frame => frame.t === 'wopen')).toBe(false);
    });
    it('ignores old socket close events after reconnecting', async () => {
        const first = client.connect();
        await open();
        await first;
        const retired = Socket.instances[0];
        client.close();
        const second = client.connect();
        await open();
        await second;
        retired.onclose?.({});
        expect(client.getState()).toBe('ready');
    });
    it('preserves binary view boundaries and never resurrects a closed tunneled socket', async () => {
        const socket = client.openWebSocket('/ws/test');
        await open();
        const id = peer.frames.find(frame => frame.t === 'wopen')!.id;
        peer.sessions[0].onFrame({ t: 'wopened', id });
        socket.send(new Uint8Array([99, 1, 2, 99]).subarray(1, 3));
        expect(peer.frames.find(frame => frame.t === 'wmsg')?.b).toEqual(new Uint8Array([1, 2]));
        socket.close();
        peer.sessions[0].onFrame({ t: 'wopened', id });
        expect(socket.readyState).toBe(3);
        expect(() => socket.send('late')).toThrow('closed');
    });
});
