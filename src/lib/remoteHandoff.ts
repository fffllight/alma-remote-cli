export interface RemoteHandoffPairing {
    relayOrigin: string;
    code: string;
}
/** A pairing key grants access to the owner's running host, never a public share. */
export function parseRemoteHandoffPairing(link: string): RemoteHandoffPairing | null {
    try {
        const url = new URL(link.trim());
        if (url.protocol !== 'alma:' || url.hostname !== 'connect' || url.searchParams.get('e2e') !== '1') return null;
        const code = url.searchParams.get('k') || '';
        if (!/^[A-Za-z0-9_-]{43}$/.test(code)) return null;
        const origin = new URL(url.searchParams.get('u') || '');
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
        if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && loopback)) return null;
        if (origin.username || origin.password || origin.search || origin.hash) return null;
        return { relayOrigin: origin.href.replace(/\/+$/, ''), code };
    } catch {
        return null;
    }
}

export function remoteHandoffHash(pairing: RemoteHandoffPairing): string {
    return `connect?${new URLSearchParams({ u: pairing.relayOrigin, k: pairing.code, e2e: '1' })}`;
}
