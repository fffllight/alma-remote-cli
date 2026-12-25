#!/usr/bin/env bash
# Three-party loopback: alma-remote CLI -> upstream alma-relay (v1.9.0,
# Node edition, running locally) -> fake agent host (E2E responder).
# Proves the relay path end to end with the real relay code, no external
# network. Expects the relay checkout at $ALMA_RELAY_DIR (default
# /tmp/alma-relay-test/alma-relay-1.9.0) with `npm install` done there.
set -u
cd "$(dirname "$0")/.."
RELAY_DIR=${ALMA_RELAY_DIR:-/tmp/alma-relay-test/alma-relay-1.9.0}
RELAY_PORT=${RELAY_PORT:-18787}
ORIGIN="http://127.0.0.1:$RELAY_PORT"

CODE=$(bun -e 'const b=new Uint8Array(32);crypto.getRandomValues(b);console.log(Buffer.from(b).toString("base64url"))')
LINK_FILE=$(mktemp /tmp/alma-remote-link.XXXXXX)
chmod 600 "$LINK_FILE"
printf 'alma://connect?u=%s&k=%s&e2e=1' "$ORIGIN" "$CODE" >"$LINK_FILE"

PORT=$RELAY_PORT node "$RELAY_DIR/index.mjs" > /tmp/alma-relay.out 2>&1 &
RELAY_PID=$!
trap 'kill $RELAY_PID 2>/dev/null; rm -f "$LINK_FILE"' EXIT
for _ in $(seq 1 100); do curl -s -o /dev/null "http://127.0.0.1:$RELAY_PORT/healthz" && break; sleep 0.1; done

FAKE_CODE=$CODE bun run test/fake-agent-host.ts "ws://127.0.0.1:$RELAY_PORT" > /tmp/alma-agent.out 2>/tmp/alma-agent.err &
AGENT_PID=$!
trap 'kill $RELAY_PID $AGENT_PID 2>/dev/null; rm -f "$LINK_FILE"' EXIT

for _ in $(seq 1 100); do grep -q '^REGISTERED' /tmp/alma-agent.out && break; sleep 0.1; done
grep -q '^REGISTERED' /tmp/alma-agent.out || { echo "agent failed to register"; cat /tmp/alma-agent.err; cat /tmp/alma-relay.out; exit 1; }
echo "relay on $ORIGIN, fake host registered"

echo "--- probe (via relay) ---"
bun run src/cli.ts --link-file "$LINK_FILE" probe
echo "probe exit=$?"

echo "--- fetch POST /api/echo (via relay) ---"
bun run src/cli.ts --link-file "$LINK_FILE" fetch POST /api/echo '{"through":"relay"}'
echo "fetch exit=$?"
