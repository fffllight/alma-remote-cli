// Fake Alma host for loopback tests: a WebSocket server speaking the
// responder side of the upstream relay E2E protocol (E2ESession), answering
// tunnelled HTTP requests with a canned mini API. No relay involved — the
// client dials it through its LAN-direct URL (ws://127.0.0.1:PORT/__alma_e2e__),
// exactly the socket a real host exposes on its LAN.
//
//   FAKE_CODE=<43-char code> bun run test/fake-host.ts [PORT]
//
// Prints "READY <port>" on stdout once listening.

import { E2ESession } from '../src/lib/relayE2E/session';

const code = process.env.FAKE_CODE || '';
if (!/^[A-Za-z0-9_-]{43}$/.test(code)) {
    console.error('fake-host: FAKE_CODE must be a 43-character base64url code');
    process.exit(2);
}
const port = Number(process.argv[2] || 0);

const enc = new TextEncoder();

interface Conn {
    session: E2ESession;
}

function answer(session: E2ESession, frame: Record<string, unknown>): void {
    if (frame.t !== 'hreq') return;
    const id = String(frame.id);
    const method = String(frame.method || 'GET');
    const path = String(frame.path || '/');
    const respond = (status: number, payload: unknown) => {
        const body = enc.encode(typeof payload === 'string' ? payload : JSON.stringify(payload));
        void session.sendFrame({ t: 'hres', id, status, headers: { 'content-type': 'application/json' } });
        void session.sendFrame({ t: 'hchunk', id, b: body });
        void session.sendFrame({ t: 'hend', id });
    };
    if (method === 'GET' && path === '/api/health') {
        const mode = process.env.FAKE_HEALTH_MODE || '';
        if (mode === 'big') {
            // Valid health JSON padded past the probe body cap (1 MiB).
            respond(200, { ok: true, app: 'alma-fake-host', version: '0.0.0-test', padding: 'x'.repeat(1_500_000) });
        } else if (mode === 'bad') {
            // HTTP 200 but not a recognisable health response.
            respond(200, { unexpected: true });
        } else if (mode === 'unhealthy') {
            // Explicitly unhealthy, even though a normal app name is present.
            respond(200, { ok: false, status: 'error', app: 'alma-fake-host', name: 'alma-fake-host', version: '0.0.0-test' });
        } else {
            respond(200, { ok: true, app: 'alma-fake-host', version: '0.0.0-test' });
        }
    } else if (method === 'GET' && path === '/api/zero-status') {
        // Invalid status frame: must never be read as a confirmed 200.
        void session.sendFrame({ t: 'hres', id, status: 0, headers: { 'content-type': 'application/json' } });
        void session.sendFrame({ t: 'hend', id });
    } else if (method === 'GET' && path === '/api/head-error') {
        // Status head arrived, then the body stream errors.
        void session.sendFrame({ t: 'hres', id, status: 200, headers: { 'content-type': 'application/json' } });
        void session.sendFrame({ t: 'herr', id, message: 'body read failed' });
    } else if (method === 'GET' && path === '/api/head-hang') {
        // Status head arrived, then the body never completes.
        void session.sendFrame({ t: 'hres', id, status: 200, headers: { 'content-type': 'application/json' } });
    } else if (method === 'GET' && path === '/api/leak') {
        // Deliberately reflects the connect code in the response body, to
        // prove the CLI withholds credential-bearing responses.
        respond(200, { reflected: code });
    } else if (path === '/api/echo') {
        const raw = frame.b instanceof Uint8Array ? new TextDecoder().decode(frame.b) : null;
        respond(200, { method, path, body: raw });
    } else {
        respond(404, { error: 'not found', method, path });
    }
}

const server = Bun.serve<Conn>({
    port,
    fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/__alma_e2e__' && srv.upgrade(req, { data: undefined as unknown as Conn })) return;
        return new Response('not found', { status: 404 });
    },
    websocket: {
        open(ws) {
            const session = new E2ESession({
                role: 'responder',
                code,
                send: data => ws.send(data),
                onReady: () => console.error('fake-host: E2E session ready'),
                onFrame: frame => answer(session, frame),
                onError: message => console.error(`fake-host: session error: ${message}`),
            });
            ws.data = { session };
        },
        message(ws, message) {
            const data = typeof message === 'string' ? message : new Uint8Array(message as ArrayBuffer);
            void ws.data.session.onMessage(data);
        },
        close(ws) {
            console.error('fake-host: socket closed');
            void ws;
        },
    },
});

console.log(`READY ${server.port}`);
