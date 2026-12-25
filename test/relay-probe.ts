// Outbound connectivity diagnostic against the REAL relay (relay.alma.now)
// with a freshly generated random code that no host will ever register.
// Expected outcome: the WebSocket layer answers (open, or a protocol-level
// close/refusal) — that alone proves this machine can reach the relay over
// WSS. A handshake can never complete: no host holds this code.
//
//   bun run test/relay-probe.ts [TIMEOUT_MS]

import { deriveRoutingToken } from '../src/lib/relayE2E/crypto';

const timeoutMs = Number(process.argv[2] || 15_000);
const bytes = new Uint8Array(32);
crypto.getRandomValues(bytes);
const code = Buffer.from(bytes).toString('base64url');
const token = await deriveRoutingToken(code);
const url = `wss://relay.alma.now/c/${token}/__alma_e2e__`;

console.log(`dialing relay (host relay.alma.now, path /c/<derived-token>/__alma_e2e__) …`);
const started = Date.now();
const done = (what: string) => {
    console.log(`${what} after ${Date.now() - started} ms`);
    process.exit(0);
};

const ws = new WebSocket(url);
ws.binaryType = 'arraybuffer';
const timer = setTimeout(() => {
    try { ws.close(); } catch { /* ignore */ }
    done('TIMEOUT: socket stayed open with no host answering (relay accepted the client socket and is waiting for a host that will never come)');
}, timeoutMs);
ws.onopen = () => console.log(`WS OPEN after ${Date.now() - started} ms — waiting to see if the relay closes it for a host-less code …`);
ws.onmessage = ev => {
    clearTimeout(timer);
    done(`WS MESSAGE: ${typeof ev.data === 'string' ? ev.data.slice(0, 200) : `<binary ${((ev.data as ArrayBuffer)?.byteLength ?? 0)} bytes>`}`);
};
ws.onclose = ev => {
    clearTimeout(timer);
    done(`WS CLOSE code=${ev.code} reason=${JSON.stringify(ev.reason || '')} wasClean=${ev.wasClean}`);
};
ws.onerror = () => console.log(`WS ERROR event after ${Date.now() - started} ms (see close event for detail)`);
