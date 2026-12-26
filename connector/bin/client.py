#!/usr/bin/env python3
"""Connector helper: reach an Alma Desktop on a Windows PC through the
Alma Remote relay tunnel, using the headless client in this repository.

The pairing link (the only credential) lives in
~/.config/alma-remote/pairing-link (0600) and is read by alma-remote itself.
This helper never reads that file, never accepts the link or its code as an
argument, environment variable or task text, and never prints it. Request
bodies are passed to alma-remote on stdin, never on its command line, and
task text that contains a pairing link is rejected before anything is sent.

Safety contract (see CONNECTOR.md):
- Writes are never retried automatically. A write outcome is reported as
  confirmed / rejected / unknown; "rejected" is reserved for host 4xx
  answers (the write provably did not land), everything else that fails
  is "unknown" and the caller must check state before deciding anything.
- ask_agent_sync uses one deadline for every stage. Any timeout in any
  stage exits 124 and always carries the thread id once one is known.
- A sync run only succeeds when the host reports state "done" AND an
  assistant reply is bound to this run's send by server message ids and
  row order; insufficient attribution evidence is "unconfirmed", never
  a guessed success.
"""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.parse


def _resolve_alma_remote():
    """Locate the alma-remote executable.

    Order: $ALMA_REMOTE_BIN, then a sibling checkout when this helper lives
    inside the alma-remote-cli repository (<repo>/connector/bin/client.py),
    then ~/alma-remote-cli.
    """
    env = os.environ.get("ALMA_REMOTE_BIN")
    if env:
        return Path(env).expanduser()
    sibling = Path(__file__).resolve().parents[2] / "alma-remote"
    if sibling.is_file():
        return sibling
    return Path.home() / "alma-remote-cli" / "alma-remote"


ALMA_REMOTE = _resolve_alma_remote()
# Default workspace for new threads. A deployment can pin one workspace id
# via $ALMA_PC_WORKSPACE_ID (for example a WSL-backed workspace on the host,
# so dispatched work lives in one findable place instead of per-session
# folders). Unset means no pinned default: pass --workspace-id per call, or
# "none" to force a throwaway session workspace.
DEFAULT_WORKSPACE_ID = os.environ.get("ALMA_PC_WORKSPACE_ID") or ""
FETCH_TIMEOUT_SEC = 120


def _poll_sec():
    """Poll interval from the environment; invalid values fall back to the
    default instead of crashing at import time (before main()'s guard)."""
    try:
        value = float(os.environ.get("ALMA_PC_POLL_SEC", "3"))
    except (TypeError, ValueError):
        return 3.0
    if value != value or value in (float("inf"), float("-inf")) or value <= 0:
        return 3.0
    return value


POLL_SEC = _poll_sec()
MAX_STDOUT_BYTES = 32 * 1024 * 1024
MAX_STDERR_BYTES = 4 * 1024 * 1024
STATUS_PREFIX = "alma-remote-status: "
THREAD_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
# Pairing-link shape for redaction: the character set is URL characters
# only, so the match stops at surrounding prose punctuation (e.g. CJK
# full-width stops) instead of swallowing neighbouring text.
PAIRING_LINK_RE = re.compile(r"alma://connect\?[A-Za-z0-9\-._~:/?#@!$&'()*+,;=%\[\]]+")
EFFORT_RE = re.compile(r"^[A-Za-z]{2,20}$")


# ---------------------------------------------------------------------------
# Output hygiene: host- or peer-controlled text is scrubbed of anything that
# looks like a pairing link, stripped of control characters, and capped
# before it is forwarded. (alma-remote additionally scrubs the exact secret
# values it knows; this layer cannot and does not learn them.)
# ---------------------------------------------------------------------------

def scrub_text(value, cap=500):
    """Scrub for DIAGNOSTIC text: pairing-link redaction, control-character
    stripping, and a length cap. Lone surrogates are replaced too, so a
    diagnostic field can never make the JSON output unencodable."""
    if not isinstance(value, str):
        value = str(value)
    value = PAIRING_LINK_RE.sub("[redacted pairing link]", value)
    value = "".join(
        ch
        if (ch in "\n\t" or (ord(ch) >= 0x20 and ord(ch) != 0x7F)) and not (0xD800 <= ord(ch) <= 0xDFFF)
        else " "
        for ch in value
    )
    return value[:cap]


CATEGORY_RE = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")


def safe_category(value, default="TUNNEL_ERROR"):
    """Only a stable machine-readable category token is forwarded; anything
    else (including link-shaped peer text) falls back to a fixed default."""
    return value if isinstance(value, str) and CATEGORY_RE.match(value) else default


def sanitize_diagnostic(value, depth=0, cap=500):
    """Recursively scrub a diagnostic JSON value (probe/status fields):
    pairing-link shapes and control characters in strings and keys, with a
    bounded depth/size so host-controlled structures cannot balloon."""
    if depth > 8:
        return "[truncated]"
    if isinstance(value, str):
        return scrub_text(value, cap=cap)
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, list):
        return [sanitize_diagnostic(item, depth + 1, cap) for item in value[:200]]
    if isinstance(value, dict):
        out = {}
        for key, item in list(value.items())[:200]:
            safe_key = scrub_text(key, cap=100) if isinstance(key, str) else scrub_text(str(key), cap=100)
            out[safe_key] = sanitize_diagnostic(item, depth + 1, cap)
        return out
    return scrub_text(str(value), cap=cap)


def scrub_content(value):
    """Scrub for CONTENT text (task replies): pairing-link redaction and
    control-character stripping, but NO length cap — a reply is printed in
    full. (The CLI additionally refuses responses containing the exact
    credential values, upstream of this layer.)"""
    if not isinstance(value, str):
        value = str(value)
    value = PAIRING_LINK_RE.sub("[redacted pairing link]", value)
    return "".join(ch if ch in "\n\t" or ord(ch) >= 0x20 and ord(ch) != 0x7F else " " for ch in value)


class AlmaPcError(RuntimeError):
    """An operational failure with a stable machine-readable category."""

    def __init__(self, message, category="ERROR", thread_id=None, http_status=None):
        super().__init__(message)
        self.category = category
        self.thread_id = thread_id
        self.http_status = http_status


class AlmaPcHttpError(AlmaPcError):
    """The PC Alma API answered with an HTTP error status.

    A 4xx answer means the host refused the request (a write with a 4xx
    outcome provably did not land). A 5xx answer does NOT prove that: the
    host may have executed the write and failed afterwards, so 5xx write
    outcomes are "unknown", never "rejected".
    """

    def __init__(self, status, message):
        super().__init__(message, category="HTTP_ERROR", http_status=status)
        self.status = status

    @property
    def provably_not_landed(self):
        return isinstance(self.status, int) and 400 <= self.status < 500


class AlmaPcTimeout(AlmaPcError):
    """A subprocess or stage exceeded its allotted time."""

    def __init__(self, message, thread_id=None, http_status=None):
        super().__init__(message, category="TIMEOUT", thread_id=thread_id, http_status=http_status)


def valid_thread_id(value):
    return isinstance(value, str) and bool(THREAD_ID_RE.match(value))


# ---------------------------------------------------------------------------
# Transport: one alma-remote invocation. Bodies go over stdin. The child
# environment deliberately drops the raw pairing env vars so the connector
# always uses the canonical 0600 pairing file via alma-remote itself.
# ---------------------------------------------------------------------------

def run_alma_remote(argv, timeout=FETCH_TIMEOUT_SEC, stdin_text=None):
    """Run alma-remote; return (exit_code, stdout, stderr)."""
    if not ALMA_REMOTE.is_file():
        raise AlmaPcError("alma-remote client not found (set $ALMA_REMOTE_BIN)", category="CLI_UNAVAILABLE")
    env = {k: v for k, v in os.environ.items() if k not in ("ALMA_PAIRING_LINK", "ALMA_PAIRING_LINK_FILE")}
    try:
        proc = subprocess.run(
            [str(ALMA_REMOTE), *argv],
            input=stdin_text,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            env=env,
        )
    except subprocess.TimeoutExpired as exc:
        # The CLI may already have printed its structured status line (for
        # example an HTTP status learned before a slow body read). Preserve
        # that known HTTP status on the timeout error instead of losing it.
        carried = None
        partial = exc.stderr
        if isinstance(partial, bytes):
            partial = partial.decode("utf-8", "replace")
        if isinstance(partial, str):
            parsed = parse_status_line(partial)
            if isinstance(parsed, dict) and parsed.get("kind") in ("http", "error"):
                value = parsed.get("status")
                if isinstance(value, int) and not isinstance(value, bool):
                    carried = value
        raise AlmaPcTimeout(f"alma-remote {argv[0]} did not answer within {timeout}s", http_status=carried) from None
    except OSError:
        raise AlmaPcError("could not run alma-remote", category="CLI_UNAVAILABLE") from None
    if len(proc.stdout) > MAX_STDOUT_BYTES or len(proc.stderr) > MAX_STDERR_BYTES:
        raise AlmaPcError("alma-remote produced an unexpectedly large output", category="INVALID_RESPONSE")
    return proc.returncode, proc.stdout, proc.stderr


def parse_status_line(stderr):
    """Extract alma-remote's structured status line (fixed prefix, JSON).

    This is an exact-format parse of one dedicated line, not a regex scan
    of free-form stderr.
    """
    if not stderr:
        return None
    for line in reversed(stderr.splitlines()):
        if line.startswith(STATUS_PREFIX):
            try:
                parsed = json.loads(line[len(STATUS_PREFIX):])
            except ValueError:
                return None
            return parsed if isinstance(parsed, dict) else None
    return None


def fetch_json_response(method, path, body=None, timeout=FETCH_TIMEOUT_SEC):
    """Call the PC Alma API through the tunnel; return (parsed_json, status).

    The HTTP status comes from alma-remote's structured status line,
    before any body parsing, and is cross-checked against the child exit
    code (the CLI exits 0 when the host answered < 400, 1 when it answered
    >= 400, 2/3 for local/tunnel errors). Only a real 2xx answer is a
    successful read/write: 1xx, 0, negative or out-of-range statuses,
    missing status, and status/exit-code mismatches are INVALID_RESPONSE,
    so a garbled transport can never be misread as a confirmed write.

    Raises AlmaPcHttpError for host HTTP error statuses (4xx/5xx),
    AlmaPcError with category HTTP_REDIRECT for 3xx (never a confirmed
    write), AlmaPcTimeout on subprocess timeout, AlmaPcError otherwise.
    """
    argv = ["fetch", method, path]
    stdin_text = None
    if body is not None:
        argv.append("--body-stdin")
        stdin_text = json.dumps(body, ensure_ascii=False)
    code, stdout, stderr = run_alma_remote(argv, timeout=timeout, stdin_text=stdin_text)
    status = parse_status_line(stderr)
    if status is not None and status.get("kind") == "http":
        http_status = status.get("status")
        if not isinstance(http_status, int) or isinstance(http_status, bool):
            raise AlmaPcError("alma-remote status line carried no valid HTTP status", category="INVALID_RESPONSE")
        if http_status < 100 or http_status > 599:
            raise AlmaPcError(
                f"host returned an invalid HTTP status ({http_status})",
                category="INVALID_RESPONSE",
                http_status=http_status,
            )
        if (http_status < 400 and code != 0) or (http_status >= 400 and code != 1):
            raise AlmaPcError(
                f"alma-remote exit code {code} contradicts HTTP status {http_status}",
                category="INVALID_RESPONSE",
                http_status=http_status,
            )
        if http_status < 200:
            raise AlmaPcError(
                f"host answered HTTP {http_status} (informational); this is not a successful result",
                category="INVALID_RESPONSE",
                http_status=http_status,
            )
        if 300 <= http_status < 400:
            raise AlmaPcError(
                f"host answered HTTP {http_status} (redirect); this is not a confirmed result",
                category="HTTP_REDIRECT",
                http_status=http_status,
            )
        if http_status >= 400:
            message = None
            try:
                parsed = json.loads(stdout.strip())
                if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
                    message = scrub_text(parsed["error"], cap=200)
            except ValueError:
                pass
            raise AlmaPcHttpError(http_status, message or f"host returned HTTP {http_status}")
        payload = stdout.strip()
        if not payload:
            raise AlmaPcError(f"Alma API {method} {path} returned no body", category="INVALID_RESPONSE", http_status=http_status)
        try:
            return json.loads(payload), http_status
        except ValueError:
            raise AlmaPcError(f"Alma API {method} {path} returned non-JSON output", category="INVALID_RESPONSE", http_status=http_status) from None
    if status is not None and status.get("kind") == "error":
        category = safe_category(status.get("category"), "TUNNEL_ERROR")
        carried = status.get("status")
        carried = carried if isinstance(carried, int) and not isinstance(carried, bool) else None
        if code not in (2, 3):
            raise AlmaPcError(
                f"alma-remote exit code {code} contradicts its error status line",
                category="INVALID_RESPONSE",
                http_status=carried,
            )
        raise AlmaPcError(f"relay tunnel failed ({category})", category=category, http_status=carried)
    if code == 2:
        raise AlmaPcError("alma-remote refused the request locally", category="CLI_ERROR")
    raise AlmaPcError(f"alma-remote returned an unparseable result (exit {code})", category="INVALID_RESPONSE")


def fetch_json(method, path, body=None, timeout=FETCH_TIMEOUT_SEC):
    return fetch_json_response(method, path, body=body, timeout=timeout)[0]


def probe():
    code, stdout, _stderr = run_alma_remote(["probe"])
    text = stdout.strip()
    try:
        parsed = json.loads(text)
    except ValueError:
        parsed = None
    if not isinstance(parsed, dict) or not isinstance(parsed.get("ok"), bool):
        raise AlmaPcError("probe produced no valid JSON output", category="INVALID_RESPONSE")
    if parsed["ok"] and code != 0:
        raise AlmaPcError(f"probe reported ok but alma-remote exited {code}", category="INVALID_RESPONSE")
    # Probe fields are host-controlled: scrub every string/key (including
    # link-shaped values) before forwarding, and never print the raw body.
    print(json.dumps(sanitize_diagnostic(parsed, cap=500), ensure_ascii=False))
    if parsed["ok"]:
        return 0
    return code if code in (1, 2, 3) else 1


# ---------------------------------------------------------------------------
# Reads
# ---------------------------------------------------------------------------

def _timestamp_ms(value):
    """Best-effort epoch milliseconds for a timestamp value, or None."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and value > 0:
        return float(value) if value > 1e11 else float(value) * 1000
    if isinstance(value, str):
        try:
            from datetime import datetime, timezone

            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp() * 1000
        except ValueError:
            return None
    return None


def last_activity(thread):
    metadata = thread.get("metadata")
    if not isinstance(metadata, dict):
        metadata = {}
    chronology = metadata.get("chronology") or {}
    if not isinstance(chronology, dict):
        chronology = {}
    candidates = [
        chronology.get("lastUserMessageAt"),
        thread.get("updatedAt"),
        thread.get("lastMessageAt"),
        chronology.get("firstUserMessageAt"),
        thread.get("createdAt"),
    ]
    best_ms = None
    fallback = None
    for value in candidates:
        if value is None:
            continue
        ms = _timestamp_ms(value)
        if ms is not None:
            best_ms = ms if best_ms is None else max(best_ms, ms)
        elif fallback is None and isinstance(value, str):
            fallback = value
    if best_ms is not None:
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(best_ms / 1000))
    return scrub_text(fallback, cap=100) if isinstance(fallback, str) else fallback


def list_threads(limit):
    threads = fetch_json("GET", "/api/threads?fields=list")
    if not isinstance(threads, list):
        raise AlmaPcError("GET /api/threads did not return a list", category="INVALID_RESPONSE")
    slim = [
        {
            "id": scrub_text(t["id"], cap=200) if isinstance(t.get("id"), str) else t.get("id"),
            "title": scrub_text(t.get("title"), cap=200) if isinstance(t.get("title"), str) else t.get("title"),
            "isGenerating": bool(t.get("isGenerating")),
            "lastActivityAt": last_activity(t),
        }
        for t in threads
        if isinstance(t, dict)
    ]
    slim.sort(key=lambda row: row.get("lastActivityAt") or "", reverse=True)
    if limit is not None:
        slim = slim[:limit]
    print(json.dumps(slim, ensure_ascii=False, indent=2))
    return 0


def run_status_response(thread_id, timeout=FETCH_TIMEOUT_SEC):
    quoted = urllib.parse.quote(thread_id, safe="")
    data, http_status = fetch_json_response("GET", f"/api/threads/{quoted}/run-status?reply=1", timeout=timeout)
    if not isinstance(data, dict):
        raise AlmaPcError("run-status did not return an object", category="INVALID_RESPONSE", http_status=http_status)
    if "busy" in data and not isinstance(data["busy"], bool):
        raise AlmaPcError("run-status field 'busy' is not a boolean", category="INVALID_RESPONSE", http_status=http_status)
    return data, http_status


def run_status(thread_id, timeout=FETCH_TIMEOUT_SEC):
    return run_status_response(thread_id, timeout=timeout)[0]


def fetch_messages_page(thread_id, offset, limit, timeout=FETCH_TIMEOUT_SEC):
    quoted = urllib.parse.quote(thread_id, safe="")
    page, http_status = fetch_json_response(
        "GET", f"/api/threads/{quoted}/messages?page=1&limit={limit}&offset={offset}", timeout=timeout
    )
    if not isinstance(page, dict) or not isinstance(page.get("messages"), list):
        raise AlmaPcError("messages page has an unexpected shape", category="INVALID_RESPONSE", http_status=http_status)
    return page


def message_count(thread_id, timeout=FETCH_TIMEOUT_SEC):
    page = fetch_messages_page(thread_id, 0, 1, timeout=timeout)
    total = page.get("total")
    return total if isinstance(total, int) and not isinstance(total, bool) else None


def thread_status(thread_id):
    status = run_status(thread_id)
    reasons = status.get("reasons")
    if isinstance(reasons, list):
        reasons = [scrub_text(r, cap=200) if isinstance(r, str) else r for r in reasons]
    output = {
        "thread_id": scrub_text(thread_id, cap=200) if isinstance(thread_id, str) else thread_id,
        "title": scrub_text(status["title"], cap=200) if isinstance(status.get("title"), str) else status.get("title"),
        "busy": status.get("busy"),
        "isGenerating": bool((status.get("activity") or {}).get("generating")) if isinstance(status.get("activity"), dict) else False,
        "state": scrub_text(status.get("state"), cap=100) if isinstance(status.get("state"), str) else status.get("state"),
        "reasons": reasons,
        "message_count": None,
    }
    try:
        output["message_count"] = message_count(thread_id)
    except AlmaPcError as error:
        output["message_count_error"] = safe_category(error.category)
    if isinstance(status.get("error"), str):
        output["error"] = scrub_text(status["error"], cap=300)
    print(json.dumps(sanitize_diagnostic(output, cap=500), ensure_ascii=False))
    return 0


def message_text(row):
    """Extract (role, text) from one stored message row."""
    if not isinstance(row, dict):
        return "unknown", ""
    message = row.get("message")
    if isinstance(message, str):
        try:
            message = json.loads(message)
        except ValueError:
            message = None
    role = row.get("role") or (message.get("role") if isinstance(message, dict) else None) or "unknown"
    text = ""
    if isinstance(message, dict):
        parts = message.get("parts")
        if isinstance(parts, list):
            text = "\n".join(
                p["text"] for p in parts if isinstance(p, dict) and p.get("type") == "text" and isinstance(p.get("text"), str)
            )
        if not text and isinstance(message.get("content"), str):
            text = message["content"]
    if not text and isinstance(row.get("content"), str):
        text = row["content"]
    return role, text


def row_id(row):
    """The server-side message id of a stored row, or None."""
    if isinstance(row, dict) and isinstance(row.get("id"), str) and row["id"]:
        return row["id"]
    return None


def messages_after(thread_id, baseline_total, timeout_fn=None):
    """Message rows strictly after the first baseline_total rows.

    timeout_fn, when given, is called before EVERY request so each page
    gets a freshly computed slice of one shared deadline — never the same
    stale budget reused per page.
    """
    def fresh_timeout():
        return timeout_fn() if timeout_fn is not None else FETCH_TIMEOUT_SEC

    total = message_count(thread_id, timeout=fresh_timeout())
    if total is None or total <= baseline_total:
        return []
    rows = []
    offset = baseline_total
    while offset < total:
        page = fetch_messages_page(thread_id, offset, min(100, total - offset), timeout=fresh_timeout())
        rows.extend(page["messages"])
        next_offset = page.get("nextOffset")
        offset = next_offset if isinstance(next_offset, int) and next_offset > offset else offset + len(page["messages"])
        if not page["messages"]:
            break
    return rows


def tail_rows(thread_id, limit, timeout_fn=None):
    """The last `limit` message rows of the thread (for id-based binding
    when no pre-send baseline count is available)."""
    def fresh_timeout():
        return timeout_fn() if timeout_fn is not None else FETCH_TIMEOUT_SEC

    total = message_count(thread_id, timeout=fresh_timeout())
    if not total:
        return []
    offset = max(0, total - limit)
    rows = []
    while offset < total:
        page = fetch_messages_page(thread_id, offset, min(100, total - offset), timeout=fresh_timeout())
        rows.extend(page["messages"])
        next_offset = page.get("nextOffset")
        offset = next_offset if isinstance(next_offset, int) and next_offset > offset else offset + len(page["messages"])
        if not page["messages"]:
            break
    return rows


def last_assistant_text(thread_id):
    """The thread's most recent assistant text (unbound to any one turn).

    Used by thread_result, which is a plain read. Pages backwards through
    the WHOLE thread in chunks of 100 until an assistant text is found —
    not just the last 100 messages. ask_agent_sync does NOT use this: it
    binds its reply to this run's send via server message ids.
    """
    total = message_count(thread_id)
    if not total:
        return None
    end = total
    while end > 0:
        offset = max(0, end - 100)
        page = fetch_messages_page(thread_id, offset, end - offset)
        for row in reversed(page["messages"]):
            role, text = message_text(row)
            if role == "assistant" and text.strip():
                return text
        end = offset
    return None


def thread_result(thread_id):
    text = last_assistant_text(thread_id)
    if text is None:
        status = run_status(thread_id)
        reply = status.get("reply")
        if isinstance(reply, dict) and isinstance(reply.get("text"), str) and reply["text"].strip():
            text = reply["text"]
    if text is None:
        raise AlmaPcError(f"thread {thread_id} has no assistant reply yet", category="NO_REPLY")
    # Content path: full text, no length cap; pairing-link shapes are
    # still redacted (see scrub_content).
    print(scrub_content(text))
    return 0


# ---------------------------------------------------------------------------
# Writes. Every write is attempted exactly once. Outcomes are three-state:
# confirmed / rejected (the host answered with an error) / unknown (the
# request may or may not have landed — never resent automatically).
# ---------------------------------------------------------------------------

def create_thread(title, model=None, effort=None, workspace_id=DEFAULT_WORKSPACE_ID, timeout=FETCH_TIMEOUT_SEC):
    body = {"title": title}
    if workspace_id and workspace_id != "none":
        body["workspaceId"] = workspace_id
    if model:
        body["model"] = model
    if effort:
        body["reasoningEffort"] = effort
    created, http_status = fetch_json_response("POST", "/api/threads", body, timeout=timeout)
    if not isinstance(created, dict):
        raise AlmaPcError("POST /api/threads returned a non-object response", category="INVALID_RESPONSE", http_status=http_status)
    thread_id = created.get("id")
    if not valid_thread_id(thread_id):
        raise AlmaPcError(
            "POST /api/threads returned a missing or malformed thread id",
            category="INVALID_RESPONSE",
            http_status=http_status,
        )
    return thread_id


def send_message(thread_id, text, model=None, effort=None, timeout=FETCH_TIMEOUT_SEC):
    """Send one message, exactly once. Returns the host's response object.

    Confirmed success requires a 2xx answer with the host's explicit
    {"ok": true}; anything else raises (4xx = rejected, 5xx / 3xx /
    transport failure = outcome unknown).
    """
    body = {"text": text}
    if model:
        body["model"] = model
    if effort:
        body["reasoningEffort"] = effort
    quoted = urllib.parse.quote(thread_id, safe="")
    result, http_status = fetch_json_response("POST", f"/api/threads/{quoted}/send", body, timeout=timeout)
    if not isinstance(result, dict) or result.get("ok") is not True:
        raise AlmaPcError(
            "send response did not confirm acceptance",
            category="WRITE_UNCONFIRMED",
            thread_id=thread_id,
            http_status=http_status,
        )
    return result


def _write_failure_output(stage, error, thread_id=None, created_new=False):
    """Print the JSON outcome for a failed write and return the exit code.

    Three-state mapping, aligned with the HTTP semantics:
    - rejected: the host answered 4xx — the write provably did not land.
    - unknown: everything else (5xx, 3xx, transport failure, timeout,
      malformed transport output) — the write may or may not have landed.
    Any HTTP status the transport managed to learn is preserved.
    """
    http_status = getattr(error, "http_status", None)
    if isinstance(error, AlmaPcHttpError) and error.provably_not_landed:
        outcome = {
            "write_result": "rejected",
            "stage": stage,
            "http_status": error.status,
            "error": scrub_text(str(error), cap=300),
            "category": safe_category(error.category, "HTTP_ERROR"),
        }
    else:
        outcome = {
            "write_result": "unknown",
            "stage": stage,
            "error": scrub_text(str(error), cap=300),
            "category": safe_category(getattr(error, "category", None), "ERROR"),
            "note": "the write may or may not have landed; check state before deciding — do not resend blindly",
        }
        if isinstance(http_status, int) and not isinstance(http_status, bool):
            outcome["http_status"] = http_status
    if thread_id is not None:
        outcome["thread_id"] = scrub_text(thread_id, cap=200) if isinstance(thread_id, str) else thread_id
        outcome["created_new_thread"] = created_new
    print(json.dumps(sanitize_diagnostic(outcome, cap=500), ensure_ascii=False))
    return 1


def _create_thread_or_report(title, model, effort, workspace_id, timeout=FETCH_TIMEOUT_SEC):
    """Create a thread; on failure print the write outcome and return
    (None, exit_code)."""
    try:
        return create_thread(title, model=model, effort=effort, workspace_id=workspace_id, timeout=timeout), None
    except AlmaPcError as error:
        return None, _write_failure_output("create_thread", error)


def ask_agent(task, title=None, model=None, effort=None, thread_id=None, workspace_id=DEFAULT_WORKSPACE_ID):
    """Start a turn and return the thread id at once (async style).

    Default is always a brand-new thread; an existing thread is only used
    when thread_id is passed explicitly to continue the same matter.
    """
    created_new = False
    if thread_id is None:
        title = title or (task.strip().splitlines()[0][:60] if task.strip() else "Muse task")
        thread_id, failure = _create_thread_or_report(title, model, effort, workspace_id)
        if failure is not None:
            return failure
        created_new = True
    try:
        result = send_message(thread_id, task, model=model, effort=effort)
    except AlmaPcError as error:
        return _write_failure_output("send", error, thread_id=thread_id, created_new=created_new)
    output = {
        "thread_id": scrub_text(thread_id, cap=200) if isinstance(thread_id, str) else thread_id,
        "created_new_thread": created_new,
        "sent": True,
        "write_result": "confirmed",
    }
    if created_new:
        output["workspace_id"] = (
            None
            if workspace_id in ("none", "", None)
            else scrub_text(workspace_id, cap=200)
            if isinstance(workspace_id, str)
            else workspace_id
        )
    if isinstance(result.get("model"), str):
        output["model"] = scrub_text(result["model"], cap=200)
    print(json.dumps(sanitize_diagnostic(output, cap=500), ensure_ascii=False))
    return 0


def _sync_timeout_output(thread_id, created_new, timeout_sec, stage, write_result, http_status=None):
    output = {
        "thread_id": scrub_text(thread_id, cap=200) if isinstance(thread_id, str) else thread_id,
        "created_new_thread": created_new,
        "state": "timeout",
        "timed_out": True,
        "stage": stage,
        "write_result": write_result,
        "category": "TIMEOUT",
        "note": (
            f"no confirmed result within the {timeout_sec}s budget; the remote state was not verified "
            "— follow up with thread_status / thread_result on this thread id, do not resend"
        ),
    }
    if isinstance(http_status, int) and not isinstance(http_status, bool):
        output["http_status"] = http_status
    print(json.dumps(sanitize_diagnostic(output, cap=500), ensure_ascii=False))
    return 124


def _is_timeout_error(error):
    """Both timeout flavours count: the helper's own subprocess timeout
    (AlmaPcTimeout) and the CLI's structured TIMEOUT category."""
    return isinstance(error, AlmaPcTimeout) or getattr(error, "category", None) == "TIMEOUT"


def _bound_reply(thread_id, baseline, task_text, last_status, timeout_fn):
    """Attribute a reply to THIS run's send, or return None.

    Binding uses the strongest server-side signals available, in order:
    1. Our own user message row (found by exact task text after the
       pre-send baseline) anchors the turn. It must be UNIQUE among the
       rows considered: two concurrent identical-text tasks make the
       match ambiguous, so neither may be confirmed. The candidate is the
       FINAL non-empty assistant row after it (before any next user row):
       a staged/progress assistant message must never be reported as the
       complete final reply.
    2. When ids exist, the candidate's server message id must equal the
       run-status reply's messageId, and must differ from the pre-send
       reply's messageId.
    3. If BOTH the baseline message count and the baseline reply id are
       unavailable, attribution is impossible (historical same-text turns
       could masquerade as this run) — return None, never a guessed
       success. When the baseline count is unknown but the baseline reply
       id is known, the messageId checks above must hold; position alone
       is not enough.
    No wall-clock comparisons are used anywhere: insufficient evidence
    returns None (the caller reports "unconfirmed"), never a guess.
    """
    status_reply = (last_status or {}).get("reply")
    status_reply_id = status_reply.get("messageId") if isinstance(status_reply, dict) else None
    if not isinstance(status_reply_id, str) or not status_reply_id:
        status_reply_id = None

    if baseline["total"] is None and baseline["reply_id"] is None:
        # No pre-send anchor at all: a historical same-text task could
        # match by text and status reply id. Refuse to guess.
        return None

    if baseline["total"] is not None:
        rows = messages_after(thread_id, baseline["total"], timeout_fn=timeout_fn)
    else:
        rows = tail_rows(thread_id, 200, timeout_fn=timeout_fn)

    user_matches = []
    for idx, row in enumerate(rows):
        role, text = message_text(row)
        if role == "user" and text == task_text:
            user_matches.append(idx)
    if len(user_matches) != 1:
        # None means our row is not visible yet; more than one means
        # concurrent identical tasks — neither is provably ours.
        return None
    user_idx = user_matches[0]

    candidate = None
    candidate_id = None
    for row in rows[user_idx + 1:]:
        role, text = message_text(row)
        if role == "user":
            return None  # another turn intervened; the next reply is not provably ours
        if role == "assistant" and text.strip():
            # Keep scanning: the last assistant row before the next user
            # row is the final reply (earlier ones may be staged/progress).
            candidate = text
            candidate_id = row_id(row)
    if candidate is None:
        return None
    if baseline["reply_id"] is not None and candidate_id is not None and candidate_id == baseline["reply_id"]:
        return None  # this is the pre-send reply, not ours
    if status_reply_id is not None:
        # The server names its last reply; our candidate must be that reply.
        if candidate_id is None or candidate_id != status_reply_id:
            return None
        if baseline["reply_id"] is not None and status_reply_id == baseline["reply_id"]:
            return None
    elif baseline["total"] is None:
        # No baseline count and no server reply id: position alone cannot
        # prove attribution.
        return None
    return candidate


def ask_agent_sync(task, timeout_sec, title=None, model=None, effort=None, thread_id=None, workspace_id=DEFAULT_WORKSPACE_ID):
    """Send a task and wait for its confirmed reply under one deadline.

    Every stage (create, baseline, send, polling, reply fetch) draws from
    the same absolute deadline; each request gets a freshly computed
    remaining-time budget, and once the deadline has passed no further
    request is issued — in particular the send never happens after the
    baseline stage consumed the budget. Any timeout in any stage exits
    124 and carries the thread id once one is known. Success requires
    state == "done" plus a reply bound to this run's send by server
    message ids / row order (see _bound_reply), and the final reply's
    scrubbing/serialization must finish inside the deadline too.
    """
    deadline = time.monotonic() + timeout_sec
    ctx = {"thread_id": thread_id, "created_new": False, "write_result": "unknown"}

    def remaining():
        return deadline - time.monotonic()

    def stage_timeout(cap=FETCH_TIMEOUT_SEC):
        budget = remaining()
        if budget <= 0:
            raise AlmaPcTimeout("the sync deadline has expired", thread_id=ctx["thread_id"])
        return min(cap, budget)

    def timed_out(stage, error=None):
        carried = getattr(error, "http_status", None) if error is not None else None
        return _sync_timeout_output(
            ctx["thread_id"], ctx["created_new"], timeout_sec, stage, ctx["write_result"], http_status=carried
        )

    # --- stage: create the thread -------------------------------------------
    if thread_id is None:
        if remaining() <= 0:
            return timed_out("create_thread")
        title = title or (task.strip().splitlines()[0][:60] if task.strip() else "Muse task")
        try:
            thread_id = create_thread(title, model=model, effort=effort, workspace_id=workspace_id, timeout=stage_timeout())
        except AlmaPcError as error:
            if _is_timeout_error(error):
                print(
                    json.dumps(
                        {"write_result": "unknown", "stage": "create_thread", "state": "timeout", "timed_out": True,
                         "category": "TIMEOUT",
                         "note": "thread creation timed out and no thread id is available; check list_threads before retrying"},
                        ensure_ascii=False,
                    )
                )
                return 124
            return _write_failure_output("create_thread", error)
        ctx["thread_id"] = thread_id
        ctx["created_new"] = True

    # --- stage: pre-send baseline (message count + current reply id) --------
    baseline = {"total": None, "reply_id": None}
    try:
        baseline["total"] = message_count(thread_id, timeout=stage_timeout())
    except AlmaPcError as error:
        if _is_timeout_error(error):
            return timed_out("baseline", error)
        baseline["total"] = None
    try:
        pre_status = run_status(thread_id, timeout=stage_timeout())
        pre_reply = pre_status.get("reply")
        if isinstance(pre_reply, dict) and isinstance(pre_reply.get("messageId"), str):
            baseline["reply_id"] = pre_reply["messageId"]
    except AlmaPcError as error:
        if _is_timeout_error(error):
            return timed_out("baseline", error)
        baseline["reply_id"] = None
    if remaining() <= 0:
        # The baseline consumed the budget: the send must NOT happen now.
        return timed_out("baseline")

    # --- stage: send (exactly once) ------------------------------------------
    try:
        send_message(thread_id, task, model=model, effort=effort, timeout=stage_timeout())
        ctx["write_result"] = "confirmed"
    except AlmaPcError as error:
        if _is_timeout_error(error):
            ctx["write_result"] = "unknown"
            return timed_out("send", error)
        return _write_failure_output("send", error, thread_id=thread_id, created_new=ctx["created_new"])

    # --- stage: poll until done, then fetch the bound reply -------------------
    def fail(error):
        # Every sync output path carries write_result and the known thread
        # id: operational failures in the poll/reply stages are reported as
        # JSON here instead of escaping to the plain stderr handler.
        outcome = {
            "thread_id": scrub_text(thread_id, cap=200) if isinstance(thread_id, str) else thread_id,
            "created_new_thread": ctx["created_new"],
            "state": "error",
            "write_result": ctx["write_result"],
            "category": safe_category(getattr(error, "category", None), "ERROR"),
            "error": scrub_text(str(error), cap=300),
        }
        carried = getattr(error, "http_status", None)
        if isinstance(carried, int) and not isinstance(carried, bool):
            outcome["http_status"] = carried
        print(json.dumps(sanitize_diagnostic(outcome, cap=500), ensure_ascii=False), file=sys.stderr)
        return 1

    last_status = None
    while True:
        if remaining() <= 0:
            return timed_out("poll")
        try:
            last_status, status_http = run_status_response(thread_id, timeout=stage_timeout())
        except AlmaPcError as error:
            if _is_timeout_error(error):
                return timed_out("poll", error)
            if remaining() <= 0:
                return timed_out("poll", error)
            return fail(error)
        busy = last_status.get("busy")
        if not isinstance(busy, bool):
            return fail(AlmaPcError("run-status is missing a boolean 'busy' field", category="INVALID_RESPONSE", thread_id=thread_id, http_status=status_http))
        state = last_status.get("state")
        if state == "error":
            outcome = {
                "thread_id": scrub_text(thread_id, cap=200) if isinstance(thread_id, str) else thread_id,
                "created_new_thread": ctx["created_new"],
                "state": "error",
                "write_result": ctx["write_result"],
                "http_status": status_http,
                "error": scrub_text(last_status["error"], cap=300) if isinstance(last_status.get("error"), str) else "the turn ended in error",
            }
            print(json.dumps(sanitize_diagnostic(outcome, cap=500), ensure_ascii=False), file=sys.stderr)
            return 1
        if state == "stopped":
            outcome = {
                "thread_id": scrub_text(thread_id, cap=200) if isinstance(thread_id, str) else thread_id,
                "created_new_thread": ctx["created_new"],
                "state": "stopped",
                "write_result": ctx["write_result"],
                "http_status": status_http,
                "note": "the turn was stopped on the host; this is not a successful completion",
            }
            print(json.dumps(sanitize_diagnostic(outcome, cap=500), ensure_ascii=False), file=sys.stderr)
            return 1
        if not busy:
            if state == "done":
                try:
                    reply = _bound_reply(thread_id, baseline, task, last_status, stage_timeout)
                except AlmaPcError as error:
                    if _is_timeout_error(error):
                        return timed_out("reply", error)
                    return fail(error)
                if reply is not None:
                    if remaining() <= 0:
                        return timed_out("reply")
                    # Scrub + serialize BEFORE checking the deadline again:
                    # processing a huge/slow reply must not report success
                    # after the deadline has already expired. An unencodable
                    # reply is an error outcome that still carries the known
                    # thread_id and write_result.
                    try:
                        output = {
                            "thread_id": scrub_text(thread_id, cap=200) if isinstance(thread_id, str) else thread_id,
                            "created_new_thread": ctx["created_new"],
                            "state": "done",
                            "write_result": ctx["write_result"],
                            "reply": scrub_content(reply),
                        }
                        serialized = json.dumps(output, ensure_ascii=False)
                        serialized.encode(sys.stdout.encoding or "utf-8")
                    except Exception:
                        return fail(
                            AlmaPcError(
                                "the final reply could not be encoded",
                                category="INVALID_RESPONSE",
                                thread_id=thread_id,
                                http_status=status_http,
                            )
                        )
                    if remaining() <= 0:
                        return timed_out("reply")
                    try:
                        sys.stdout.write(serialized + "\n")
                        sys.stdout.flush()
                    except Exception:
                        return fail(
                            AlmaPcError(
                                "the final reply could not be written",
                                category="INVALID_RESPONSE",
                                thread_id=thread_id,
                                http_status=status_http,
                            )
                        )
                    return 0
                outcome = {
                    "thread_id": scrub_text(thread_id, cap=200) if isinstance(thread_id, str) else thread_id,
                    "created_new_thread": ctx["created_new"],
                    "state": "unconfirmed",
                    "write_result": ctx["write_result"],
                    "category": "WRITE_UNCONFIRMED",
                    "http_status": status_http,
                    "note": "the host reports done but no assistant reply could be bound to this turn; check thread_result",
                }
                print(json.dumps(sanitize_diagnostic(outcome, cap=500), ensure_ascii=False), file=sys.stderr)
                return 1
            # Not busy but not done (running/idle/unknown): keep waiting
            # until the deadline; absence of "busy" alone is not success.
        time.sleep(max(0.0, min(POLL_SEC, remaining())))


# ---------------------------------------------------------------------------
# Task input (B6): the pairing file and anything containing a pairing link
# are refused as task sources, before any subprocess runs.
# ---------------------------------------------------------------------------

def pairing_file_paths():
    paths = {Path.home() / ".config" / "alma-remote" / "pairing-link"}
    env = os.environ.get("ALMA_PAIRING_LINK_FILE")
    if env:
        paths.add(Path(env).expanduser())
    return {os.path.realpath(p) for p in paths}


def _file_identity(path):
    """(st_dev, st_ino) of the actual file object at path, following
    symlinks — so a symlink or hardlink alias of the pairing file has the
    same identity as the pairing file itself."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (st.st_dev, st.st_ino)


def pairing_file_identities():
    identities = set()
    for path in pairing_file_paths():
        identity = _file_identity(path)
        if identity is not None:
            identities.add(identity)
    return identities


def check_task_text(text):
    if PAIRING_LINK_RE.search(text):
        raise AlmaPcError("task text contains a pairing link; refusing to send it anywhere", category="INVALID_ARGUMENT")
    if not text.strip():
        raise AlmaPcError("task text is empty", category="INVALID_ARGUMENT")
    return text


def read_task(args):
    if args.task and args.task_file:
        raise AlmaPcError("pass only one of --task and --task-file", category="INVALID_ARGUMENT")
    if args.task_file:
        # Refuse by file-object identity (device + inode), not just by
        # path string: aliases of the pairing file are refused too.
        identity = _file_identity(args.task_file)
        if identity is not None and identity in pairing_file_identities():
            raise AlmaPcError("the task file is the pairing credential file; refusing to read it", category="INVALID_ARGUMENT")
        if os.path.realpath(args.task_file) in pairing_file_paths():
            raise AlmaPcError("the task file is the pairing credential file; refusing to read it", category="INVALID_ARGUMENT")
        try:
            content = Path(args.task_file).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            raise AlmaPcError("cannot read the task file", category="INVALID_ARGUMENT") from None
        return check_task_text(content)
    if args.task:
        return check_task_text(args.task)
    raise AlmaPcError("provide --task or --task-file", category="INVALID_ARGUMENT")


class SafeArgumentParser(argparse.ArgumentParser):
    """argparse normally echoes offending argument values in its error
    messages; a credential-shaped value could leak that way. Every usage
    error becomes a fixed, value-free INVALID_ARGUMENT."""

    def error(self, message):
        raise AlmaPcError("invalid command-line arguments (see --help)", category="INVALID_ARGUMENT")


def main():
    parser = SafeArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True, parser_class=SafeArgumentParser)

    subparsers.add_parser("probe")

    listing = subparsers.add_parser("list_threads")
    listing.add_argument("--limit", type=int)

    for name in ("ask_agent", "ask_agent_sync"):
        sub = subparsers.add_parser(name)
        sub.add_argument("--task")
        sub.add_argument("--task-file", type=Path)
        sub.add_argument("--title")
        sub.add_argument("--model")
        sub.add_argument("--effort")
        sub.add_argument("--thread-id", help="continue this existing thread instead of creating a new one")
        sub.add_argument("--workspace-id", default=DEFAULT_WORKSPACE_ID, help="workspace for a new thread (default: $ALMA_PC_WORKSPACE_ID if set; 'none' = session workspace)")
        if name == "ask_agent_sync":
            sub.add_argument("--timeout", type=int, default=300)

    for name in ("thread_status", "thread_result"):
        sub = subparsers.add_parser(name)
        sub.add_argument("--thread-id", required=True)

    args = parser.parse_args()

    if getattr(args, "limit", None) is not None and args.limit < 1:
        parser.error("--limit must be at least 1")
    thread_id = getattr(args, "thread_id", None)
    if thread_id is not None and not valid_thread_id(thread_id):
        parser.error("--thread-id has an unexpected format")
    effort = getattr(args, "effort", None)
    if effort is not None and not EFFORT_RE.match(effort):
        parser.error("--effort has an unexpected format")
    # The remaining free-text fields get the same screening as the task
    # text: no pairing links, no control characters, bounded length.
    for field in ("title", "model"):
        value = getattr(args, field, None)
        if value is not None:
            if PAIRING_LINK_RE.search(value):
                parser.error(f"--{field} must not contain a pairing link")
            if len(value) > 500 or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value):
                parser.error(f"--{field} has an unexpected format")
    workspace_id = getattr(args, "workspace_id", None)
    if workspace_id and workspace_id != "none" and not THREAD_ID_RE.match(workspace_id):
        parser.error("--workspace-id has an unexpected format")
    if getattr(args, "timeout", None) is not None and args.timeout < 1:
        parser.error("--timeout must be at least 1 second")
    if thread_id is not None and getattr(args, "title", None):
        print("note: --title is ignored when continuing an existing thread", file=sys.stderr)

    if args.command == "probe":
        return probe()
    if args.command == "list_threads":
        return list_threads(args.limit)
    if args.command == "thread_status":
        return thread_status(args.thread_id)
    if args.command == "thread_result":
        return thread_result(args.thread_id)
    task = read_task(args)
    if args.command == "ask_agent":
        return ask_agent(task, title=args.title, model=args.model, effort=args.effort, thread_id=args.thread_id, workspace_id=args.workspace_id)
    return ask_agent_sync(
        task,
        timeout_sec=args.timeout,
        title=args.title,
        model=args.model,
        effort=args.effort,
        thread_id=args.thread_id,
        workspace_id=args.workspace_id,
    )


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except AlmaPcError as error:
        exit_code = 2 if error.category == "INVALID_ARGUMENT" else 1
        category = safe_category(error.category, "ERROR")
        suffix = (
            f" (thread_id: {scrub_text(error.thread_id, cap=200)})"
            if isinstance(error.thread_id, str) and error.thread_id
            else ""
        )
        print(f"error: [{category}] {scrub_text(str(error), cap=300)}{suffix}", file=sys.stderr)
        raise SystemExit(exit_code)
    except Exception:
        # Never leak a traceback: it could carry host-controlled text.
        print("error: [INTERNAL] unexpected internal error", file=sys.stderr)
        raise SystemExit(1)
