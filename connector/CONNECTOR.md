# Alma PC connector

- This connector drives the Alma Desktop running on a Windows PC from a headless machine, through Alma's own Remote Access relay (`relay.alma.now`) with end-to-end encryption — the same tunnel the Alma phone app uses. It can create threads, dispatch tasks, and read replies on that PC's Alma; it is not a shell, file, or screen channel to the PC.

- The transport is the headless client at the repository root (command `alma-remote`), which reuses Alma's upstream open-source relay protocol. The helper here, `connector/bin/client.py`, only shells out to `alma-remote fetch` / `alma-remote probe` and shapes the JSON. Request bodies are passed to `alma-remote` on **stdin**, never on its command line, and HTTP status is read from alma-remote's structured `alma-remote-status:` line, not scraped from free-form stderr. The helper locates `alma-remote` via `$ALMA_REMOTE_BIN` if set, else the sibling checkout when it lives inside the alma-remote-cli repository (`<repo>/alma-remote`), else `~/alma-remote-cli/alma-remote`. Each call opens a fresh tunnel; expect roughly 2 seconds of setup per call.

## Connect

- There is no server-side registration step. Prove access with a harmless read:

```text
python3 connector/bin/client.py probe
```

- A healthy probe prints one JSON line with `"ok":true,"status":200,"via":"relay"` and the PC's Alma name and version. An explicitly unhealthy health response (`ok:false` or a `status` other than `ok`) is a failure even if an app/name field is present; probe fields are scrubbed of pairing-link shapes before printing.

## Credentials

- Authentication is Alma's pairing link, which the local `alma-remote` client consumes directly; there is no API key and no hosted service involved.

- The pairing link lives only in `~/.config/alma-remote/pairing-link` (mode 0600; the directory is 0700). `alma-remote` reads it itself (and refuses symlinks — including any intermediate symlink on the path — non-regular files, wrong owners, any permissions other than exactly 0600 including special bits, oversize files, and untrusted directory ancestors all the way up the path). This helper never reads the file, never accepts the link or its code as an argument or environment variable, and never prints it. Enforcement is in code, not just on paper: the helper strips `ALMA_PAIRING_LINK` / `ALMA_PAIRING_LINK_FILE` from the child environment so the connector always uses the canonical file; `--task-file` pointing at the pairing file (by path or by file identity) is refused; any task text containing a pairing link is rejected before anything is sent; and argument errors never echo offending values.

- The pairing link is a full-control credential for that PC's Alma: anyone holding it can call the Alma API as the PC user, including shell tools. Never put the link, the connect code, or the derived routing token in a doc, a helper, a command argument, a task text, a log, or a chat message. Generate your own link on your own host (Alma Desktop › Settings › Remote Access) and store it directly in the 0600 file; never share links between machines or people.

- If the link leaks or the PC's Alma regenerates its pairing code, the old link stops working (handshake authentication fails). Re-pair by generating a fresh link in the PC Alma's Settings › Remote Access and storing it in the same 0600 file.

## Commands

Successful results and all write/timeout outcomes print JSON (`thread_result` prints the reply text itself); plain operational errors print a one-line `category: message` summary on stderr instead. Writes are never replayed automatically after a failure; check state with a read first.

**Write outcomes are three-state.** `ask_agent` / `ask_agent_sync` always carry a `write_result` field (success, failure, and timeout outputs alike): `confirmed` (only a real 2xx answer with the host's explicit `{"ok": true}` — 1xx, 0, negative/out-of-range statuses and missing host status are never confirmed), `rejected` (**only** a host 4xx answer — e.g. 409 thread busy — which proves the write did not land), or `unknown` (3xx, 5xx, transport failure, or timeout; the write may or may not have landed). Failures print this JSON and exit 1; an `unknown` outcome must be resolved with `thread_status` / `list_threads`, never by blind resending. When an HTTP status was learned it is preserved in the output as `http_status`, including when the CLI itself refused a sensitive response (e.g. a 409 behind a `SENSITIVE_CONTENT` refusal), and failures/timeouts after a learned status keep both that status and the original `category`.

**Helper exit codes:** 0 success; 1 operational failure (with a stable `category` such as `HTTP_ERROR`, `TIMEOUT`, `WRITE_UNCONFIRMED`, `INVALID_RESPONSE`); 2 usage errors; 124 for any `ask_agent_sync` timeout, in any stage. Host- or peer-controlled text forwarded by the helper passes a scrub layer: pairing-link-shaped content is removed and control characters are stripped everywhere — including probe fields, `state`/reason/time fields, thread ids, and argument-error messages; forwarded **content** (replies) is not length-capped, while diagnostic fields (titles, reasons, ids) are capped.

**Default workspace**: new threads land in a throwaway session workspace unless a default is pinned. Pin one with `$ALMA_PC_WORKSPACE_ID` — for example a WSL-backed workspace on the host (UNC path `\\wsl.localhost\<distro>\home\<user>\agent\<name>`), so dispatched work lives in one findable place instead of Windows-side session folders. `ask_agent` / `ask_agent_sync` accept `--workspace-id <id>` to override per call, or `--workspace-id none` to force a session workspace. Note: Alma's `POST /api/workspaces` only registers a workspace; the directory must exist on the host first or the file API returns ENOENT.

- `probe` — open the tunnel and `GET /api/health` on the PC. Prints the probe JSON with host-controlled strings/keys scrubbed of pairing-link shapes (and never treats an explicitly unhealthy response as healthy).

```text
python3 connector/bin/client.py probe
```

- `list_threads [--limit N]` — `GET /api/threads?fields=list`, printed as a slim list of `id`, `title`, `isGenerating`, `lastActivityAt`.

```text
python3 connector/bin/client.py list_threads --limit 10
```

- `ask_agent --task "..."` (or `--task-file <path>`) — create a **new** thread on the PC Alma, send the task as its first message (exactly one send attempt), and return `{"thread_id": ..., "created_new_thread": true, "sent": true, "write_result": "confirmed"}` at once. Every new task gets its own thread; never reuse an old one. Only to continue the same matter, pass `--thread-id <id>` explicitly, which sends to that existing thread instead of creating one. Optional `--title`, `--model`, `--effort` pass through to the PC Alma. `--task-file` is refused if it names the pairing file — checked by file identity (device + inode), so symlink or hardlink aliases of it are refused too — and any task text (or `--title` / `--model`) containing a pairing link is refused.

```text
python3 connector/bin/client.py ask_agent --task "<task text>"
```

- `thread_status --thread-id <id>` — report `busy`, `isGenerating`, `state` (`running` / `done` / `error` / `stopped` / `idle`), busy `reasons`, and `message_count`, from `GET /api/threads/:id/run-status` plus the message page total.

```text
python3 connector/bin/client.py thread_status --thread-id <id>
```

- `thread_result --thread-id <id>` — print the thread's most recent assistant reply in full (reply content is not length-capped; only pairing-link-shaped content is scrubbed out of it), extracted from the stored messages across all pages (falling back to the run-status reply). This is a plain read: the reply is the latest one in the thread, not bound to any particular turn.

```text
python3 connector/bin/client.py thread_result --thread-id <id>
```

- `ask_agent_sync --task "..." --timeout <sec>` — `ask_agent` plus polling, under **one absolute deadline shared by every stage** (thread creation, the pre-send baseline read, the send, polling, the reply fetch including every paginated read, and the final reply's scrubbing/serialization). No stage may issue a request after the deadline: if the baseline read alone consumes the budget, the task is **never sent**; if reply processing crosses the deadline after the reply was read, the outcome is a timeout, not a success. It succeeds only when the host reports `state: "done"` **and** a reply is bound to this call's send by server-side evidence: the matching user message row (exact task text among the rows considered) must be **unique** — two concurrent identical-text tasks are ambiguous and neither is confirmed; the candidate is the **final** non-empty assistant row after that user row (before any next user row), so a staged/progress assistant message is never reported as the complete final reply; when message ids are available its id must equal the run-status `reply.messageId` and differ from the pre-send baseline reply id. If BOTH the pre-send baseline message count and baseline reply id are unavailable, attribution is impossible and the result is unconfirmed (a historical same-text turn can never masquerade as this run). Anything weaker — another turn's reply, a pre-send reply, an ambiguous concurrent task, a staged reply, missing ids with no positional proof — is `WRITE_UNCONFIRMED` (exit 1), never a guessed success; there is deliberately no time-proximity fallback. Success prints `{"thread_id": ..., "state": "done", "reply": "...", "write_result": "confirmed"}`. `stopped`, `error`, malformed status responses, an unencodable final reply, and an unattributable reply are failures (exit 1), not successes, and still carry `thread_id` (when known) and `write_result`; known `http_status` and the original `category` are preserved on failures after an HTTP status was learned. Default timeout 300 s. A timeout in **any** stage — whether the CLI reports a structured `TIMEOUT` or the local subprocess deadline fires — exits 124 and prints `{"state": "timeout", "timed_out": true, "stage": ..., "thread_id": ..., "write_result": ..., "category": "TIMEOUT"}` plus `http_status` when one was already learned (thread id present whenever one is known; a send-stage timeout reports `write_result: "unknown"`). A timeout only means **no confirmed result arrived within the budget; the remote state was not verified**. Follow up with `thread_status` / `thread_result` on that same thread id, never resend.

```text
python3 connector/bin/client.py ask_agent_sync --task "<task text>" --timeout 600
```

## How the thread API maps (audited from the Alma source)

- Create a thread: `POST /api/threads` with `{"title": ...}` (title required; `model`, `reasoningEffort`, `workspaceId` optional). The response is the thread object with its `id`.
- Send a message: `POST /api/threads/:id/send` with `{"text": ...}` (body passed to alma-remote on stdin). While the thread is mid-turn the server answers 409; the helper reports that as `write_result: "rejected"` (a 4xx — the write provably did not land) with the thread id and **never retries** — query the thread state and decide explicitly. (The official Alma CLI retries 409s; this helper deliberately does not, because its contract is that no write is ever replayed automatically.) Send success is only counted on a 2xx answer with the host's explicit `{"ok": true}`; a 3xx is never success and a 5xx is `unknown`, not `rejected`. The send response carries no message id; the strongest attribution signals available are the stored message rows' server `id`s and the run-status `reply.messageId`, which is what `ask_agent_sync` binds on.
- Generation state: `GET /api/threads/:id/run-status?reply=1` returns `busy`, `state`, `reasons`, `activity`, and with `reply=1` the last reply as `{messageId, text, createdAt}`.
- Read messages: `GET /api/threads/:id/messages?page=1&limit=N&offset=M` returns `{messages, total, hasMore, nextOffset}` in chronological order; each row's `message` is a JSON string or object whose text parts are `parts[]` entries of type `text`.

## Recover from errors

- The tunnel cannot open (alma-remote category `CONNECT_FAILED`): no HTTP response was received, so the cause is **not established** — possibilities include the PC being offline, asleep, or its Alma Desktop not running / Remote Access off, but also local network, proxy, TLS, or relay failures. The relay cannot wake the PC. Check the PC and Alma first, then probe again. (Alma has a "keep this computer awake" setting on the host.) Do not state "the PC is offline" as a fact from this error alone.
- Handshake authentication failure (`AUTH_FAILED`): the pairing link no longer matches the PC — a regenerated code or a relay switch are the likely causes, not the only possible ones. Re-pair as described under Credentials; do not retry with variations of the link.
- `ask_agent_sync` exits 124: the local deadline expired without a confirmed result; that says nothing definitive about what the task is doing on the PC. Poll `thread_status` on the returned thread id and read `thread_result` when it finishes. Never resend the task.
- A write reported as `write_result: "unknown"` (5xx, 3xx, transport failure or timeout at the send stage): the write may still have landed. Read `thread_status` / `list_threads` before deciding anything; do not blindly repeat the send. Only a `rejected` write (host 4xx, including 409) definitely did not land; retrying it is a new explicit decision, and the helper will not do it for you.
- `thread_result` says there is no assistant reply yet: the turn may still be running, may have ended in error or been stopped, or the reply may not be readable yet. Check `thread_status`; its `state` and `error` fields say which.

## Limits

- The PC Alma runs tasks with its own model configuration. This connector does not choose or pay for models unless `--model` / `--effort` are passed.
- Every helper call opens a fresh relay tunnel (about 2 s). `ask_agent_sync` polls over separate calls, so very long tasks are better driven with `ask_agent` plus spaced `thread_status` checks.
- The tunnel reaches the PC Alma's HTTP API only. It is not a shell, file, or screen channel to the PC.
- The PC must be awake with Alma Desktop running and Remote Access on. Sleep, shutdown, or quitting Alma makes every command fail at the tunnel step.
