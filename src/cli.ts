#!/usr/bin/env bun
// alma-remote — minimal headless client for Alma Remote Access.
//
// Builds the same end-to-end encrypted relay tunnel the Alma desktop /
// phone apps use (upstream yetone/alma, shared/lib/relayE2E, MIT — copied
// verbatim into src/lib/) and speaks plain HTTP to the host's Alma API
// through it. No GUI, no local Alma installation needed.
//
// The pairing link is a full-access credential for the host. Safety rules
// enforced here (see README "安全模型"):
//   - The link and its connect code are never printed: every output path
//     (stdout body, probe summary, stderr, error messages) is scrubbed of
//     the exact secret values, and a response body that contains one is
//     refused outright instead of being echoed.
//   - Errors are reported as fixed machine-readable categories, never as
//     raw exception text (native fs errors can embed the file path, and
//     peer-controlled tunnel errors can embed arbitrary text).
//   - The pairing file is loaded through a single file descriptor with
//     symlink / file-type / owner / permission checks; unsafe files are
//     refused, never silently chmod'ed.

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { RelayE2EClient } from './lib/relayE2E/client';
import { parseRemoteHandoffPairing, type RemoteHandoffPairing } from './lib/remoteHandoff';

/** Local mirror of upstream relayE2E's WebSocketCtor (client.ts keeps the
 *  type unexported): the minimal socket surface RelayE2EClient uses. */
interface RelayWebSocketLike {
    binaryType: string;
    readyState: number;
    onopen: ((ev: unknown) => void) | null;
    onmessage: ((ev: { data: unknown }) => void) | null;
    onclose: ((ev: unknown) => void) | null;
    onerror: ((ev: unknown) => void) | null;
    send(data: string | ArrayBufferView | ArrayBuffer): void;
    close(code?: number, reason?: string): void;
}
type RelayWebSocketCtor = new (url: string) => RelayWebSocketLike;

const DEFAULT_LINK_FILE = join(homedir(), '.config', 'alma-remote', 'pairing-link');
const MAX_LINK_FILE_BYTES = 8192;
const MAX_FETCH_BODY_BYTES = 32 * 1024 * 1024;
const MAX_PROBE_BODY_BYTES = 1024 * 1024;
const CONNECT_TIMEOUT_CAP_MS = 20_000;

/** Exit codes: 0 ok (HTTP < 400), 1 host answered HTTP >= 400,
 *  2 local error (usage / pairing / local refusal), 3 tunnel error. */
type Category =
    | 'INVALID_ARGUMENT'
    | 'PAIRING_NOT_FOUND'
    | 'PAIRING_FILE_UNSAFE'
    | 'INVALID_PAIRING'
    | 'SENSITIVE_CONTENT'
    | 'RESPONSE_TOO_LARGE'
    | 'CONNECT_FAILED'
    | 'TUNNEL_CLOSED'
    | 'AUTH_FAILED'
    | 'PAIRING_REPLACED'
    | 'UPSTREAM_ERROR'
    | 'TIMEOUT'
    | 'INVALID_RESPONSE'
    | 'INTERNAL_ERROR';

const LOCAL_CATEGORIES: ReadonlySet<Category> = new Set([
    'INVALID_ARGUMENT',
    'PAIRING_NOT_FOUND',
    'PAIRING_FILE_UNSAFE',
    'INVALID_PAIRING',
    'SENSITIVE_CONTENT',
    'RESPONSE_TOO_LARGE',
    'INTERNAL_ERROR',
]);

class CliError extends Error {
    readonly category: Category;
    constructor(category: Category, message: string) {
        super(message);
        this.category = category;
    }
    get exitCode(): number {
        return LOCAL_CATEGORIES.has(this.category) ? 2 : 3;
    }
}

// ---------------------------------------------------------------------------
// Secret scrubbing. The exact secret values (raw pairing link, connect code)
// are registered as soon as they are known; nothing reaches stdout/stderr
// without passing through scrubText (text) or the byte check (bodies).
// ---------------------------------------------------------------------------

const secrets: string[] = [];

function registerSecret(value: string | undefined): void {
    if (value && value.length >= 8 && !secrets.includes(value)) secrets.push(value);
}

function scrubText(text: string): string {
    let out = text;
    for (const secret of secrets) out = out.split(secret).join('[redacted]');
    // Strip ALL control characters (including \n, \r, \t) so peer-controlled
    // text cannot inject terminal escapes or forge log lines.
    out = out.replace(/[\x00-\x1f\x7f]/g, ' ');
    return out.length > 500 ? out.slice(0, 500) + '…' : out;
}

function bodyContainsSecret(buf: Uint8Array): boolean {
    if (secrets.length === 0) return false;
    const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    return secrets.some(secret => text.includes(secret));
}

// ---------------------------------------------------------------------------
// Argument parsing (strict: unknown options, missing values, wrong arity
// are all INVALID_ARGUMENT; everything is validated before any file or
// network access happens).
// ---------------------------------------------------------------------------

interface Options {
    linkFile?: string;
    directUrl?: string;
    timeoutMs: number;
    headers: Record<string, string>;
    headerNames: string[];
    bodyStdin: boolean;
    command: string;
    args: string[];
}

const USAGE = `usage:
  alma-remote [--link-file PATH] [--direct ws://HOST:PORT/__alma_e2e__] [--timeout MS]
              [--header "Name: value"]... [--body-stdin]
              <probe | fetch METHOD PATH [BODY]>

  probe                 connect the tunnel and GET /api/health on the host
                        (ok:false or status != ok is unhealthy even if app/name is present)
  fetch METHOD PATH     call the host Alma API through the tunnel,
                        e.g. fetch GET /api/health
                             fetch POST /api/threads '{"title":"hi"}'
                        With --body-stdin the request body is read from
                        stdin instead of the BODY argument (GET/HEAD take
                        no body either way).

Pairing link source (first hit wins, no fallback on error):
  --link-file PATH, $ALMA_PAIRING_LINK_FILE, $ALMA_PAIRING_LINK (raw link),
  ${DEFAULT_LINK_FILE}
Link files must be regular files owned by you with mode exactly 0600 (no
special bits); every directory component from the filesystem root to the
parent must be a trusted plain directory with no symlink anywhere on the
path. Anything else is refused. The link and its code are never printed.

Exit codes: 0 = valid HTTP status < 400; 1 = host answered HTTP >= 400;
2 = local error (usage / pairing / local refusal); 3 = tunnel error
(including INVALID_RESPONSE for an invalid host status such as 0, negative
or 1xx). Failures also carry a machine-readable category (see README).`;

function invalidArg(message: string): CliError {
    return new CliError('INVALID_ARGUMENT', message);
}

function parseArgs(argv: string[]): Options {
    // Null-prototype map: a header literally named "__proto__" must be
    // stored as data, not mutate the object's prototype.
    const opts: Options = {
        timeoutMs: 30_000,
        headers: Object.create(null) as Record<string, string>,
        headerNames: [],
        bodyStdin: false,
        command: '',
        args: [],
    };
    const positional: string[] = [];
    let afterTerminator = false;
    const valueFor = (i: number, flag: string): string => {
        const v = argv[i + 1];
        if (v === undefined || (v.startsWith('--') && v !== '--')) {
            throw invalidArg(`${flag} needs a value`);
        }
        return v;
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!afterTerminator && a === '--') {
            afterTerminator = true;
        } else if (!afterTerminator && a === '--link-file') {
            opts.linkFile = valueFor(i, a);
            i++;
        } else if (!afterTerminator && a === '--direct') {
            opts.directUrl = valueFor(i, a);
            i++;
        } else if (!afterTerminator && a === '--timeout') {
            const raw = valueFor(i, a);
            i++;
            const n = Number(raw);
            if (!Number.isInteger(n) || n < 100 || n > 600_000) throw invalidArg('--timeout must be an integer between 100 and 600000 (ms)');
            opts.timeoutMs = n;
        } else if (!afterTerminator && a === '--header') {
            const h = valueFor(i, a);
            i++;
            const idx = h.indexOf(':');
            const name = idx > 0 ? h.slice(0, idx).trim() : '';
            const value = idx > 0 ? h.slice(idx + 1).trim() : '';
            if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || /[\r\n]/.test(value) || value.length > 512) {
                throw invalidArg('--header must be "Name: value" with a valid header name and a single-line value');
            }
            const key = name.toLowerCase();
            if (key in opts.headers) throw invalidArg('duplicate --header option');
            opts.headers[key] = value;
            opts.headerNames.push(name);
        } else if (!afterTerminator && a === '--body-stdin') {
            opts.bodyStdin = true;
        } else if (!afterTerminator && (a === '-h' || a === '--help')) {
            throw new CliError('INVALID_ARGUMENT', '__help__');
        } else if (!afterTerminator && a.startsWith('-') && a !== '-') {
            // The offending token is deliberately NOT echoed: argument errors
            // are printed before any secret is registered for scrubbing, and
            // a caller could pass credential-shaped text as an argument.
            throw invalidArg('unknown option (run with --help for usage)');
        } else {
            positional.push(a);
        }
    }
    opts.command = positional[0] || '';
    opts.args = positional.slice(1);
    if (opts.command !== 'probe' && opts.command !== 'fetch') {
        throw invalidArg('expected command "probe" or "fetch"');
    }
    if (opts.command === 'probe' && opts.args.length > 0) {
        throw invalidArg('probe takes no arguments');
    }
    if (opts.command === 'fetch') {
        if (opts.bodyStdin && opts.args.length !== 2) throw invalidArg('fetch with --body-stdin needs exactly METHOD and PATH');
        if (!opts.bodyStdin && (opts.args.length < 2 || opts.args.length > 3)) throw invalidArg('fetch needs METHOD PATH [BODY]');
        const method = (opts.args[0] || '').toUpperCase();
        if (!/^[A-Z]+$/.test(method)) throw invalidArg('fetch METHOD must be an HTTP method token');
        if (!(opts.args[1] || '').startsWith('/')) throw invalidArg('fetch PATH must be an absolute path starting with /');
        if ((method === 'GET' || method === 'HEAD') && (opts.bodyStdin || opts.args[2] !== undefined)) {
            throw invalidArg(`${method} requests take no body`);
        }
    }
    if (opts.directUrl !== undefined) {
        let url: URL;
        try {
            url = new URL(opts.directUrl);
        } catch {
            throw invalidArg('--direct must be a ws:// or wss:// URL ending in /__alma_e2e__');
        }
        if (
            (url.protocol !== 'ws:' && url.protocol !== 'wss:') ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
            url.pathname !== '/__alma_e2e__'
        ) {
            throw invalidArg('--direct must be a ws:// or wss:// URL ending in /__alma_e2e__ (no credentials, query or fragment)');
        }
    }
    return opts;
}

// ---------------------------------------------------------------------------
// Pairing loading. Priority (first hit wins, an explicit source that fails
// is an error — never a silent fallback to another source/host):
//   --link-file > $ALMA_PAIRING_LINK_FILE > $ALMA_PAIRING_LINK > default file
// ---------------------------------------------------------------------------

/** Every directory component on the pairing file's path must be
 *  trustworthy: a plain directory (no symlink at ANY component, including
 *  intermediate ones), owned by the current user or by root, and unable
 *  to let someone else replace the file (see the sticky-bit rule in the
 *  body). The whole chain from the filesystem root down to the immediate
 *  parent is checked, for files both inside and outside the home
 *  directory; the path is walked component by component with lstat so an
 *  intermediate symlink can never hide behind a following component. */
function assertTrustedParentChain(file: string): void {
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    const gid = typeof process.getgid === 'function' ? process.getgid() : undefined;
    const absolute = isAbsolute(file) ? file : resolve(file);
    const parts = absolute.split(sep);
    // The final non-empty component is the pairing file itself (already
    // lstat-checked by the caller); everything before it is a directory.
    let lastIndex = parts.length - 1;
    while (lastIndex >= 0 && (parts[lastIndex] === '' || parts[lastIndex] === '.')) lastIndex--;
    const checkDir = (dir: string): void => {
        let lst;
        try {
            lst = lstatSync(dir);
        } catch {
            throw new CliError('PAIRING_FILE_UNSAFE', 'a directory on the pairing link path cannot be inspected');
        }
        if (lst.isSymbolicLink() || !lst.isDirectory()) {
            throw new CliError('PAIRING_FILE_UNSAFE', 'a directory on the pairing link path is not a plain directory');
        }
        if (uid !== undefined && lst.uid !== uid && lst.uid !== 0) {
            throw new CliError('PAIRING_FILE_UNSAFE', 'a directory on the pairing link path is owned by another user');
        }
        // The concrete threat is file REPLACEMENT: someone who can write
        // to the directory could unlink the pairing file and substitute
        // their own link. Write access only widens the trust base when it
        // reaches people outside it, so: world-writable is trusted only
        // with the sticky bit (e.g. /tmp, 1777 — only an entry's owner
        // can replace it), and group-writable only when the group cannot
        // hold outside members: the root group, the current user's own
        // group, or 65534 (the conventional `nogroup`, which has no
        // members by definition).
        const worldWritable = (lst.mode & 0o002) !== 0 && (lst.mode & 0o1000) === 0;
        const groupWritable = (lst.mode & 0o020) !== 0 && lst.gid !== 0 && lst.gid !== gid && lst.gid !== 65534;
        if (worldWritable || groupWritable) {
            throw new CliError('PAIRING_FILE_UNSAFE', 'a directory on the pairing link path is writable by group or others');
        }
    };
    let current: string = sep;
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part === '' || part === '.') continue;
        if (part === '..') {
            current = dirname(current);
            continue;
        }
        if (i === lastIndex) break; // the file itself; handled by readLinkFile
        current = join(current, part);
        checkDir(current);
    }
}

function readLinkFile(file: string): string {
    if (file.startsWith('alma://')) {
        throw invalidArg('the link-file value looks like a pairing link, not a file path; store the link in a 0600 file instead');
    }
    let lst;
    try {
        lst = lstatSync(file);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') throw new CliError('PAIRING_NOT_FOUND', 'pairing link file not found');
        throw new CliError('PAIRING_FILE_UNSAFE', 'pairing link file cannot be inspected');
    }
    if (lst.isSymbolicLink()) {
        throw new CliError('PAIRING_FILE_UNSAFE', 'pairing link file is a symbolic link; use the real file with mode 0600');
    }
    // Type is judged from lstat BEFORE opening, so a FIFO/device/socket can
    // never block us inside open().
    if (!lst.isFile()) {
        throw new CliError('PAIRING_FILE_UNSAFE', 'pairing link path is not a regular file');
    }
    assertTrustedParentChain(file);
    let fd: number;
    try {
        fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') throw new CliError('PAIRING_NOT_FOUND', 'pairing link file not found');
        throw new CliError('PAIRING_FILE_UNSAFE', 'pairing link file cannot be opened safely');
    }
    try {
        const st = fstatSync(fd);
        if (!st.isFile()) throw new CliError('PAIRING_FILE_UNSAFE', 'pairing link path is not a regular file');
        const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
        if (uid !== undefined && st.uid !== uid) {
            throw new CliError('PAIRING_FILE_UNSAFE', 'pairing link file is not owned by the current user');
        }
        if (st.size < 1 || st.size > MAX_LINK_FILE_BYTES) {
            throw new CliError('PAIRING_FILE_UNSAFE', 'pairing link file has an unexpected size');
        }
        // Permissions must be EXACTLY 0600 (README and --help promise this):
        // 0400/0700 are refused just like 0644, and special bits (setuid,
        // setgid, sticky) are refused too — compare the full 12-bit mode.
        if ((st.mode & 0o7777) !== 0o600) {
            throw new CliError(
                'PAIRING_FILE_UNSAFE',
                'pairing link file permissions must be exactly 0600 (chmod 600); if it was ever readable by others, re-pair instead'
            );
        }
        // Bounded read on the same fd: the fstat size is a hint, not the
        // limit — never read more than MAX_LINK_FILE_BYTES + 1 bytes.
        const buffer = Buffer.alloc(MAX_LINK_FILE_BYTES + 1);
        let total = 0;
        for (;;) {
            const n = readSync(fd, buffer, total, buffer.length - total, null);
            if (n === 0) break;
            total += n;
            if (total > MAX_LINK_FILE_BYTES) {
                throw new CliError('PAIRING_FILE_UNSAFE', 'pairing link file has an unexpected size');
            }
        }
        return buffer.subarray(0, total).toString('utf8');
    } finally {
        closeSync(fd);
    }
}

function loadPairing(opts: Options): RemoteHandoffPairing {
    let link: string | undefined;
    // Source selection is by PRESENCE (=== undefined), never truthiness:
    // an explicitly supplied empty value is an error, not a silent fallback
    // to another source (which could silently switch hosts).
    const explicitFile = opts.linkFile !== undefined ? opts.linkFile : process.env.ALMA_PAIRING_LINK_FILE;
    if (explicitFile !== undefined) {
        if (explicitFile === '') {
            throw new CliError('INVALID_ARGUMENT', 'the pairing link file path is empty');
        }
        link = readLinkFile(explicitFile);
    } else if (process.env.ALMA_PAIRING_LINK !== undefined) {
        // Taken verbatim, even when empty: parseRemoteHandoffPairing below
        // rejects it as INVALID_PAIRING instead of falling back.
        link = process.env.ALMA_PAIRING_LINK;
    } else {
        // Default file: only "not found" falls through to the error below.
        try {
            link = readLinkFile(DEFAULT_LINK_FILE);
        } catch (error) {
            if (!(error instanceof CliError) || error.category !== 'PAIRING_NOT_FOUND') throw error;
        }
    }
    if (link === undefined) {
        throw new CliError(
            'PAIRING_NOT_FOUND',
            `no pairing link configured; save it to ${DEFAULT_LINK_FILE} with mode 0600, or set $ALMA_PAIRING_LINK`
        );
    }
    registerSecret(link.trim());
    const pairing = parseRemoteHandoffPairing(link);
    if (!pairing) {
        throw new CliError('INVALID_PAIRING', 'the stored value is not a valid Alma E2E pairing link (alma://connect?u=…&k=…&e2e=1)');
    }
    registerSecret(pairing.code);
    return pairing;
}

// ---------------------------------------------------------------------------
// Proxy selection: the relay connection honours the usual proxy env vars,
// except for loopback relays and hosts matched by NO_PROXY.
// ---------------------------------------------------------------------------

function proxyFor(relayOrigin: string, directUrl?: string): string | undefined {
    if (directUrl) return undefined;
    const proxy =
        process.env.https_proxy ||
        process.env.HTTPS_PROXY ||
        process.env.http_proxy ||
        process.env.HTTP_PROXY ||
        process.env.all_proxy ||
        process.env.ALL_PROXY;
    if (!proxy) return undefined;
    let host = '';
    try {
        host = new URL(relayOrigin).hostname.toLowerCase();
    } catch {
        return proxy;
    }
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return undefined;
    const noProxy = process.env.no_proxy || process.env.NO_PROXY || '';
    for (const rawEntry of noProxy.split(',')) {
        let entry = rawEntry.trim().toLowerCase();
        if (!entry) continue;
        if (entry === '*') return undefined;
        // Tolerate the common "host:port" and "*.domain" spellings.
        // (Full NO_PROXY grammar — CIDR ranges, per-port host matching —
        // is intentionally not implemented; see README.)
        const portMatch = /^([^:]+):\d+$/.exec(entry);
        if (portMatch) entry = portMatch[1];
        if (entry.startsWith('*.')) entry = entry.slice(1);
        const suffix = entry.startsWith('.') ? entry.slice(1) : entry;
        if (host === suffix || host.endsWith('.' + suffix)) return undefined;
    }
    return proxy;
}

// ---------------------------------------------------------------------------
// Error classification for upstream/tunnel failures. Peer-controlled text is
// only ever surfaced scrubbed and capped; the category is the contract.
// ---------------------------------------------------------------------------

function classifyError(error: unknown): CliError {
    if (error instanceof CliError) return error;
    const name = error instanceof Error ? error.name : '';
    const message = error instanceof Error ? error.message : String(error);
    if (name === 'TimeoutError' || name === 'AbortError' || /timed out|timeout/i.test(message)) {
        return new CliError('TIMEOUT', 'the request timed out');
    }
    if (message.includes('Handshake authentication failed')) {
        return new CliError('AUTH_FAILED', 'handshake authentication failed (wrong code or man-in-the-middle)');
    }
    if (message.includes('Invalid HTTP status')) {
        return new CliError('INVALID_RESPONSE', 'the host sent an invalid HTTP status');
    }
    if (message.includes('pairing code was changed') || message.includes('pairing-replaced')) {
        return new CliError('PAIRING_REPLACED', "the host's pairing code was changed; pair again");
    }
    if (message.includes('Failed to open relay tunnel')) {
        return new CliError('CONNECT_FAILED', 'failed to open the relay tunnel (no HTTP status was received; the cause is not necessarily a host that is offline)');
    }
    if (
        message.includes('Relay tunnel closed') ||
        message.includes('E2E tunnel not connected') ||
        message.includes('E2E session failed') ||
        message.includes('Client disconnected')
    ) {
        return new CliError('TUNNEL_CLOSED', 'the relay tunnel closed unexpectedly');
    }
    // Unknown failures surface ONLY the safe category. The raw message is
    // peer/runtime-controlled text and is never spliced into our output,
    // not even scrubbed: scrubbing is exact-value based and cannot prove
    // an arbitrary message is credential-free.
    return new CliError('UPSTREAM_ERROR', 'tunnel request failed');
}

// ---------------------------------------------------------------------------

function emitFetchStatus(status: Record<string, unknown>): void {
    console.error(`alma-remote-status: ${JSON.stringify(status)}`);
}

async function readBodyCapped(res: Response, cap: number): Promise<Uint8Array> {
    const body = res.body as ReadableStream<Uint8Array> | null;
    if (!body || typeof body.getReader !== 'function') {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > cap) throw new CliError('RESPONSE_TOO_LARGE', `response body exceeds ${cap} bytes`);
        return buf;
    }
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
            total += value.byteLength;
            if (total > cap) {
                await reader.cancel().catch(() => undefined);
                throw new CliError('RESPONSE_TOO_LARGE', `response body exceeds ${cap} bytes`);
            }
            chunks.push(value);
        }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

function probeHostDetail(buf: Uint8Array): Record<string, unknown> | null {
    try {
        const parsed: unknown = JSON.parse(new TextDecoder().decode(buf));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const record = parsed as Record<string, unknown>;
        const detail: Record<string, unknown> = {};
        for (const key of ['ok', 'status', 'name', 'app', 'version', 'goVersion']) {
            const value = record[key];
            if (typeof value === 'string') detail[key] = scrubText(value).slice(0, 100);
            else if (typeof value === 'number' || typeof value === 'boolean') detail[key] = value;
        }
        return detail;
    } catch {
        return null;
    }
}

/** Best-effort command identification for the argument-error path (where
 *  parseArgs itself failed): walk argv like the parser does — skipping the
 *  values of known options — and return the first positional token. Never
 *  a substring/includes match over the whole argv: an option value or a
 *  request body that happens to read "probe" must not reroute errors. */
function detectCommand(argv: string[]): string {
    const valueFlags = new Set(['--link-file', '--direct', '--timeout', '--header']);
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--') return argv[i + 1] || '';
        if (valueFlags.has(a)) {
            i++;
            continue;
        }
        if (a.startsWith('-') && a !== '-') continue;
        return a;
    }
    return '';
}

async function main(): Promise<number> {
    const argv = process.argv.slice(2);
    const wantsProbe = detectCommand(argv) === 'probe';
    let opts: Options;
    try {
        opts = parseArgs(argv);
    } catch (error) {
        if (error instanceof CliError && error.message === '__help__') {
            console.log(USAGE);
            return 0;
        }
        const ce = error instanceof CliError ? error : new CliError('INTERNAL_ERROR', 'unexpected internal error');
        if (wantsProbe) {
            console.log(JSON.stringify({ ok: false, category: ce.category, error: scrubText(ce.message) }));
        } else {
            console.error(`alma-remote: [${ce.category}] ${scrubText(ce.message)}`);
            if (detectCommand(argv) === 'fetch') emitFetchStatus({ kind: 'error', category: ce.category });
        }
        return ce.exitCode;
    }

    const via = opts.directUrl ? 'direct' : 'relay';
    let relayHost: string | null = null;
    try {
        const pairing = loadPairing(opts);
        relayHost = new URL(pairing.relayOrigin).host;

        let method = 'GET';
        let path = '/api/health';
        let body: string | undefined;
        if (opts.command === 'fetch') {
            method = (opts.args[0] || '').toUpperCase();
            path = opts.args[1] || '';
            body = opts.bodyStdin ? readFileSync(0, 'utf8') : opts.args[2];
            if (body === '') body = undefined;
        }

        const headers: Record<string, string> = { ...opts.headers };
        if (body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';

        // This VM reaches the internet through an HTTP(S) proxy from the
        // environment; Bun's WebSocket only traverses it when told to.
        // Relay connections therefore get a proxy-aware WebSocket
        // implementation (loopback and NO_PROXY hosts skip the proxy).
        // M8: two narrow casts remain, both documented here. (1) Bun's
        // non-standard { proxy } WebSocket option is not modelled by the
        // DOM lib types used in this repo (no bun-types dependency), so the
        // super() argument is cast. (2) Upstream does not export its
        // WebSocketCtor/WebSocketLike types, and the DOM WebSocket handler
        // signatures (ev: Event) are not assignable to upstream's
        // (ev: unknown) under strictFunctionTypes — although a real
        // WebSocket satisfies the interface at runtime — so the subclass
        // is cast once to the locally mirrored RelayWebSocketCtor type.
        let webSocketImpl: RelayWebSocketCtor | undefined;
        const proxy = proxyFor(pairing.relayOrigin, opts.directUrl);
        if (proxy) {
            const proxied = class extends WebSocket {
                constructor(url: string) {
                    super(url, { proxy } as unknown as string[]);
                }
            };
            webSocketImpl = proxied as unknown as RelayWebSocketCtor;
        }

        const client = new RelayE2EClient({
            serverUrl: pairing.relayOrigin,
            code: pairing.code,
            directUrl: opts.directUrl,
            connectTimeoutMs: Math.min(opts.timeoutMs, CONNECT_TIMEOUT_CAP_MS),
            WebSocketImpl: webSocketImpl,
        });

        const started = Date.now();
        let responseStatus: number | undefined;
        try {
            // Outbound check (the mirror of the response-side refusal): the
            // holder of the credential must never send it to the host. If
            // the request body, path or a header NAME or value contains the
            // exact pairing link or code, refuse before anything is transmitted.
            const outbound = [body || '', path, ...opts.headerNames, ...Object.values(headers)].join('\n');
            if (secrets.some(secret => outbound.includes(secret))) {
                throw new CliError('SENSITIVE_CONTENT', 'the request contains credential material and was not sent');
            }
            const res = await client.fetch(path, {
                method,
                headers,
                body,
                signal: AbortSignal.timeout(opts.timeoutMs),
            });
            responseStatus = res.status;
            const ms = Date.now() - started;
            if (opts.command === 'probe') {
                // probe means "the target Alma is reachable AND healthy",
                // not merely "some HTTP exchange happened": an oversized or
                // unparseable health body, or one without the expected
                // health fields, is a failure with its own category.
                const relayOut = relayHost === null ? null : scrubText(relayHost);
                if (res.status >= 400) {
                    console.log(JSON.stringify({ ok: false, status: res.status, category: 'HTTP_ERROR', via, relay: relayOut, ms }));
                    return 1;
                }
                let host: Record<string, unknown> | null = null;
                let failure: Category | null = null;
                try {
                    const buf = await readBodyCapped(res, MAX_PROBE_BODY_BYTES);
                    if (bodyContainsSecret(buf)) {
                        throw new CliError('SENSITIVE_CONTENT', 'the health response contained credential material and was not echoed');
                    }
                    host = probeHostDetail(buf);
                } catch (error) {
                    if (error instanceof CliError && error.category === 'RESPONSE_TOO_LARGE') failure = 'RESPONSE_TOO_LARGE';
                    else throw error;
                }
                const explicitlyUnhealthy =
                    host !== null &&
                    (host.ok === false ||
                        (typeof host.status === 'string' && host.status.toLowerCase() !== 'ok') ||
                        (typeof host.status === 'number' && (host.status < 200 || host.status >= 300)));
                const healthy =
                    host !== null &&
                    !explicitlyUnhealthy &&
                    (host.ok === true || host.status === 'ok' || typeof host.app === 'string' || typeof host.name === 'string');
                if (failure === null && !healthy) failure = 'INVALID_RESPONSE';
                console.log(
                    JSON.stringify({
                        ok: failure === null,
                        status: res.status,
                        via,
                        relay: relayOut,
                        ms,
                        host,
                        ...(failure === 'RESPONSE_TOO_LARGE' ? { bodyTooLarge: true } : {}),
                        ...(failure !== null ? { category: failure } : {}),
                    })
                );
                return failure === null ? 0 : 1;
            }
            const buf = await readBodyCapped(res, MAX_FETCH_BODY_BYTES);
            if (bodyContainsSecret(buf)) {
                console.error('alma-remote: response contained credential material and was withheld');
                emitFetchStatus({ kind: 'error', category: 'SENSITIVE_CONTENT', status: res.status, ms });
                return 2;
            }
            console.error(`alma-remote: HTTP ${res.status} (${ms} ms)`);
            emitFetchStatus({ kind: 'http', status: res.status, ms });
            process.stdout.write(buf);
            return res.status < 400 ? 0 : 1;
        } catch (error) {
            const ce = classifyError(error);
            const ms = Date.now() - started;
            if (opts.command === 'probe') {
                console.log(
                    JSON.stringify({
                        ok: false,
                        ...(responseStatus !== undefined ? { status: responseStatus } : {}),
                        category: ce.category,
                        error: scrubText(ce.message),
                        via,
                        relay: relayHost === null ? null : scrubText(relayHost),
                        ms,
                    })
                );
            } else {
                console.error(`alma-remote: [${ce.category}] ${scrubText(ce.message)}`);
                emitFetchStatus({
                    kind: 'error',
                    category: ce.category,
                    ...(responseStatus !== undefined ? { status: responseStatus } : {}),
                    ms,
                });
            }
            return ce.exitCode;
        } finally {
            client.close();
        }
    } catch (error) {
        const ce = error instanceof CliError ? error : new CliError('INTERNAL_ERROR', 'unexpected internal error');
        if (opts.command === 'probe') {
            console.log(JSON.stringify({ ok: false, category: ce.category, error: scrubText(ce.message), via, relay: relayHost === null ? null : scrubText(relayHost) }));
        } else {
            console.error(`alma-remote: [${ce.category}] ${scrubText(ce.message)}`);
            emitFetchStatus({ kind: 'error', category: ce.category });
        }
        return ce.exitCode;
    }
}

main()
    .then(code => {
        process.exitCode = code;
    })
    .catch(() => {
        // Last-resort guard: never leak a raw exception (it could carry the
        // pairing file path or peer-controlled text).
        console.error('alma-remote: [INTERNAL_ERROR] unexpected internal error');
        process.exitCode = 2;
    });
