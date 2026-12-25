import { describe, expect, it } from 'vitest';
import { b64uEncode } from './crypto';
import { decodeInnerFrame, encodeInnerFrame } from './frames';
import { E2ESession } from './session';

const enc = new TextEncoder();
const dec = new TextDecoder();
const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) & 0xff);

describe('E2E inner frame encoding', () => {
    it('round-trips raw bytes in binary form without base64', () => {
        const payload = bytes(32 * 1024);
        const wire = encodeInnerFrame({ t: 'hchunk', id: 'h1', b: payload }, true);
        expect(wire[0]).toBe(0);
        expect(wire.length).toBeLessThan(payload.length + 64);
        const frame = decodeInnerFrame(wire);
        expect(frame).toEqual({ t: 'hchunk', id: 'h1', b: payload });
    });

    it('carries WebSocket text as UTF-8 payload in binary form', () => {
        const s = '{"type":"update","text":"你好 \\"quoted\\""}';
        const wire = encodeInnerFrame({ t: 'wmsg', id: 'w1', s }, true);
        expect(wire[0]).toBe(0);
        expect(decodeInnerFrame(wire)).toEqual({ t: 'wmsg', id: 'w1', s });
    });

    it('keeps request metadata next to a binary body', () => {
        const body = bytes(1000);
        const frame = decodeInnerFrame(encodeInnerFrame({ t: 'hreq', id: 'h2', method: 'POST', path: '/api/x?y=1', headers: { a: 'b' }, b: body }, true));
        expect(frame).toEqual({ t: 'hreq', id: 'h2', method: 'POST', path: '/api/x?y=1', headers: { a: 'b' }, b: body });
    });

    it('falls back to JSON with base64 for a peer without binary frames', () => {
        const payload = bytes(300);
        const wire = encodeInnerFrame({ t: 'hchunk', id: 'h1', b: payload }, false);
        const json = JSON.parse(dec.decode(wire));
        expect(json).toEqual({ t: 'hchunk', id: 'h1', b: b64uEncode(payload) });
        expect(decodeInnerFrame(wire)).toEqual({ t: 'hchunk', id: 'h1', b: payload });
        // Text frames stay plain JSON.
        expect(dec.decode(encodeInnerFrame({ t: 'wmsg', id: 'w', s: 'hi' }, false))).toBe('{"t":"wmsg","id":"w","s":"hi"}');
    });

    it('decodes the base64 an older peer sends, standard or url-safe', () => {
        const payload = bytes(500);
        const standard = Buffer.from(payload).toString('base64');
        expect(decodeInnerFrame(enc.encode(JSON.stringify({ t: 'wmsg', id: 'w', b: standard }))).b).toEqual(payload);
        expect(decodeInnerFrame(enc.encode(JSON.stringify({ t: 'wmsg', id: 'w', b: b64uEncode(payload) }))).b).toEqual(payload);
    });

    it('emits the bytes the iOS decoder is pinned to (InnerFrameTests.swift)', () => {
        const hex = (u: Uint8Array) => Buffer.from(u).toString('hex');
        expect(hex(encodeInnerFrame({ t: 'hchunk', id: 'h1', b: Uint8Array.from([1, 2, 3, 255, 0]) }, true))).toBe(
            '00000000207b2274223a22686368756e6b222c226964223a226831222c2224223a2262227d010203ff00'
        );
        expect(hex(encodeInnerFrame({ t: 'wmsg', id: 'w2', s: '你好 "x"' }, true))).toBe(
            '000000001e7b2274223a22776d7367222c226964223a227732222c2224223a2273227de4bda0e5a5bd20227822'
        );
    });

    it('rejects a truncated binary header', () => {
        expect(() => decodeInnerFrame(Uint8Array.from([0, 0, 0, 0, 9, 1]))).toThrow();
    });
});

/** Wire an initiator and a responder together through an in-memory "relay" that records what crosses it. */
async function pair(initiatorBinary: boolean, responderBinary: boolean) {
    const code = 'K'.repeat(43);
    const seen: Array<Uint8Array | string> = [];
    const got = { initiator: [] as Record<string, unknown>[], responder: [] as Record<string, unknown>[] };
    let ready = 0;
    let onBothReady: () => void = () => {};
    const bothReady = new Promise<void>(r => (onBothReady = r));
    const markReady = () => {
        if (++ready === 2) onBothReady();
    };
    // eslint-disable-next-line prefer-const
    let responder: E2ESession;
    const initiator = new E2ESession({
        role: 'initiator',
        code,
        binaryFrames: initiatorBinary,
        send: data => {
            seen.push(data);
            void responder.onMessage(data);
        },
        onReady: markReady,
        onFrame: f => got.initiator.push(f),
        onError: e => {
            throw new Error(e);
        },
    });
    responder = new E2ESession({
        role: 'responder',
        code,
        binaryFrames: responderBinary,
        send: data => {
            seen.push(data);
            void initiator.onMessage(data);
        },
        onReady: markReady,
        onFrame: f => got.responder.push(f),
        onError: e => {
            throw new Error(e);
        },
    });
    await initiator.start();
    await bothReady;
    return { initiator, responder, seen, got };
}

describe('E2E binary frame negotiation', () => {
    const cases: Array<[string, boolean, boolean, boolean]> = [
        ['new phone, new desktop', true, true, true],
        ['new phone, old desktop', true, false, false],
        ['old phone, new desktop', false, true, false],
        ['old phone, old desktop', false, false, false],
    ];
    for (const [name, a, b, expected] of cases) {
        it(`${name}: binary=${expected}, bytes arrive intact`, async () => {
            const { initiator, responder, seen, got } = await pair(a, b);
            expect(initiator.usesBinaryFrames()).toBe(expected);
            expect(responder.usesBinaryFrames()).toBe(expected);
            const hi = seen.filter((m): m is string => typeof m === 'string').map(m => JSON.parse(m));
            expect(hi[0].bin === 1).toBe(a);
            expect(hi[1].bin === 1).toBe(expected);

            const body = bytes(4096);
            const chunk = bytes(32 * 1024);
            const before = seen.length;
            await initiator.sendFrame({ t: 'hreq', id: 'h1', method: 'POST', path: '/u', headers: {}, b: body });
            await responder.sendFrame({ t: 'hchunk', id: 'h1', b: chunk });
            await responder.sendFrame({ t: 'wmsg', id: 'w1', s: 'text "frame"' });
            await new Promise(r => setTimeout(r, 20));
            expect(got.responder[0]).toEqual({ t: 'hreq', id: 'h1', method: 'POST', path: '/u', headers: {}, b: body });
            expect(got.initiator).toEqual([
                { t: 'hchunk', id: 'h1', b: chunk },
                { t: 'wmsg', id: 'w1', s: 'text "frame"' },
            ]);
            // The sealed chunk is ~1/3 smaller without base64.
            const sealedChunk = seen[before + 1] as Uint8Array;
            if (expected) expect(sealedChunk.length).toBeLessThan(chunk.length + 100);
            else expect(sealedChunk.length).toBeGreaterThan(chunk.length * 1.3);
        });
    }
});
