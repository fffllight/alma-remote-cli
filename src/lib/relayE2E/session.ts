// Shared handshake + AEAD framing for the relay E2E channel. Both the phone
// (initiator) and the desktop (responder) drive the same state machine; only
// the roles differ. Transport-agnostic: the caller supplies `send` and pumps
// incoming WebSocket messages through `onMessage`.
//
// Handshake messages are JSON text frames; once the session is established all
// traffic is binary AEAD frames. That split lets `onMessage` tell them apart
// by type without any in-band signalling.
//
// Inner frames are JSON, or binary (see frames.ts) when both peers put
// `bin: 1` in their `hi`. Callers hand bytes over as Uint8Array in `b` and
// get them back the same way; the session picks the encoding.
//
// Streamed request bodies (`sb: 1`, see frames.ts) are agreed the same way;
// the session only negotiates them, the caller speaks them.

import {
    AeadStream,
    frameCounter,
    b64uDecode,
    b64uEncode,
    deriveSessionKeys,
    generateEphemeralKeyPair,
    pairingReplacedProof,
    randomNonce16,
    timingSafeEqual,
    type EphemeralKeyPair,
    type SessionKeys,
} from './crypto';
import { BINARY_FRAMES_FIELD, COMPRESS_FRAMES_FIELD, RESPONSE_WINDOW_FIELD, STREAMED_BODIES_FIELD, decodeInnerFrame, encodeInnerFrame } from './frames';

export type E2ERole = 'initiator' | 'responder';

/** The `err` a desktop sends for a code it has replaced (with a `proof`, see pairingReplacedProof). */
export const PAIRING_REPLACED = 'pairing-replaced';
/** What the initiator fails with once that `err` checks out. Clients match on it to stop redialing. */
export const PAIRING_REPLACED_ERROR = "This computer's pairing code was changed. Pair again.";

export interface E2ESessionOptions {
    role: E2ERole;
    code: string;
    send: (data: Uint8Array | string) => void;
    onReady: () => void;
    onFrame: (frame: Record<string, unknown>) => void;
    onError: (message: string) => void;
    /** Offer (initiator) or accept (responder) binary inner frames. Default true. */
    binaryFrames?: boolean;
    /** Offer (initiator) or accept (responder) streamed request bodies. Default false: the caller must speak them. */
    streamedBodies?: boolean;
    /** Offer (initiator) or accept (responder) the response window (`rw: 1`). Default false: the caller must speak it. */
    responseWindow?: boolean;
    /** Offer (initiator) or accept (responder) raw-deflate compression on binary `wmsg` text (`gz: 1`). Default false. */
    compressFrames?: boolean;
    /** Responder only: this code was replaced, so answer every `hi` with a signed PAIRING_REPLACED. */
    retired?: boolean;
}

export class E2ESession {
    private role: E2ERole;
    private code: string;
    private send: (data: Uint8Array | string) => void;
    private onReady: () => void;
    private onFrame: (frame: Record<string, unknown>) => void;
    private onError: (message: string) => void;
    private offerBinary: boolean;
    /** Both sides agreed on binary inner frames. */
    private binary = false;
    private offerStreamed: boolean;
    /** Both sides agreed on streamed request bodies. */
    private streamed = false;
    private offerWindow: boolean;
    /** Both sides agreed on the response window. */
    private windowed = false;
    private offerCompress: boolean;
    /** Both sides agreed on raw-deflate `wmsg` text compression. */
    private compress = false;
    private retired: boolean;

    private eph: EphemeralKeyPair | null = null;
    private myNonce = randomNonce16();
    private keys: SessionKeys | null = null;
    private sendStream: AeadStream | null = null;
    private recvStream: AeadStream | null = null;
    private state: 'init' | 'await-hi' | 'await-ok' | 'ready' | 'failed' = 'init';
    private outbox: Record<string, unknown>[] = [];
    private outgoing: Promise<void> = Promise.resolve();
    private incoming: Promise<void> = Promise.resolve();
    /** Frames the replay window dropped (logged at 1, 2, 4…). */
    private replays = 0;

    constructor(opts: E2ESessionOptions) {
        this.role = opts.role;
        this.code = opts.code;
        this.send = opts.send;
        this.onReady = opts.onReady;
        this.onFrame = opts.onFrame;
        this.onError = opts.onError;
        this.offerBinary = opts.binaryFrames ?? true;
        this.offerStreamed = opts.streamedBodies ?? false;
        this.offerWindow = opts.responseWindow ?? false;
        this.offerCompress = opts.compressFrames ?? false;
        this.retired = opts.retired ?? false;
    }

    /** Initiator only: kick off the handshake once the socket is open. */
    async start(): Promise<void> {
        if (this.role !== 'initiator') return;
        this.eph = await generateEphemeralKeyPair();
        this.state = 'await-hi';
        const hi: Record<string, unknown> = { t: 'hi', epk: b64uEncode(this.eph.publicKeyRaw), n: b64uEncode(this.myNonce) };
        if (this.offerBinary) hi[BINARY_FRAMES_FIELD] = 1;
        if (this.offerStreamed) hi[STREAMED_BODIES_FIELD] = 1;
        if (this.offerWindow) hi[RESPONSE_WINDOW_FIELD] = 1;
        if (this.offerBinary && this.offerCompress) hi[COMPRESS_FRAMES_FIELD] = 1;
        this.send(JSON.stringify(hi));
    }

    isReady(): boolean {
        return this.state === 'ready';
    }

    /** Whether inner frames go out binary (both peers offered it). */
    usesBinaryFrames(): boolean {
        return this.binary;
    }

    /** Whether request bodies may be streamed (both peers offered it). */
    usesStreamedBodies(): boolean {
        return this.streamed;
    }

    /** Whether response bodies are paced by the initiator's `hrack`s (both peers offered it). */
    usesResponseWindow(): boolean {
        return this.windowed;
    }

    /** Whether binary `wmsg` text frames are raw-deflate compressed (both peers offered it). */
    usesCompression(): boolean {
        return this.compress;
    }

    /** Queue (pre-handshake) or send (post-handshake) an inner protocol frame. */
    async sendFrame(frame: Record<string, unknown>): Promise<void> {
        if (this.state === 'failed') return;
        if (this.state !== 'ready' || !this.sendStream) {
            this.outbox.push(frame);
            return;
        }
        // WebCrypto is asynchronous: concurrent encryptions/decryptions may
        // finish out of order, losing HTTP chunks before their end frame.
        const work = this.outgoing.then(async () => {
            if (this.state === 'failed' || !this.sendStream) throw new Error('E2E session failed');
            const sealed = await this.sendStream.seal(encodeInnerFrame(frame, this.binary, this.compress));
            this.send(sealed);
        });
        this.outgoing = work.catch(error => this.fail(error instanceof Error ? error.message : String(error)));
        return work;
    }

    onMessage(data: Uint8Array | string): Promise<void> {
        this.incoming = this.incoming.then(() => this.consumeMessage(data));
        return this.incoming;
    }

    private async consumeMessage(data: Uint8Array | string): Promise<void> {
        if (this.state === 'failed') return;
        try {
            if (typeof data === 'string') {
                await this.onHandshake(JSON.parse(data));
            } else {
                if (!this.recvStream) return; // stray data before ready
                const plaintext = await this.recvStream.open(data);
                if (!plaintext) {
                    // A frame the relay sent again (or one a window old): drop it, keep the session.
                    this.replays++;
                    if ((this.replays & (this.replays - 1)) === 0) {
                        console.warn(`[relay-e2e] dropped a replayed or too-old frame #${frameCounter(data)} (${this.replays} so far)`);
                    }
                    return;
                }
                this.onFrame(decodeInnerFrame(plaintext));
            }
        } catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
        }
    }

    private async onHandshake(msg: Record<string, unknown>): Promise<void> {
        if (this.role === 'responder' && msg.t === 'hi' && this.state === 'init' && this.retired) {
            const proof = await pairingReplacedProof(this.code, b64uDecode(String(msg.n)));
            this.send(JSON.stringify({ t: 'err', message: PAIRING_REPLACED, proof }));
            this.fail(PAIRING_REPLACED);
            return;
        }

        if (this.role === 'responder' && msg.t === 'hi' && this.state === 'init') {
            const peerPub = b64uDecode(String(msg.epk));
            const peerNonce = b64uDecode(String(msg.n));
            this.binary = this.offerBinary && msg[BINARY_FRAMES_FIELD] === 1;
            this.streamed = this.offerStreamed && msg[STREAMED_BODIES_FIELD] === 1;
            this.windowed = this.offerWindow && msg[RESPONSE_WINDOW_FIELD] === 1;
            this.compress = this.binary && this.offerCompress && msg[COMPRESS_FRAMES_FIELD] === 1;
            this.eph = await generateEphemeralKeyPair();
            this.keys = await deriveSessionKeys({
                privateKey: this.eph.privateKey,
                peerPublicKeyRaw: peerPub,
                code: this.code,
                initiatorPublicKeyRaw: peerPub,
                responderPublicKeyRaw: this.eph.publicKeyRaw,
                initiatorNonce: peerNonce,
                responderNonce: this.myNonce,
            });
            this.state = 'await-ok';
            const hi: Record<string, unknown> = {
                t: 'hi',
                epk: b64uEncode(this.eph.publicKeyRaw),
                n: b64uEncode(this.myNonce),
                cr: b64uEncode(this.keys.confirmResponder),
            };
            if (this.binary) hi[BINARY_FRAMES_FIELD] = 1;
            if (this.streamed) hi[STREAMED_BODIES_FIELD] = 1;
            if (this.windowed) hi[RESPONSE_WINDOW_FIELD] = 1;
            if (this.compress) hi[COMPRESS_FRAMES_FIELD] = 1;
            this.send(JSON.stringify(hi));
            return;
        }

        if (this.role === 'initiator' && msg.t === 'hi' && this.state === 'await-hi') {
            const peerPub = b64uDecode(String(msg.epk));
            const peerNonce = b64uDecode(String(msg.n));
            this.binary = this.offerBinary && msg[BINARY_FRAMES_FIELD] === 1;
            this.streamed = this.offerStreamed && msg[STREAMED_BODIES_FIELD] === 1;
            this.windowed = this.offerWindow && msg[RESPONSE_WINDOW_FIELD] === 1;
            this.compress = this.binary && this.offerCompress && msg[COMPRESS_FRAMES_FIELD] === 1;
            this.keys = await deriveSessionKeys({
                privateKey: this.eph!.privateKey,
                peerPublicKeyRaw: peerPub,
                code: this.code,
                initiatorPublicKeyRaw: this.eph!.publicKeyRaw,
                responderPublicKeyRaw: peerPub,
                initiatorNonce: this.myNonce,
                responderNonce: peerNonce,
            });
            // Verify the responder proved possession of the same keys — i.e.
            // it knew the code. A MITM relay cannot produce this.
            if (!timingSafeEqual(b64uDecode(String(msg.cr)), this.keys.confirmResponder)) {
                this.fail('Handshake authentication failed (wrong code or man-in-the-middle)');
                this.send(JSON.stringify({ t: 'err', message: 'auth-failed' }));
                return;
            }
            this.send(JSON.stringify({ t: 'ok', ci: b64uEncode(this.keys.confirmInitiator) }));
            // initiator: sends with c2s, receives with s2c
            this.sendStream = new AeadStream(this.keys.c2s);
            this.recvStream = new AeadStream(this.keys.s2c);
            await this.markReady();
            return;
        }

        if (this.role === 'responder' && msg.t === 'ok' && this.state === 'await-ok') {
            if (!timingSafeEqual(b64uDecode(String(msg.ci)), this.keys!.confirmInitiator)) {
                this.fail('Handshake authentication failed (wrong code or man-in-the-middle)');
                return;
            }
            // responder: sends with s2c, receives with c2s
            this.sendStream = new AeadStream(this.keys!.s2c);
            this.recvStream = new AeadStream(this.keys!.c2s);
            await this.markReady();
            return;
        }

        if (msg.t === 'err') {
            if (this.role === 'initiator' && msg.message === PAIRING_REPLACED && typeof msg.proof === 'string') {
                const expected = await pairingReplacedProof(this.code, this.myNonce);
                if (timingSafeEqual(b64uDecode(msg.proof), b64uDecode(expected))) {
                    this.fail(PAIRING_REPLACED_ERROR);
                    return;
                }
            }
            this.fail(`Peer rejected handshake: ${String(msg.message || 'unknown')}`);
        }
    }

    private async markReady(): Promise<void> {
        this.state = 'ready';
        this.onReady();
        const queued = this.outbox;
        this.outbox = [];
        for (const frame of queued) await this.sendFrame(frame);
    }

    private fail(message: string): void {
        if (this.state === 'failed') return;
        this.state = 'failed';
        this.onError(message);
    }
}
