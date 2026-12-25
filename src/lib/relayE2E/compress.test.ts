import { describe, expect, it } from 'vitest';
import { decodeInnerFrame, encodeInnerFrame } from './frames';
import { E2ESession } from './session';

describe('relayE2E raw deflate compression (gz: 1)', () => {
    it('compresses large wmsg text with z:1 and round-trips cleanly', () => {
        const big = `{"type":"snapshot","items":[${'{"id":"1","text":"hello relay world"},'.repeat(80)}{"id":"end"}]}`;
        const frame = { t: 'wmsg', id: 'w1', s: big };
        const plain = encodeInnerFrame(frame, true, false);
        const packed = encodeInnerFrame(frame, true, true);
        expect(packed.byteLength).toBeLessThan(plain.byteLength / 3);
        const headLen = new DataView(packed.buffer, packed.byteOffset, packed.byteLength).getUint32(1, false);
        const head = JSON.parse(new TextDecoder().decode(packed.subarray(5, 5 + headLen)));
        expect(head.z).toBe(1);
        const decoded = decodeInnerFrame(packed);
        expect(decoded.s).toBe(big);
        expect('z' in decoded).toBe(false);
    });

    it('skips small text and already-compressed JPEG frames', () => {
        const small = encodeInnerFrame({ t: 'wmsg', id: 'w1', s: 'a'.repeat(500) }, true, true);
        expect(new TextDecoder().decode(small)).not.toContain('"z":1');
        const jpeg = encodeInnerFrame({ t: 'wmsg', id: 'w1', s: `{"type":"frame","data":"${'A'.repeat(4096)}"}` }, true, true);
        expect(new TextDecoder().decode(jpeg)).not.toContain('"z":1');
    });

    it('negotiates gz:1 only when both peers offer binaryFrames and compressFrames', async () => {
        let initReady = false;
        let respReady = false;
        let received = '';
        const peers: { resp?: E2ESession } = {};
        const init = new E2ESession({
            role: 'initiator',
            code: 'pair-gz-test',
            binaryFrames: true,
            compressFrames: true,
            send: d => {
                void peers.resp?.onMessage(d);
            },
            onReady: () => {
                initReady = true;
            },
            onFrame: f => {
                received = String(f.s ?? '');
            },
            onError: m => {
                throw new Error(`init: ${m}`);
            },
        });
        const resp = new E2ESession({
            role: 'responder',
            code: 'pair-gz-test',
            binaryFrames: true,
            compressFrames: true,
            send: d => {
                void init.onMessage(d);
            },
            onReady: () => {
                respReady = true;
            },
            onFrame: () => {},
            onError: m => {
                throw new Error(`resp: ${m}`);
            },
        });
        peers.resp = resp;
        await init.start();
        for (let i = 0; i < 50 && (!initReady || !respReady); i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(initReady && respReady).toBe(true);
        expect(init.usesCompression()).toBe(true);
        expect(resp.usesCompression()).toBe(true);
        const payload = '{"delta":"token"}'.repeat(150);
        await resp.sendFrame({ t: 'wmsg', id: 'w1', s: payload });
        for (let i = 0; i < 50 && !received; i++) {
            await new Promise(r => setTimeout(r, 5));
        }
        expect(received).toBe(payload);
    });
});
