#!/usr/bin/env bash
# Credential-safety regression tests for the alma-remote CLI.
#
# Uses an obviously fake pairing code ("FAKE" repeated — a test value, not
# a real credential) and asserts that:
#   - the fake code / link never appears on stdout or stderr in any path;
#   - pairing source priority matches the help text;
#   - unsafe pairing files (symlink, loose permissions) are refused;
#   - argument errors are strict and probe always prints one JSON line;
#   - a host response containing the credential is withheld, not echoed;
#   - request bodies can be supplied on stdin instead of argv.
#
# Everything runs against a loopback fake host; nothing leaves this machine.
set -u
cd "$(dirname "$0")/.."

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok - $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL - $1"; }
check() { # check <name> <condition...>
    local name="$1"; shift
    if "$@"; then ok "$name"; else bad "$name"; fi
}

TMP=$(mktemp -d /tmp/alma-cli-sec.XXXXXX)
trap 'rm -rf "$TMP"; kill $HOST_PID 2>/dev/null' EXIT

# 43-char base64url, obviously fake test value.
FAKE_CODE=$(printf 'FAKE%.0s' $(seq 1 10))FAK
[ ${#FAKE_CODE} -eq 43 ] || { echo "test bug: fake code length ${#FAKE_CODE}"; exit 2; }
LINK_A="alma://connect?u=https://relay-a.example&k=${FAKE_CODE}&e2e=1"
OTHER_CODE=$(printf 'OTHR%.0s' $(seq 1 10))OTH
LINK_B="alma://connect?u=https://relay-b.example&k=${OTHER_CODE}&e2e=1"

mk_link_file() { # mk_link_file <path> <link> <mode>
    printf '%s' "$2" >"$1"
    chmod "$3" "$1"
}

run_cli() { # run_cli <outfile> <args...> ; echoes exit code
    local out="$1"; shift
    bun run src/cli.ts "$@" >"$out" 2>"$out.err"
    echo $?
}

assert_no_secret() { # assert_no_secret <name> <file...>
    local name="$1"; shift
    if grep -q -e "$FAKE_CODE" -e "$OTHER_CODE" -e 'alma://connect' "$@" 2>/dev/null; then
        bad "$name (secret leaked)"
    else
        ok "$name"
    fi
}

# --- pairing source priority ------------------------------------------------

mk_link_file "$TMP/default-link" "$LINK_A" 600
mk_link_file "$TMP/env-file-link" "$LINK_B" 600

# env raw link beats the default file (help-text priority)
OUT=$TMP/o1
EXIT=$(ALMA_PAIRING_LINK="$LINK_B" run_cli "$OUT" --link-file "$TMP/default-link" probe)
# explicit --link-file wins over env: relay must be relay-a
check "explicit --link-file beats env link" grep -q 'relay-a.example' "$OUT"
assert_no_secret "priority probe output is secret-free" "$OUT" "$OUT.err"

OUT=$TMP/o2
EXIT=$(HOME="$TMP/nohome" ALMA_PAIRING_LINK="$LINK_B" run_cli "$OUT" probe)
check "env raw link used when no file source" grep -q 'relay-b.example' "$OUT"
assert_no_secret "env-link probe output is secret-free" "$OUT" "$OUT.err"

OUT=$TMP/o3
EXIT=$(ALMA_PAIRING_LINK_FILE="$TMP/env-file-link" ALMA_PAIRING_LINK="$LINK_A" run_cli "$OUT" probe)
check "link-file env beats raw env link" grep -q 'relay-b.example' "$OUT"

# explicit source that fails must not fall back to another source
OUT=$TMP/o4
EXIT=$(ALMA_PAIRING_LINK="$LINK_B" run_cli "$OUT" --link-file "$TMP/does-not-exist" probe)
check "missing explicit file exits 2" test "$EXIT" -eq 2
check "missing explicit file category" grep -q 'PAIRING_NOT_FOUND' "$OUT"
check "no fallback to env link" bash -c "! grep -q 'relay-b.example' '$OUT'"

# --- explicit EMPTY sources are errors, never a silent fallback (B5) --------

OUT=$TMP/o4a
EXIT=$(ALMA_PAIRING_LINK="$LINK_B" run_cli "$OUT" --link-file '' probe)
check "empty --link-file exits 2" test "$EXIT" -eq 2
check "empty --link-file does not fall back" bash -c "! grep -q 'relay-b.example' '$OUT'"

OUT=$TMP/o4b
EXIT=$(ALMA_PAIRING_LINK_FILE='' ALMA_PAIRING_LINK="$LINK_B" run_cli "$OUT" probe)
check "empty ALMA_PAIRING_LINK_FILE exits 2" test "$EXIT" -eq 2
check "empty ALMA_PAIRING_LINK_FILE does not fall back" bash -c "! grep -q 'relay-b.example' '$OUT'"

# a real HOME with a default file in place
mkdir -p "$TMP/home2/.config/alma-remote"
mk_link_file "$TMP/home2/.config/alma-remote/pairing-link" "$LINK_A" 600

# empty raw env link must not fall back to the existing default file
OUT=$TMP/o4c
EXIT=$(HOME="$TMP/home2" ALMA_PAIRING_LINK='' run_cli "$OUT" probe)
check "empty ALMA_PAIRING_LINK exits 2" test "$EXIT" -eq 2
check "empty ALMA_PAIRING_LINK is INVALID_PAIRING" grep -q 'INVALID_PAIRING' "$OUT"
check "empty ALMA_PAIRING_LINK does not fall back to default file" bash -c "! grep -q 'relay-a.example' '$OUT'"

# core B5 scenario: default file AND env link both present — env wins
OUT=$TMP/o4d
EXIT=$(HOME="$TMP/home2" ALMA_PAIRING_LINK="$LINK_B" run_cli "$OUT" probe)
check "env link beats existing default file" grep -q 'relay-b.example' "$OUT"
assert_no_secret "dual-source probe output is secret-free" "$OUT" "$OUT.err"

# --- pairing file safety -----------------------------------------------------

ln -s "$TMP/default-link" "$TMP/symlink-link"
OUT=$TMP/o5
EXIT=$(run_cli "$OUT" --link-file "$TMP/symlink-link" probe)
check "symlink pairing file refused (exit 2)" test "$EXIT" -eq 2
check "symlink category PAIRING_FILE_UNSAFE" grep -q 'PAIRING_FILE_UNSAFE' "$OUT"
assert_no_secret "symlink refusal is secret-free" "$OUT" "$OUT.err"

mk_link_file "$TMP/loose-link" "$LINK_A" 644
OUT=$TMP/o6
EXIT=$(run_cli "$OUT" --link-file "$TMP/loose-link" probe)
check "0644 pairing file refused (exit 2)" test "$EXIT" -eq 2
check "loose-permissions category" grep -q 'PAIRING_FILE_UNSAFE' "$OUT"
check "loose file was NOT chmod'ed by the CLI" bash -c "test \$(stat -c %a '$TMP/loose-link') = 644"
assert_no_secret "loose-permissions refusal is secret-free" "$OUT" "$OUT.err"

# a value that is a link, not a path
OUT=$TMP/o7
EXIT=$(run_cli "$OUT" --link-file "$LINK_A" probe)
check "link-as-path refused (exit 2)" test "$EXIT" -eq 2
assert_no_secret "link-as-path refusal is secret-free" "$OUT" "$OUT.err"

# permissions must be EXACTLY 0600: 0400 and 0700 are refused too (B4/M1)
mk_link_file "$TMP/ro-link" "$LINK_A" 400
OUT=$TMP/o6a
EXIT=$(run_cli "$OUT" --link-file "$TMP/ro-link" probe)
check "0400 pairing file refused (exit 2)" test "$EXIT" -eq 2
check "0400 category PAIRING_FILE_UNSAFE" grep -q 'PAIRING_FILE_UNSAFE' "$OUT"

mk_link_file "$TMP/rwx-link" "$LINK_A" 700
OUT=$TMP/o6b
EXIT=$(run_cli "$OUT" --link-file "$TMP/rwx-link" probe)
check "0700 pairing file refused (exit 2)" test "$EXIT" -eq 2
check "0700 category PAIRING_FILE_UNSAFE" grep -q 'PAIRING_FILE_UNSAFE' "$OUT"

# an untrusted parent directory (group/world writable) is refused (B4)
mkdir "$TMP/baddir"
chmod 777 "$TMP/baddir"
mk_link_file "$TMP/baddir/link" "$LINK_A" 600
OUT=$TMP/o6c
EXIT=$(run_cli "$OUT" --link-file "$TMP/baddir/link" probe)
check "world-writable parent dir refused (exit 2)" test "$EXIT" -eq 2
check "parent dir category PAIRING_FILE_UNSAFE" grep -q 'PAIRING_FILE_UNSAFE' "$OUT"
assert_no_secret "parent dir refusal is secret-free" "$OUT" "$OUT.err"

# a FIFO is refused by lstat type check, without blocking in open() (B4)
mkfifo "$TMP/fifo-link"
OUT=$TMP/o6d
timeout 10 bun run src/cli.ts --link-file "$TMP/fifo-link" probe >"$OUT" 2>"$OUT.err"
EXIT=$?
check "FIFO pairing path refused promptly (exit 2)" test "$EXIT" -eq 2
check "FIFO category PAIRING_FILE_UNSAFE" grep -q 'PAIRING_FILE_UNSAFE' "$OUT"

# an untrusted ancestor outside the home (above the immediate parent) is refused
mkdir -p "$TMP/loose-anc/private"
chmod 777 "$TMP/loose-anc"
chmod 700 "$TMP/loose-anc/private"
mk_link_file "$TMP/loose-anc/private/link" "$LINK_A" 600
OUT=$TMP/o6e
EXIT=$(run_cli "$OUT" --link-file "$TMP/loose-anc/private/link" probe)
check "untrusted outside-home ancestor refused (exit 2)" test "$EXIT" -eq 2
check "untrusted outside-home ancestor category" grep -q 'PAIRING_FILE_UNSAFE' "$OUT"
assert_no_secret "untrusted ancestor refusal is secret-free" "$OUT" "$OUT.err"

# an intermediate symlink component is refused even when the final file is regular
mkdir -p "$TMP/realpriv/sub"
chmod 700 "$TMP/realpriv" "$TMP/realpriv/sub"
mk_link_file "$TMP/realpriv/sub/link" "$LINK_A" 600
ln -s "$TMP/realpriv" "$TMP/linkalias"
OUT=$TMP/o6f
EXIT=$(run_cli "$OUT" --link-file "$TMP/linkalias/sub/link" probe)
check "intermediate symlink refused (exit 2)" test "$EXIT" -eq 2
check "intermediate symlink category" grep -q 'PAIRING_FILE_UNSAFE' "$OUT"
assert_no_secret "intermediate symlink refusal is secret-free" "$OUT" "$OUT.err"

# special permission bits on the pairing file are refused (mode is not exactly 0600)
mk_link_file "$TMP/special-link" "$LINK_A" 4600
OUT=$TMP/o6g
EXIT=$(run_cli "$OUT" --link-file "$TMP/special-link" probe)
check "special permission bits refused (exit 2)" test "$EXIT" -eq 2
check "special permission bits category" grep -q 'PAIRING_FILE_UNSAFE' "$OUT"
assert_no_secret "special permission refusal is secret-free" "$OUT" "$OUT.err"

# --- argument strictness ------------------------------------------------------

OUT=$TMP/o8
EXIT=$(run_cli "$OUT" --link-file)
check "missing option value exits 2" test "$EXIT" -eq 2

OUT=$TMP/o9
EXIT=$(run_cli "$OUT" --bogus fetch GET /api/health)
check "unknown option exits 2" test "$EXIT" -eq 2
check "unknown option fetch emits status line" grep -q '"category":"INVALID_ARGUMENT"' "$OUT.err"

# credential-shaped header NAME in a duplicate --header error must not echo
OUT=$TMP/o9a
EXIT=$(run_cli "$OUT" --header "$FAKE_CODE: x" --header "$FAKE_CODE: y" fetch GET /api/health)
check "duplicate header with credential name exits 2" test "$EXIT" -eq 2
assert_no_secret "duplicate header error is secret-free" "$OUT" "$OUT.err"

OUT=$TMP/o10
EXIT=$(run_cli "$OUT" fetch GET /api/health extra1 extra2)
check "fetch extra args exit 2" test "$EXIT" -eq 2

OUT=$TMP/o11
EXIT=$(run_cli "$OUT" fetch GET /api/health '{"x":1}')
check "GET with body exits 2" test "$EXIT" -eq 2

OUT=$TMP/o12
EXIT=$(run_cli "$OUT" --direct http://127.0.0.1:1/__alma_e2e__ probe)
check "non-ws --direct exits 2" test "$EXIT" -eq 2

OUT=$TMP/o13
EXIT=$(run_cli "$OUT" --direct ws://127.0.0.1:1/wrongpath probe)
check "wrong-path --direct exits 2" test "$EXIT" -eq 2

OUT=$TMP/o14
EXIT=$(run_cli "$OUT" --help)
check "--help exits 0" test "$EXIT" -eq 0
check "--help prints usage to stdout" grep -q '^usage:' "$OUT"

OUT=$TMP/o15
EXIT=$(run_cli "$OUT" --timeout 5 probe)
check "probe on pairing/arg failure prints one JSON line" bash -c "test \$(grep -c . '$OUT') -eq 1 && grep -q '\"ok\":false' '$OUT'"

# N1: a body token that reads "probe" must not reroute a fetch parse error
# into probe-style JSON on stdout; the command is positional, not includes()
OUT=$TMP/o15a
EXIT=$(run_cli "$OUT" fetch GET /api/health probe)
check "fetch parse error with 'probe' body exits 2" test "$EXIT" -eq 2
check "fetch parse error keeps stdout empty" test ! -s "$OUT"
check "fetch parse error emits status line" grep -q '"category":"INVALID_ARGUMENT"' "$OUT.err"

# --- loopback behaviour with the fake host ------------------------------------

FAKE_CODE=$FAKE_CODE bun run test/fake-host.ts 0 >"$TMP/host.out" 2>"$TMP/host.err" &
HOST_PID=$!
for _ in $(seq 1 50); do grep -q '^READY ' "$TMP/host.out" && break; sleep 0.1; done
PORT=$(sed -n 's/^READY //p' "$TMP/host.out" | head -1)
DIRECT="ws://127.0.0.1:$PORT/__alma_e2e__"
mk_link_file "$TMP/good-link" "$LINK_A" 600

OUT=$TMP/o16
EXIT=$(run_cli "$OUT" --link-file "$TMP/good-link" --direct "$DIRECT" probe)
check "loopback probe exits 0" test "$EXIT" -eq 0
check "loopback probe ok" grep -q '"ok":true' "$OUT"
check "probe host detail is whitelisted" grep -q '"app":"alma-fake-host"' "$OUT"
assert_no_secret "loopback probe is secret-free" "$OUT" "$OUT.err"

# credential in a request header NAME is refused before sending and not echoed
OUT=$TMP/o16a
EXIT=$(run_cli "$OUT" --link-file "$TMP/good-link" --direct "$DIRECT" --header "$FAKE_CODE: value" fetch GET /api/health)
check "credential header name refused (exit 2)" test "$EXIT" -eq 2
check "credential header name category SENSITIVE_CONTENT" grep -q 'SENSITIVE_CONTENT' "$OUT.err"
assert_no_secret "credential header name refusal is secret-free" "$OUT" "$OUT.err"

# wrong code: handshake failure is classified and secret-free
mk_link_file "$TMP/bad-link" "$LINK_B" 600
OUT=$TMP/o17
EXIT=$(run_cli "$OUT" --link-file "$TMP/bad-link" --direct "$DIRECT" --timeout 8000 probe)
check "wrong code exits 3" test "$EXIT" -eq 3
check "wrong code category AUTH_FAILED" grep -q 'AUTH_FAILED' "$OUT"
assert_no_secret "auth failure output is secret-free" "$OUT" "$OUT.err"

# response containing the credential must be withheld (echo endpoint reflects
# the request body, so sending the code makes the response contain it)
OUT=$TMP/o18
EXIT=$(run_cli "$OUT" --link-file "$TMP/good-link" --direct "$DIRECT" fetch POST /api/echo "$FAKE_CODE")
check "credential-bearing response withheld (exit 2)" test "$EXIT" -eq 2
check "withheld category SENSITIVE_CONTENT" grep -q 'SENSITIVE_CONTENT' "$OUT.err"
assert_no_secret "withheld response is secret-free" "$OUT" "$OUT.err"

# normal echo still works, byte-for-byte (no appended newline)
OUT=$TMP/o19
EXIT=$(run_cli "$OUT" --link-file "$TMP/good-link" --direct "$DIRECT" fetch POST /api/echo '{"hello":"world"}')
check "echo exits 0" test "$EXIT" -eq 0
check "echo body round-trips" grep -q '"body":"{\\"hello\\":\\"world\\"}"' "$OUT"
check "status line is structured" grep -q '^alma-remote-status: {"kind":"http","status":200' "$OUT.err"

# body via stdin
OUT=$TMP/o20
printf '{"via":"stdin"}' | bun run src/cli.ts --link-file "$TMP/good-link" --direct "$DIRECT" fetch POST /api/echo --body-stdin >"$OUT" 2>"$OUT.err"
EXIT=$?
check "stdin body exits 0" test "$EXIT" -eq 0
check "stdin body round-trips" grep -q 'via' "$OUT"

# HTTP error keeps exit 1 and structured status
OUT=$TMP/o21
EXIT=$(run_cli "$OUT" --link-file "$TMP/good-link" --direct "$DIRECT" fetch GET /nope)
check "HTTP 404 exits 1" test "$EXIT" -eq 1
check "HTTP 404 status line" grep -q '"kind":"http","status":404' "$OUT.err"

# a response that itself contains the credential is withheld (B3): the fake
# host's /api/leak reflects the code without any request-side involvement
OUT=$TMP/o22
EXIT=$(run_cli "$OUT" --link-file "$TMP/good-link" --direct "$DIRECT" fetch GET /api/leak)
check "leaking response withheld (exit 2)" test "$EXIT" -eq 2
check "leaking response category SENSITIVE_CONTENT" grep -q 'SENSITIVE_CONTENT' "$OUT.err"
check "leaking response leaves stdout empty" test ! -s "$OUT"
assert_no_secret "leaking response is secret-free" "$OUT" "$OUT.err"

# probe must not call an oversized health body healthy (N5)
FAKE_CODE=$FAKE_CODE FAKE_HEALTH_MODE=big bun run test/fake-host.ts 0 >"$TMP/host-big.out" 2>"$TMP/host-big.err" &
BIG_PID=$!
for _ in $(seq 1 50); do grep -q '^READY ' "$TMP/host-big.out" && break; sleep 0.1; done
BIGPORT=$(sed -n 's/^READY //p' "$TMP/host-big.out" | head -1)
OUT=$TMP/o23
EXIT=$(run_cli "$OUT" --link-file "$TMP/good-link" --direct "ws://127.0.0.1:$BIGPORT/__alma_e2e__" probe)
kill $BIG_PID 2>/dev/null
check "oversized health body probe exits 1" test "$EXIT" -eq 1
check "oversized health body probe not ok" grep -q '"ok":false' "$OUT"
check "oversized health body category" grep -q 'RESPONSE_TOO_LARGE' "$OUT"

# probe must not call an unrecognisable health body healthy (N5)
FAKE_CODE=$FAKE_CODE FAKE_HEALTH_MODE=bad bun run test/fake-host.ts 0 >"$TMP/host-bad.out" 2>"$TMP/host-bad.err" &
BAD_PID=$!
for _ in $(seq 1 50); do grep -q '^READY ' "$TMP/host-bad.out" && break; sleep 0.1; done
BADPORT=$(sed -n 's/^READY //p' "$TMP/host-bad.out" | head -1)
OUT=$TMP/o24
EXIT=$(run_cli "$OUT" --link-file "$TMP/good-link" --direct "ws://127.0.0.1:$BADPORT/__alma_e2e__" probe)
kill $BAD_PID 2>/dev/null
check "unrecognisable health body probe exits 1" test "$EXIT" -eq 1
check "unrecognisable health body probe not ok" grep -q '"ok":false' "$OUT"
check "unrecognisable health body category" grep -q 'INVALID_RESPONSE' "$OUT"

# probe must not call an explicitly unhealthy host healthy just because an
# app/name field is present (R10)
FAKE_CODE=$FAKE_CODE FAKE_HEALTH_MODE=unhealthy bun run test/fake-host.ts 0 >"$TMP/host-unhealthy.out" 2>"$TMP/host-unhealthy.err" &
UNHEALTHY_PID=$!
for _ in $(seq 1 50); do grep -q '^READY ' "$TMP/host-unhealthy.out" && break; sleep 0.1; done
UNHEALTHY_PORT=$(sed -n 's/^READY //p' "$TMP/host-unhealthy.out" | head -1)
OUT=$TMP/o25
EXIT=$(run_cli "$OUT" --link-file "$TMP/good-link" --direct "ws://127.0.0.1:$UNHEALTHY_PORT/__alma_e2e__" probe)
kill $UNHEALTHY_PID 2>/dev/null
check "explicitly unhealthy probe exits 1" test "$EXIT" -eq 1
check "explicitly unhealthy probe not ok" grep -q '"ok":false' "$OUT"
check "explicitly unhealthy probe keeps app detail" grep -q '"app":"alma-fake-host"' "$OUT"
assert_no_secret "unhealthy probe is secret-free" "$OUT" "$OUT.err"

# invalid host status (0) is never treated as an HTTP success (R4)
OUT=$TMP/o26
EXIT=$(run_cli "$OUT" --link-file "$TMP/good-link" --direct "$DIRECT" fetch GET /api/zero-status)
check "zero status is not a success" test "$EXIT" -ne 0
check "zero status category INVALID_RESPONSE" grep -q '"category":"INVALID_RESPONSE"' "$OUT.err"
check "zero status emits no http status line" bash -c "! grep -q '\"kind\":\"http\"' '$OUT.err'"

# a body read error after the HTTP status keeps that status and category (R9)
OUT=$TMP/o27
EXIT=$(run_cli "$OUT" --link-file "$TMP/good-link" --direct "$DIRECT" fetch GET /api/head-error)
check "head-error fetch fails" test "$EXIT" -ne 0
check "head-error preserves HTTP status 200" grep -q '"status":200' "$OUT.err"
check "head-error preserves error category" grep -q '"category":"UPSTREAM_ERROR"' "$OUT.err"

# a timeout after the HTTP status keeps that status and TIMEOUT category (R9)
OUT=$TMP/o28
EXIT=$(run_cli "$OUT" --link-file "$TMP/good-link" --direct "$DIRECT" --timeout 500 fetch GET /api/head-hang)
check "head-hang fetch times out" test "$EXIT" -eq 3
check "head-hang preserves HTTP status 200" grep -q '"status":200' "$OUT.err"
check "head-hang preserves TIMEOUT category" grep -q '"category":"TIMEOUT"' "$OUT.err"

echo
echo "cli-security: $PASS passed, $FAIL failed"
test "$FAIL" -eq 0
