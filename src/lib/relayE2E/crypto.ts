// End-to-end encryption for the Alma mobile relay.
//
// Isomorphic WebCrypto — the SAME code runs in the desktop (Node) and in the
// phone (WKWebView). No Node-only or browser-only APIs.
//
// The relay only ever forwards opaque bytes between phone and desktop; this
// module is what turns those bytes into an authenticated, forward-secret
// channel so the relay operator (including Cloudflare) cannot read or tamper
// with the traffic.
//
// Handshake (over one relay-bridged WebSocket, "__alma_e2e__"):
//
//   initiator (phone)                       responder (desktop)
//   ── hi {epk_i, n_i} ───────────────────▶
//                                    generate epk_r; dh = ECDH(sk_r, epk_i)
//                                    keys = KDF(dh, code, transcript)
//   ◀───────────── hi {epk_r, n_r, cr} ───   cr = confirm tag (proves keys)
//   verify cr; if wrong code/MITM → abort
//   ── ok {ci} ───────────────────────────▶  verify ci
//   ═══════════════ AEAD data frames ═══════════════
//
// - Forward secrecy: ephemeral ECDH keypairs, discarded after the session.
// - Authentication / MITM resistance: the connect code is mixed into the KDF
//   as the HKDF salt. A relay doing an active MITM establishes different ECDH
//   secrets with each side and, lacking the code, cannot derive matching
//   keys — the confirm tags fail and both sides abort.
// - The code is a 256-bit random secret, so there is no low-entropy password
//   to brute-force offline even if the relay records the handshake.

const CURVE = 'P-256';
const HKDF_HASH = 'SHA-256';
const AES = 'AES-GCM';
const PROTOCOL = 'alma-relay-e2e/v1';

const subtle: SubtleCrypto = (globalThis.crypto || (globalThis as unknown as { crypto: Crypto }).crypto).subtle;
const getRandomValues = <T extends ArrayBufferView>(a: T): T => (globalThis.crypto as Crypto).getRandomValues(a);

const enc = new TextEncoder();

export function b64uEncode(bytes: Uint8Array): string {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(text: string): Uint8Array {
    const padded = text.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function concat(...parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
    }
    return out;
}

/** Constant-time comparison of two byte arrays. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
}

/**
 * Routing token — put in the relay URL path in place of the raw connect code.
 * Derived from the code so it identifies the desktop, but one-way so the relay
 * (which sees it) cannot recover the code or the session keys.
 */
export async function deriveRoutingToken(code: string): Promise<string> {
    const key = await subtle.importKey('raw', enc.encode(code), 'HKDF', false, ['deriveBits']);
    const bits = await subtle.deriveBits({ name: 'HKDF', hash: HKDF_HASH, salt: enc.encode(`${PROTOCOL}/routing`), info: new Uint8Array(0) }, key, 128);
    return b64uEncode(new Uint8Array(bits));
}

/**
 * Proof that a "pairing replaced" answer comes from the desktop itself: only
 * someone holding the old code can produce it, so the relay cannot tell a
 * phone to stop dialing. Bound to the initiator's fresh nonce against replay.
 */
export async function pairingReplacedProof(code: string, initiatorNonce: Uint8Array): Promise<string> {
    const key = await subtle.importKey('raw', enc.encode(code), { name: 'HMAC', hash: HKDF_HASH }, false, ['sign']);
    const mac = await subtle.sign('HMAC', key, asArrayBuffer(concat(enc.encode('alma-pairing-replaced'), initiatorNonce)));
    return b64uEncode(new Uint8Array(mac));
}

export interface EphemeralKeyPair {
    privateKey: CryptoKey;
    publicKeyRaw: Uint8Array;
}

export async function generateEphemeralKeyPair(): Promise<EphemeralKeyPair> {
    const pair = (await subtle.generateKey({ name: 'ECDH', namedCurve: CURVE }, false, ['deriveBits'])) as CryptoKeyPair;
    const publicKeyRaw = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
    return { privateKey: pair.privateKey, publicKeyRaw };
}

export function randomNonce16(): Uint8Array {
    return getRandomValues(new Uint8Array(16));
}

export interface SessionKeys {
    /** client→server (phone→desktop) */
    c2s: CryptoKey;
    /** server→client (desktop→phone) */
    s2c: CryptoKey;
    /** responder's key-confirmation tag */
    confirmResponder: Uint8Array;
    /** initiator's key-confirmation tag */
    confirmInitiator: Uint8Array;
}

async function hkdf(ikm: CryptoKey, salt: Uint8Array, info: Uint8Array, bits: number): Promise<Uint8Array> {
    return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: HKDF_HASH, salt: asArrayBuffer(salt), info: asArrayBuffer(info) }, ikm, bits));
}

/**
 * Derive the session keys + confirmation tags from the ECDH shared secret,
 * the connect code, and the full handshake transcript.
 */
export async function deriveSessionKeys(params: {
    privateKey: CryptoKey;
    peerPublicKeyRaw: Uint8Array;
    code: string;
    initiatorPublicKeyRaw: Uint8Array;
    responderPublicKeyRaw: Uint8Array;
    initiatorNonce: Uint8Array;
    responderNonce: Uint8Array;
}): Promise<SessionKeys> {
    const peerPublicKey = await subtle.importKey('raw', asArrayBuffer(params.peerPublicKeyRaw), { name: 'ECDH', namedCurve: CURVE }, false, []);
    const sharedBits = await subtle.deriveBits({ name: 'ECDH', public: peerPublicKey }, params.privateKey, 256);
    const dhKey = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveBits']);

    // Bind every key to the exact handshake so it can't be spliced or replayed.
    const transcript = await subtle.digest(
        HKDF_HASH,
        asArrayBuffer(concat(enc.encode(PROTOCOL), params.initiatorPublicKeyRaw, params.responderPublicKeyRaw, params.initiatorNonce, params.responderNonce))
    );
    const transcriptBytes = new Uint8Array(transcript);
    const salt = enc.encode(params.code); // <-- the code authenticates the handshake

    const [c2sBits, s2cBits, cr, ci] = await Promise.all([
        hkdf(dhKey, salt, concat(enc.encode('c2s|'), transcriptBytes), 256),
        hkdf(dhKey, salt, concat(enc.encode('s2c|'), transcriptBytes), 256),
        hkdf(dhKey, salt, concat(enc.encode('confirm-r|'), transcriptBytes), 256),
        hkdf(dhKey, salt, concat(enc.encode('confirm-i|'), transcriptBytes), 256),
    ]);

    const c2s = await subtle.importKey('raw', asArrayBuffer(c2sBits), AES, false, ['encrypt', 'decrypt']);
    const s2c = await subtle.importKey('raw', asArrayBuffer(s2cBits), AES, false, ['encrypt', 'decrypt']);
    return { c2s, s2c, confirmResponder: cr, confirmInitiator: ci };
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function nonceFromCounter(counter: bigint): Uint8Array {
    const nonce = new Uint8Array(12);
    const view = new DataView(nonce.buffer);
    view.setBigUint64(4, counter); // bytes 0-3 stay zero
    return nonce;
}

/** Frame layout: nonce(12) || ciphertext || GCM tag(16). */
const FRAME_MIN = 12 + 16;

/**
 * How far behind the newest accepted frame a late one may still arrive (a
 * DTLS/IPsec-style sliding window). Senders number frames 0, 1, 2… per
 * direction; desktops before 0.4.40 sealed concurrently and could send a
 * few out of order, so receivers take reordering inside the window.
 */
export const REPLAY_WINDOW = 1024;

/**
 * Which counters one receive direction accepted. A counter accepted before,
 * or older than the window, is a replay; gaps (frames lost on the way) pass.
 */
export class ReplayWindow {
    /** One past the newest accepted counter. */
    private next = 0n;
    /** Bit c % REPLAY_WINDOW for each accepted c in [next - REPLAY_WINDOW, next). */
    private seen = new Uint32Array(REPLAY_WINDOW / 32);

    fresh(c: bigint): boolean {
        if (c >= this.next) return true;
        if (this.next - c > BigInt(REPLAY_WINDOW)) return false;
        const i = Number(c % BigInt(REPLAY_WINDOW));
        return (this.seen[i >>> 5] & (1 << (i & 31))) === 0;
    }

    /** Record `c`, which passed `fresh` and authenticated. */
    accept(c: bigint): void {
        if (c >= this.next) {
            const skipped = c - this.next;
            if (skipped >= BigInt(REPLAY_WINDOW)) {
                this.seen.fill(0);
            } else {
                // The skipped counters' slots stand for them now, not for the ones a window ago.
                let i = Number(this.next % BigInt(REPLAY_WINDOW));
                for (let n = Number(skipped); n > 0; n--) {
                    this.seen[i >>> 5] &= ~(1 << (i & 31));
                    i = (i + 1) % REPLAY_WINDOW;
                }
            }
            this.next = c + 1n;
        }
        const i = Number(c % BigInt(REPLAY_WINDOW));
        this.seen[i >>> 5] |= 1 << (i & 31);
    }
}

/**
 * A one-directional AEAD stream. Each direction uses its own AES-GCM key and a
 * strictly increasing counter as the nonce, so nonces are never reused. The
 * receiving side keeps a replay window; a stream lives for one handshake, so
 * new keys always come with a new window.
 */
export class AeadStream {
    private counter = 0n;
    private window = new ReplayWindow();

    constructor(private readonly key: CryptoKey) {}

    /** Callers must send frames in the order they were sealed (E2ESession chains them). */
    async seal(plaintext: Uint8Array): Promise<Uint8Array> {
        const nonce = nonceFromCounter(this.counter++);
        const ct = new Uint8Array(await subtle.encrypt({ name: AES, iv: asArrayBuffer(nonce) }, this.key, asArrayBuffer(plaintext)));
        return concat(nonce, ct);
    }

    /**
     * Decrypt one frame, or `null` for a replay: a frame whose counter was
     * already accepted, or is older than the window. A replay is to be dropped,
     * not to fail the session — that would hand the relay a kill switch.
     */
    async open(frame: Uint8Array): Promise<Uint8Array | null> {
        if (frame.length < FRAME_MIN) throw new Error('E2E frame too short');
        const nonce = frame.subarray(0, 12);
        const counter = frameCounter(frame);
        if (!this.window.fresh(counter)) return null;
        const ct = frame.subarray(12);
        const pt = await subtle.decrypt({ name: AES, iv: asArrayBuffer(nonce) }, this.key, asArrayBuffer(ct));
        // Checked again: another open of the same frame may have finished meanwhile.
        if (!this.window.fresh(counter)) return null;
        this.window.accept(counter);
        return new Uint8Array(pt);
    }
}

/** The counter in a sealed frame's nonce (bytes 4-11, big-endian). */
export function frameCounter(frame: Uint8Array): bigint {
    return new DataView(frame.buffer, frame.byteOffset + 4, 8).getBigUint64(0);
}
