import { describe, expect, it, vi } from 'vitest';
import { E2ESession, PAIRING_REPLACED_ERROR } from './session';
import { AeadStream, REPLAY_WINDOW } from './crypto';

describe('E2E asynchronous frame ordering', () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const delay = () => new Promise(resolve => setTimeout(resolve, 10));
    it('preserves HTTP headers, chunks and end order despite asynchronous encryption', async () => {
        const frames: string[] = [];
        const session = new E2ESession({
            role: 'initiator',
            code: 'A'.repeat(43),
            send: data => frames.push(decoder.decode(data as Uint8Array)),
            onReady: () => {},
            onFrame: () => {},
            onError: vi.fn(),
        });
        session['state'] = 'ready';
        session['sendStream'] = {
            seal: async (bytes: Uint8Array) => {
                if (decoder.decode(bytes).includes('hres')) await delay();
                return bytes;
            },
        } as unknown as AeadStream;
        await Promise.all(['hres', 'hchunk', 'hend'].map(t => session.sendFrame({ t })));
        expect(frames.map(frame => JSON.parse(frame).t)).toEqual(['hres', 'hchunk', 'hend']);
    });
    it('preserves HTTP headers, chunks and end order despite asynchronous decryption', async () => {
        const frames: string[] = [];
        const session = new E2ESession({
            role: 'initiator',
            code: 'A'.repeat(43),
            send: () => {},
            onReady: () => {},
            onFrame: frame => frames.push(String(frame.t)),
            onError: vi.fn(),
        });
        session['state'] = 'ready';
        session['recvStream'] = {
            open: async (bytes: Uint8Array) => {
                if (decoder.decode(bytes).includes('hres')) await delay();
                return bytes;
            },
        } as unknown as AeadStream;
        await Promise.all(['hres', 'hchunk', 'hend'].map(t => session.onMessage(encoder.encode(JSON.stringify({ t })))));
        expect(frames).toEqual(['hres', 'hchunk', 'hend']);
    });
});

describe('replaced pairing code', () => {
    const code = 'B'.repeat(43);
    // An initiator and a responder wired straight to each other.
    function pair(responder: { code: string; retired?: boolean }, tamper?: (msg: string) => string) {
        const errors: string[] = [];
        let toResponder: (data: Uint8Array | string) => void = () => {};
        const initiator = new E2ESession({
            role: 'initiator',
            code,
            send: data => toResponder(data),
            onReady: () => errors.push('ready'),
            onFrame: () => {},
            onError: message => errors.push(message),
        });
        const peer = new E2ESession({
            role: 'responder',
            code: responder.code,
            retired: responder.retired,
            send: data => void initiator.onMessage(typeof data === 'string' && tamper ? tamper(data) : data),
            onReady: () => {},
            onFrame: () => {},
            onError: () => {},
        });
        toResponder = data => void peer.onMessage(data);
        return { initiator, errors };
    }
    const settle = () => new Promise(resolve => setTimeout(resolve, 50));

    it('tells the phone to pair again, with proof', async () => {
        const { initiator, errors } = pair({ code, retired: true });
        await initiator.start();
        await settle();
        expect(errors).toEqual([PAIRING_REPLACED_ERROR]);
    });

    it('ignores a "replaced" whose proof does not check out', async () => {
        const { initiator, errors } = pair({ code, retired: true }, msg => {
            const obj = JSON.parse(msg);
            return JSON.stringify({ ...obj, proof: 'A'.repeat(43) });
        });
        await initiator.start();
        await settle();
        expect(errors).toEqual(['Peer rejected handshake: pairing-replaced']);
    });

    it('still pairs with the live code', async () => {
        const { initiator, errors } = pair({ code });
        await initiator.start();
        await settle();
        expect(errors).toEqual(['ready']);
    });
});

// yetone/alma-relay#2: a frame the relay sends again, or one older than the
// window, is dropped without failing the session; reordering inside the
// window and gaps go through.
describe('replay window', () => {
    const key = () => globalThis.crypto.subtle.importKey('raw', new Uint8Array(32).fill(5).buffer, 'AES-GCM', false, ['encrypt', 'decrypt']);

    it('accepts in order, drops repeats and too-old frames, takes reordering and gaps', async () => {
        const k = await key();
        const tx = new AeadStream(k);
        const rx = new AeadStream(k);
        const sealed: Uint8Array[] = [];
        for (let i = 0; i < REPLAY_WINDOW + 10; i++) sealed.push(await tx.seal(new Uint8Array([i & 0xff, i >> 8])));
        const open = async (i: number) => {
            const pt = await rx.open(sealed[i]);
            if (pt) expect(Array.from(pt)).toEqual([i & 0xff, i >> 8]);
            return pt !== null;
        };
        for (let i = 0; i < 3; i++) expect(await open(i)).toBe(true); // in order
        expect(await open(1)).toBe(false); // duplicate
        expect(await open(5)).toBe(true); // reordered: 5 before 4
        expect(await open(4)).toBe(true);
        expect(await open(4)).toBe(false); // each only once
        expect(await open(5)).toBe(false);
        expect(await open(REPLAY_WINDOW + 2)).toBe(true); // a gap
        expect(await open(3)).toBe(true); // late, still inside the window
        expect(await open(2)).toBe(false); // more than a window old
        // A forged frame neither passes nor moves the window.
        const forged = sealed[REPLAY_WINDOW + 9].slice();
        forged[forged.length - 1] ^= 1;
        await expect(rx.open(forged)).rejects.toThrow();
        expect(await open(REPLAY_WINDOW + 9)).toBe(true);
        await expect(rx.open(sealed[0].subarray(0, 27))).rejects.toThrow('E2E frame too short');
    });

    it('drops the same frame opened twice at once', async () => {
        const k = await key();
        const frame = await new AeadStream(k).seal(new Uint8Array([1]));
        const rx = new AeadStream(k);
        const results = await Promise.all([rx.open(frame), rx.open(frame)]);
        expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('keeps the session when the relay replays a frame', async () => {
        const frames: string[] = [];
        const onError = vi.fn();
        const session = new E2ESession({
            role: 'initiator',
            code: 'A'.repeat(43),
            send: () => {},
            onReady: () => {},
            onFrame: frame => frames.push(String(frame.t)),
            onError,
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const k = await key();
        const tx = new AeadStream(k);
        session['state'] = 'ready';
        session['recvStream'] = new AeadStream(k);
        const enc = new TextEncoder();
        const a = await tx.seal(enc.encode(JSON.stringify({ t: 'a' })));
        const b = await tx.seal(enc.encode(JSON.stringify({ t: 'b' })));
        const c = await tx.seal(enc.encode(JSON.stringify({ t: 'c' })));
        for (const frame of [a, b, a, b, c, a]) await session.onMessage(frame);
        warn.mockRestore();
        expect(frames).toEqual(['a', 'b', 'c']);
        expect(onError).not.toHaveBeenCalled();
        expect(session.isReady()).toBe(true);
    });
});
