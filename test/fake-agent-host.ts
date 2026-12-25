// Fake Alma host speaking to a REAL relay (upstream yetone/alma-relay,
// protocol 1): registers as an agent, answers `wopen` for /__alma_e2e__ and
// runs the upstream E2E responder session inside the bridged socket,
// serving the same canned mini API as fake-host.ts.
//
//   FAKE_CODE=<code> bun run test/fake-agent-host.ts ws://127.0.0.1:8787
//
// Prints "REGISTERED" once the relay accepts the registration.

import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import { deriveRoutingToken } from '../src/lib/relayE2E/crypto';
import { E2ESession } from '../src/lib/relayE2E/session';

const relay = process.argv[2] || '';
const code = process.env.FAKE_CODE || '';
if (!relay || !/^[A-Za-z0-9_-]{43}$/.test(code)) {
    console.error('usage: FAKE_CODE=<43-char code> bun run test/fake-agent-host.ts <relay-ws-origin>');
    process.exit(2);
}

const enc = new TextEncoder();
const token = await deriveRoutingToken(code);
const tokenHash = createHash('sha256').update(token).digest('hex');

const agent = new WebSocket(`${relay}/agent?th=${tokenHash}`, { maxPayload: 32 * 1024 * 1024 });
const sendJSON = (frame: Record<string, unknown>) => agent.send(JSON.stringify(frame));

interface Bridge {
    session: E2ESession;
}
const bridges = new Map<string, Bridge>();

function answer(session: E2ESession, frame: Record<string, unknown>): void {
    if (frame.t !== 'hreq') return;
    const id = String(frame.id);
    const method = String(frame.method || 'GET');
    const path = String(frame.path || '/');
    const respond = (status: number, payload: unknown) => {
        const body = enc.encode(JSON.stringify(payload));
        void session.sendFrame({ t: 'hres', id, status, headers: { 'content-type': 'application/json' } });
        void session.sendFrame({ t: 'hchunk', id, b: body });
        void session.sendFrame({ t: 'hend', id });
    };
    if (method === 'GET' && path === '/api/health') respond(200, { ok: true, app: 'alma-fake-host', via: 'relay' });
    else if (path === '/api/echo') {
        const raw = frame.b instanceof Uint8Array ? new TextDecoder().decode(frame.b) : null;
        respond(200, { method, path, body: raw });
    } else respond(404, { error: 'not found', method, path });
}

agent.on('open', () => {
    sendJSON({ t: 'register', tokenHash, name: 'fake-host', ver: 'test' });
});
agent.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
    if (isBinary) return; // protocol 1: control frames are JSON text
    let frame: Record<string, unknown>;
    try {
        frame = JSON.parse(data.toString());
    } catch {
        return;
    }
    switch (frame.t) {
        case 'registered':
            console.log('REGISTERED');
            break;
        case 'error':
            console.error(`fake-agent-host: relay error: ${String(frame.message || '')}`);
            break;
        case 'wopen': {
            const id = String(frame.id);
            if (frame.path !== '/__alma_e2e__') {
                sendJSON({ t: 'werr', id, message: 'only /__alma_e2e__ is served' });
                return;
            }
            const session = new E2ESession({
                role: 'responder',
                code,
                send: d => {
                    if (typeof d === 'string') sendJSON({ t: 'wmsg', id, s: d });
                    else sendJSON({ t: 'wmsg', id, b: Buffer.from(d).toString('base64') });
                },
                onReady: () => console.error('fake-agent-host: E2E session ready'),
                onFrame: f => answer(session, f),
                onError: m => console.error(`fake-agent-host: session error: ${m}`),
            });
            bridges.set(id, { session });
            sendJSON({ t: 'wopened', id });
            break;
        }
        case 'wmsg': {
            const bridge = bridges.get(String(frame.id));
            if (!bridge) return;
            if (typeof frame.s === 'string') void bridge.session.onMessage(frame.s);
            else if (typeof frame.b === 'string') void bridge.session.onMessage(new Uint8Array(Buffer.from(frame.b, 'base64')));
            break;
        }
        case 'wclose':
            bridges.delete(String(frame.id));
            break;
    }
});
agent.on('close', (c: number) => console.error(`fake-agent-host: agent socket closed (${c})`));
agent.on('error', (e: Error) => console.error(`fake-agent-host: agent socket error: ${e.message}`));
