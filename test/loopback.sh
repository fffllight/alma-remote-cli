#!/usr/bin/env bash
# Loopback end-to-end test: fake host (upstream responder session) on
# 127.0.0.1, alma-remote CLI dialing it via the LAN-direct tunnel URL.
# A fresh random code is generated per run; nothing leaves this machine.
set -u
cd "$(dirname "$0")/.."

CODE=$(bun -e 'const b=new Uint8Array(32);crypto.getRandomValues(b);console.log(Buffer.from(b).toString("base64url"))')
LINK_FILE=$(mktemp /tmp/alma-remote-link.XXXXXX)
chmod 600 "$LINK_FILE"
printf 'alma://connect?u=https://relay.example.com&k=%s&e2e=1' "$CODE" >"$LINK_FILE"

FAKE_CODE=$CODE bun run test/fake-host.ts 0 > /tmp/alma-fake-host.out 2>/tmp/alma-fake-host.err &
HOST_PID=$!
trap 'kill $HOST_PID 2>/dev/null; rm -f "$LINK_FILE"' EXIT

for _ in $(seq 1 50); do grep -q '^READY ' /tmp/alma-fake-host.out && break; sleep 0.1; done
PORT=$(sed -n 's/^READY //p' /tmp/alma-fake-host.out | head -1)
echo "fake host on 127.0.0.1:$PORT"
DIRECT="ws://127.0.0.1:$PORT/__alma_e2e__"

echo "--- probe ---"
bun run src/cli.ts --link-file "$LINK_FILE" --direct "$DIRECT" probe
echo "probe exit=$?"

echo "--- fetch GET /api/health ---"
bun run src/cli.ts --link-file "$LINK_FILE" --direct "$DIRECT" fetch GET /api/health
echo "fetch exit=$?"

echo "--- fetch POST /api/echo ---"
bun run src/cli.ts --link-file "$LINK_FILE" --direct "$DIRECT" fetch POST /api/echo '{"hello":"world"}'
echo "fetch exit=$?"

echo "--- fetch GET /nope (expect HTTP 404, exit 1) ---"
bun run src/cli.ts --link-file "$LINK_FILE" --direct "$DIRECT" fetch GET /nope
echo "fetch exit=$?"

echo "--- wrong code (expect handshake auth failure, category AUTH_FAILED, exit 3) ---"
BAD_FILE=$(mktemp /tmp/alma-remote-badlink.XXXXXX)
chmod 600 "$BAD_FILE"
BADCODE=$(bun -e 'const b=new Uint8Array(32);crypto.getRandomValues(b);console.log(Buffer.from(b).toString("base64url"))')
printf 'alma://connect?u=https://relay.example.com&k=%s&e2e=1' "$BADCODE" >"$BAD_FILE"
bun run src/cli.ts --link-file "$BAD_FILE" --direct "$DIRECT" --timeout 8000 probe
echo "probe exit=$?"
rm -f "$BAD_FILE"
