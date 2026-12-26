#!/usr/bin/env python3
"""State-machine and safety tests for custom.alma-pc's client.py.

A fake alma-remote executable (driven by a JSON scenario file) stands in
for the real CLI, implementing the structured status-line contract. The
tests assert, among other things:
  - every write is attempted at most once (409 / unknown outcomes are
    reported, never resent);
  - ask_agent_sync honours one deadline and exits 124 with the thread id;
  - old replies, stopped states and malformed responses are not success;
  - task input that is / contains a pairing link is refused before any
    subprocess runs, and task text never travels on the child argv;
  - host-controlled error text is scrubbed of pairing-link-shaped content.

Run: python3 -m unittest discover -s test -v   (from the connector dir)
"""

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

CONNECTOR_DIR = Path(__file__).resolve().parents[1]
CLIENT = CONNECTOR_DIR / "bin" / "client.py"

# Obviously fake test credential (the word FAKE repeated), never a real one.
FAKE_CODE = "FAKE" * 10 + "FAK"
FAKE_LINK = f"alma://connect?u=https://relay-x.example&k={FAKE_CODE}&e2e=1"

FAKE_ALMA_REMOTE = r'''
import json, os, sys, time

scenario = json.load(open(os.environ["FAKE_AR_SCENARIO"]))
log_path = os.environ["FAKE_AR_LOG"]
argv = sys.argv[1:]
stdin_text = ""
if "--body-stdin" in argv:
    stdin_text = sys.stdin.read()
with open(log_path, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": argv, "stdin": stdin_text}) + "\n")

state_path = os.environ["FAKE_AR_SCENARIO"] + ".state"
try:
    state = json.load(open(state_path))
except Exception:
    state = {}
key = None
response = None
if argv and argv[0] == "probe":
    key = "probe"
else:
    key = argv[1] + " " + argv[2] if len(argv) > 2 else " ".join(argv)
for rule in scenario["rules"]:
    if rule["match"] == key:
        idx = state.get(key, 0)
        responses = rule["responses"]
        response = responses[min(idx, len(responses) - 1)]
        state[key] = idx + 1
        break
json.dump(state, open(state_path, "w"))
if response is None:
    sys.stderr.write("fake alma-remote: no rule for " + str(key) + "\n")
    sys.exit(9)
if response.get("sleep"):
    time.sleep(response["sleep"])
body = response.get("body", "")
sys.stdout.write(body if isinstance(body, str) else json.dumps(body))
if "status_line" in response:
    sys.stderr.write("alma-remote-status: " + response["status_line"] + "\n")
elif "error_category" in response:
    line = {"kind": "error", "category": response["error_category"]}
    if "error_status" in response:
        line["status"] = response["error_status"]
    sys.stderr.write("alma-remote-status: " + json.dumps(line) + "\n")
elif "status" in response:
    sys.stderr.write('alma-remote-status: {"kind":"http","status":%d,"ms":1}\n' % response["status"])
sys.exit(response.get("exit", 0))
'''


def http_ok(body):
    return {"exit": 0, "status": 200, "body": body}


def http_error(status, body):
    return {"exit": 1, "status": status, "body": body}


def msg_row(role, text, row_id=None):
    row = {"role": role, "content": text}
    if row_id is not None:
        row["id"] = row_id
    return row


def page(total, rows):
    return {"messages": rows, "total": total, "hasMore": False, "nextOffset": None}


class ClientTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.fake = self.dir / "fake-alma-remote"
        self.fake.write_text("#!/usr/bin/env python3\n" + FAKE_ALMA_REMOTE, encoding="utf-8")
        self.fake.chmod(0o755)
        self.scenario = self.dir / "scenario.json"
        self.log = self.dir / "calls.jsonl"

    def tearDown(self):
        self.tmp.cleanup()

    def run_client(self, args, rules, extra_env=None):
        self.scenario.write_text(json.dumps({"rules": rules}), encoding="utf-8")
        env = {
            **os.environ,
            "ALMA_REMOTE_BIN": str(self.fake),
            "ALMA_PC_POLL_SEC": "0.2",
            "FAKE_AR_SCENARIO": str(self.scenario),
            "FAKE_AR_LOG": str(self.log),
        }
        if extra_env:
            env.update(extra_env)
        proc = subprocess.run(
            [sys.executable, str(CLIENT), *args],
            capture_output=True,
            text=True,
            env=env,
            timeout=60,
        )
        calls = []
        if self.log.exists():
            calls = [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines() if line.strip()]
        return proc, calls

    @staticmethod
    def calls_to(calls, method, path_part):
        return [c for c in calls if len(c["argv"]) > 2 and c["argv"][1] == method and path_part in c["argv"][2]]


CREATE_OK = {"match": "POST /api/threads", "responses": [http_ok({"id": "th_test_1"})]}
SEND_OK = {"match": "POST /api/threads/th_test_1/send", "responses": [http_ok({"ok": True, "model": "fake-model"})]}
COUNT_0 = {"match": "GET /api/threads/th_test_1/messages?page=1&limit=1&offset=0", "responses": [http_ok(page(0, []))]}


class WriteOnceTests(ClientTestCase):
    def test_send_409_is_rejected_and_never_resent(self):
        rules = [CREATE_OK, COUNT_0,
                 {"match": "POST /api/threads/th_test_1/send", "responses": [http_error(409, {"error": "thread is busy"})]}]
        proc, calls = self.run_client(["ask_agent", "--task", "hello"], rules)
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "rejected")
        self.assertEqual(out["http_status"], 409)
        self.assertEqual(out["thread_id"], "th_test_1")
        self.assertEqual(len(self.calls_to(calls, "POST", "/send")), 1)
        creates = [c for c in calls if len(c["argv"]) > 2 and c["argv"][1] == "POST" and c["argv"][2] == "/api/threads"]
        self.assertEqual(len(creates), 1)

    def test_send_unknown_outcome_is_reported_not_resent(self):
        rules = [CREATE_OK, COUNT_0,
                 {"match": "POST /api/threads/th_test_1/send",
                  "responses": [{"exit": 3, "error_category": "TIMEOUT", "body": ""}]}]
        proc, calls = self.run_client(["ask_agent", "--task", "hello"], rules)
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(out["thread_id"], "th_test_1")
        self.assertEqual(len(self.calls_to(calls, "POST", "/send")), 1)

    def test_malformed_thread_id_is_rejected_before_send(self):
        rules = [{"match": "POST /api/threads", "responses": [http_ok({"id": "bad id with spaces"})]}]
        proc, calls = self.run_client(["ask_agent", "--task", "hello"], rules)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(len(self.calls_to(calls, "POST", "/send")), 0)
        self.assertNotIn("Traceback", proc.stderr)

    def test_task_text_travels_on_stdin_not_argv(self):
        rules = [CREATE_OK, COUNT_0, SEND_OK]
        proc, calls = self.run_client(["ask_agent", "--task", "SECRET TASK TEXT"], rules)
        self.assertEqual(proc.returncode, 0)
        for call in calls:
            for arg in call["argv"]:
                self.assertNotIn("SECRET TASK TEXT", arg)
        send_calls = self.calls_to(calls, "POST", "/send")
        self.assertEqual(len(send_calls), 1)
        self.assertIn("SECRET TASK TEXT", send_calls[0]["stdin"])

    def test_host_error_text_is_scrubbed(self):
        rules = [{"match": "POST /api/threads",
                  "responses": [http_error(400, {"error": f"bad request near {FAKE_LINK}"})]}]
        proc, _calls = self.run_client(["ask_agent", "--task", "hello"], rules)
        self.assertEqual(proc.returncode, 1)
        self.assertNotIn("alma://connect", proc.stdout + proc.stderr)
        self.assertNotIn(FAKE_CODE, proc.stdout + proc.stderr)


class SyncTests(ClientTestCase):
    def test_sync_timeout_exits_124_with_thread_id(self):
        rules = [CREATE_OK, COUNT_0, SEND_OK,
                 {"match": "GET /api/threads/th_test_1/run-status?reply=1",
                  "responses": [http_ok({"busy": True, "state": "running"})]}]
        proc, _calls = self.run_client(["ask_agent_sync", "--task", "hello", "--timeout", "2"], rules)
        self.assertEqual(proc.returncode, 124)
        out = json.loads(proc.stdout)
        self.assertEqual(out["state"], "timeout")
        self.assertEqual(out["thread_id"], "th_test_1")
        self.assertEqual(out["write_result"], "confirmed")

    def test_sync_success_requires_new_reply(self):
        count_rule = {"match": "GET /api/threads/th_test_1/messages?page=1&limit=1&offset=0",
                      "responses": [http_ok(page(0, [])), http_ok(page(2, [])), http_ok(page(2, []))]}
        page_rule = {"match": "GET /api/threads/th_test_1/messages?page=1&limit=2&offset=0",
                     "responses": [http_ok(page(2, [msg_row("user", "hello"), msg_row("assistant", "fresh reply")]))]}
        status_rule = {"match": "GET /api/threads/th_test_1/run-status?reply=1",
                       "responses": [http_ok({"busy": True, "state": "running"}),
                                     http_ok({"busy": False, "state": "done"})]}
        proc, _calls = self.run_client(
            ["ask_agent_sync", "--task", "hello", "--timeout", "30"],
            [CREATE_OK, SEND_OK, count_rule, page_rule, status_rule],
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out["state"], "done")
        self.assertEqual(out["reply"], "fresh reply")
        self.assertEqual(out["write_result"], "confirmed")

    def test_sync_old_reply_is_not_reported_as_success(self):
        tid = "th_old"
        rules = [
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=1&offset=0",
             "responses": [http_ok(page(1, [msg_row("assistant", "old reply text")]))]},
            {"match": f"POST /api/threads/{tid}/send", "responses": [http_ok({"ok": True})]},
            {"match": f"GET /api/threads/{tid}/run-status?reply=1",
             "responses": [http_ok({"busy": False, "state": "done"})]},
        ]
        proc, _calls = self.run_client(
            ["ask_agent_sync", "--task", "hello again", "--timeout", "30", "--thread-id", tid], rules)
        self.assertEqual(proc.returncode, 1)
        self.assertNotIn('"reply": "old reply text"', proc.stdout)

    def test_sync_stopped_is_not_success(self):
        tid = "th_stop"
        rules = [
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=1&offset=0", "responses": [http_ok(page(0, []))]},
            {"match": f"POST /api/threads/{tid}/send", "responses": [http_ok({"ok": True})]},
            {"match": f"GET /api/threads/{tid}/run-status?reply=1",
             "responses": [http_ok({"busy": False, "state": "stopped"})]},
        ]
        proc, _calls = self.run_client(
            ["ask_agent_sync", "--task", "hello", "--timeout", "30", "--thread-id", tid], rules)
        self.assertEqual(proc.returncode, 1)

    def test_sync_malformed_run_status_fails_cleanly(self):
        rules = [CREATE_OK, COUNT_0, SEND_OK,
                 {"match": "GET /api/threads/th_test_1/run-status?reply=1",
                  "responses": [http_ok([1, 2, 3])]}]
        proc, _calls = self.run_client(["ask_agent_sync", "--task", "hello", "--timeout", "30"], rules)
        self.assertEqual(proc.returncode, 1)
        self.assertNotIn("Traceback", proc.stderr)
        # Even a mid-poll operational failure carries write_result: the
        # send was confirmed, so the failure output says so.
        out = json.loads(proc.stderr)
        self.assertEqual(out["write_result"], "confirmed")
        self.assertEqual(out["category"], "INVALID_RESPONSE")


class TaskInputTests(ClientTestCase):
    def test_task_file_pointing_at_pairing_file_is_refused(self):
        home = self.dir / "home"
        pairing = home / ".config" / "alma-remote" / "pairing-link"
        pairing.parent.mkdir(parents=True)
        pairing.write_text(FAKE_LINK, encoding="utf-8")
        proc, calls = self.run_client(
            ["ask_agent", "--task-file", str(pairing)], [], extra_env={"HOME": str(home)})
        self.assertEqual(proc.returncode, 2)
        self.assertEqual(calls, [])

    def test_task_text_containing_pairing_link_is_refused(self):
        proc, calls = self.run_client(["ask_agent", "--task", f"please use {FAKE_LINK}"], [])
        self.assertEqual(proc.returncode, 2)
        self.assertEqual(calls, [])

    def test_task_file_symlink_to_pairing_file_is_refused(self):
        home = self.dir / "home"
        pairing = home / ".config" / "alma-remote" / "pairing-link"
        pairing.parent.mkdir(parents=True)
        pairing.write_text(FAKE_LINK, encoding="utf-8")
        alias = self.dir / "innocent-name.txt"
        alias.symlink_to(pairing)
        proc, calls = self.run_client(
            ["ask_agent", "--task-file", str(alias)], [], extra_env={"HOME": str(home)})
        self.assertEqual(proc.returncode, 2)
        self.assertEqual(calls, [])

    def test_title_containing_pairing_link_is_refused(self):
        proc, calls = self.run_client(["ask_agent", "--task", "hello", "--title", FAKE_LINK], [])
        self.assertEqual(proc.returncode, 2)
        self.assertEqual(calls, [])


class TriStateTests(ClientTestCase):
    """Write outcomes must align with HTTP semantics: confirmed only on
    2xx + explicit ok; rejected only on 4xx; 5xx/3xx/garbled transports
    are unknown, and any learned HTTP status is preserved."""

    def test_send_302_is_not_confirmed(self):
        rules = [CREATE_OK, COUNT_0,
                 {"match": "POST /api/threads/th_test_1/send",
                  "responses": [{"exit": 0, "status": 302, "body": {"ok": True}}]}]
        proc, calls = self.run_client(["ask_agent", "--task", "hello"], rules)
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(out["http_status"], 302)
        self.assertEqual(len(self.calls_to(calls, "POST", "/send")), 1)

    def test_send_500_is_unknown_not_rejected(self):
        rules = [CREATE_OK, COUNT_0,
                 {"match": "POST /api/threads/th_test_1/send",
                  "responses": [http_error(500, {"error": "internal error"})]}]
        proc, calls = self.run_client(["ask_agent", "--task", "hello"], rules)
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(out["http_status"], 500)
        self.assertEqual(len(self.calls_to(calls, "POST", "/send")), 1)

    def test_error_status_line_status_is_preserved(self):
        rules = [{"match": "POST /api/threads",
                  "responses": [{"exit": 2, "error_category": "SENSITIVE_CONTENT", "error_status": 409, "body": ""}]}]
        proc, _calls = self.run_client(["ask_agent", "--task", "hello"], rules)
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(out["http_status"], 409)
        self.assertEqual(out["category"], "SENSITIVE_CONTENT")

    def test_missing_status_fields_are_not_confirmed(self):
        rules = [CREATE_OK, COUNT_0,
                 {"match": "POST /api/threads/th_test_1/send",
                  "responses": [{"exit": 0, "status_line": '{"kind":"http"}', "body": {"ok": True}}]}]
        proc, calls = self.run_client(["ask_agent", "--task", "hello"], rules)
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(len(self.calls_to(calls, "POST", "/send")), 1)

    def test_exit_code_contradicting_status_is_not_confirmed(self):
        rules = [CREATE_OK, COUNT_0,
                 {"match": "POST /api/threads/th_test_1/send",
                  "responses": [{"exit": 0, "status": 500, "body": {"ok": True}}]}]
        proc, _calls = self.run_client(["ask_agent", "--task", "hello"], rules)
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(out["http_status"], 500)


def cli_timeout_response():
    return {"exit": 3, "error_category": "TIMEOUT", "body": ""}


class SyncStageTimeoutTests(ClientTestCase):
    """A timeout in ANY sync stage (CLI structured TIMEOUT or subprocess
    timeout) exits 124, keeps the thread id, and never sends late."""

    def test_sync_cli_timeout_at_create_exits_124(self):
        rules = [{"match": "POST /api/threads", "responses": [cli_timeout_response()]}]
        proc, _calls = self.run_client(["ask_agent_sync", "--task", "hello", "--timeout", "30"], rules)
        self.assertEqual(proc.returncode, 124)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(out["stage"], "create_thread")

    def test_sync_cli_timeout_at_send_exits_124_with_id(self):
        rules = [CREATE_OK, COUNT_0,
                 {"match": "POST /api/threads/th_test_1/send", "responses": [cli_timeout_response()]}]
        proc, calls = self.run_client(["ask_agent_sync", "--task", "hello", "--timeout", "30"], rules)
        self.assertEqual(proc.returncode, 124)
        out = json.loads(proc.stdout)
        self.assertEqual(out["thread_id"], "th_test_1")
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(len(self.calls_to(calls, "POST", "/send")), 1)

    def test_sync_cli_timeout_at_poll_exits_124_with_id(self):
        rules = [CREATE_OK, COUNT_0, SEND_OK,
                 {"match": "GET /api/threads/th_test_1/run-status?reply=1",
                  "responses": [http_ok({"busy": False, "state": "idle"}), cli_timeout_response()]}]
        proc, _calls = self.run_client(["ask_agent_sync", "--task", "hello", "--timeout", "30"], rules)
        self.assertEqual(proc.returncode, 124)
        out = json.loads(proc.stdout)
        self.assertEqual(out["thread_id"], "th_test_1")
        self.assertEqual(out["stage"], "poll")

    def test_sync_cli_timeout_at_reply_fetch_exits_124_with_id(self):
        count_rule = {"match": "GET /api/threads/th_test_1/messages?page=1&limit=1&offset=0",
                      "responses": [http_ok(page(0, [])), cli_timeout_response()]}
        status_rule = {"match": "GET /api/threads/th_test_1/run-status?reply=1",
                       "responses": [http_ok({"busy": False, "state": "idle"}),
                                     http_ok({"busy": False, "state": "done"})]}
        proc, _calls = self.run_client(
            ["ask_agent_sync", "--task", "hello", "--timeout", "30"],
            [CREATE_OK, SEND_OK, count_rule, status_rule])
        self.assertEqual(proc.returncode, 124)
        out = json.loads(proc.stdout)
        self.assertEqual(out["thread_id"], "th_test_1")
        self.assertEqual(out["stage"], "reply")

    def test_sync_baseline_timeout_sends_nothing(self):
        tid = "th_base"
        rules = [{"match": f"GET /api/threads/{tid}/messages?page=1&limit=1&offset=0",
                  "responses": [{"sleep": 5, "exit": 0, "status": 200, "body": page(0, [])}]}]
        proc, calls = self.run_client(
            ["ask_agent_sync", "--task", "hello", "--timeout", "1", "--thread-id", tid], rules)
        self.assertEqual(proc.returncode, 124)
        self.assertEqual(len(self.calls_to(calls, "POST", "/send")), 0)

    def test_sync_send_subprocess_timeout_is_124_with_unknown_write(self):
        rules = [CREATE_OK, COUNT_0,
                 {"match": "POST /api/threads/th_test_1/send",
                  "responses": [{"sleep": 5, "exit": 0, "status": 200, "body": {"ok": True}}]}]
        proc, _calls = self.run_client(["ask_agent_sync", "--task", "hello", "--timeout", "2"], rules)
        self.assertEqual(proc.returncode, 124)
        out = json.loads(proc.stdout)
        self.assertEqual(out["thread_id"], "th_test_1")
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(out["stage"], "send")

    def test_sync_cumulative_pages_over_deadline_no_success(self):
        tid = "th_pg"
        count_rule = {"match": f"GET /api/threads/{tid}/messages?page=1&limit=1&offset=0",
                      "responses": [http_ok(page(0, [])), http_ok(page(250, []))]}
        status_rule = {"match": f"GET /api/threads/{tid}/run-status?reply=1",
                       "responses": [http_ok({"busy": False, "state": "idle"}),
                                     http_ok({"busy": False, "state": "done"})]}
        send_rule = {"match": f"POST /api/threads/{tid}/send", "responses": [http_ok({"ok": True})]}
        page_rules = []
        for offset, n in ((0, 100), (100, 100), (200, 50)):
            page_rules.append({
                "match": f"GET /api/threads/{tid}/messages?page=1&limit={n}&offset={offset}",
                "responses": [{"sleep": 0.45, "exit": 0, "status": 200,
                               "body": page(250, [msg_row("user", "hello") for _ in range(n)])}],
            })
        proc, _calls = self.run_client(
            ["ask_agent_sync", "--task", "hello", "--timeout", "1", "--thread-id", tid],
            [count_rule, status_rule, send_rule, *page_rules])
        self.assertEqual(proc.returncode, 124)
        self.assertNotIn('"state": "done"', proc.stdout)


class SyncAttributionTests(ClientTestCase):
    """Replies are bound to this run's send by server message ids and row
    order; other turns' replies and pre-send replies are unconfirmed."""

    def _run_attribution(self, tid, count_responses, page_rule, status_responses):
        rules = [
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=1&offset=0", "responses": count_responses},
            {"match": f"POST /api/threads/{tid}/send", "responses": [http_ok({"ok": True})]},
            {"match": f"GET /api/threads/{tid}/run-status?reply=1", "responses": status_responses},
            page_rule,
        ]
        return self.run_client(
            ["ask_agent_sync", "--task", "hello", "--timeout", "30", "--thread-id", tid], rules)

    def test_sync_other_task_reply_not_attributed(self):
        tid = "th_c"
        proc, _calls = self._run_attribution(
            tid,
            [http_ok(page(1, [msg_row("assistant", "earlier reply", "m_old")])), http_ok(page(3, []))],
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=2&offset=1",
             "responses": [http_ok(page(3, [msg_row("user", "someone else's task", "u_other"),
                                            msg_row("assistant", "other reply", "m_other")]))]},
            [http_ok({"busy": False, "state": "done", "reply": {"messageId": "m_old", "text": "earlier reply"}}),
             http_ok({"busy": False, "state": "done", "reply": {"messageId": "m_other", "text": "other reply"}})],
        )
        self.assertEqual(proc.returncode, 1)
        self.assertNotIn('"reply": "other reply"', proc.stdout)

    def test_sync_old_reply_before_user_not_attributed(self):
        tid = "th_d"
        proc, _calls = self._run_attribution(
            tid,
            [http_ok(page(1, [msg_row("assistant", "earlier reply", "m_prev")])), http_ok(page(3, []))],
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=2&offset=1",
             "responses": [http_ok(page(3, [msg_row("assistant", "old reply", "m_old2"),
                                            msg_row("user", "hello", "u_ours")]))]},
            [http_ok({"busy": False, "state": "done", "reply": {"messageId": "m_prev", "text": "earlier reply"}}),
             http_ok({"busy": False, "state": "done", "reply": {"messageId": "m_old2", "text": "old reply"}})],
        )
        self.assertEqual(proc.returncode, 1)
        self.assertNotIn('"reply": "old reply"', proc.stdout)

    def test_sync_success_with_server_ids(self):
        tid = "th_e"
        proc, _calls = self._run_attribution(
            tid,
            [http_ok(page(0, [])), http_ok(page(2, []))],
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=2&offset=0",
             "responses": [http_ok(page(2, [msg_row("user", "hello", "u_1"),
                                            msg_row("assistant", "fresh reply", "m_new")]))]},
            [http_ok({"busy": False, "state": "idle"}),
             http_ok({"busy": False, "state": "done", "reply": {"messageId": "m_new", "text": "fresh reply"}})],
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out["state"], "done")
        self.assertEqual(out["reply"], "fresh reply")
        self.assertEqual(out["write_result"], "confirmed")


class R1DeadlineTests(ClientTestCase):
    """Acceptance 1: a final reply whose scrub/serialization crosses the
    deadline must not report success."""

    def _load_module(self):
        spec = importlib.util.spec_from_file_location(f"client_r1_{id(self)}", CLIENT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.ALMA_REMOTE = self.fake
        module.POLL_SEC = 0.05
        return module

    def test_reply_processing_past_deadline_is_timeout(self):
        count_rule = {"match": "GET /api/threads/th_test_1/messages?page=1&limit=1&offset=0",
                      "responses": [http_ok(page(0, [])), http_ok(page(2, []))]}
        page_rule = {"match": "GET /api/threads/th_test_1/messages?page=1&limit=2&offset=0",
                     "responses": [http_ok(page(2, [msg_row("user", "hello", "u_1"),
                                                     msg_row("assistant", "fresh reply", "m_new")]))]}
        status_rule = {"match": "GET /api/threads/th_test_1/run-status?reply=1",
                       "responses": [http_ok({"busy": True, "state": "running"}),
                                     http_ok({"busy": False, "state": "done",
                                              "reply": {"messageId": "m_new", "text": "fresh reply"}})]}
        rules = [CREATE_OK, SEND_OK, count_rule, page_rule, status_rule]
        self.scenario.write_text(json.dumps({"rules": rules}), encoding="utf-8")
        old_env = {k: os.environ.get(k) for k in ("FAKE_AR_SCENARIO", "FAKE_AR_LOG")}
        os.environ["FAKE_AR_SCENARIO"] = str(self.scenario)
        os.environ["FAKE_AR_LOG"] = str(self.log)
        try:
            module = self._load_module()
            original = module.scrub_content

            def slow_scrub(value):
                time.sleep(1.3)
                return original(value)

            module.scrub_content = slow_scrub
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = module.ask_agent_sync("hello", timeout_sec=1.0)
        finally:
            for key, value in old_env.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value
        self.assertEqual(code, 124, out.getvalue() + err.getvalue())
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["state"], "timeout")
        self.assertEqual(payload["thread_id"], "th_test_1")
        self.assertEqual(payload["write_result"], "confirmed")
        self.assertEqual(payload["stage"], "reply")


class R2BaselineFailureTests(ClientTestCase):
    """Acceptance 2: when both baseline count and baseline reply id are
    unavailable, a historical same-text turn must not be returned."""

    def test_historical_same_text_reply_not_returned(self):
        tid = "th_hist"
        rules = [
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=1&offset=0",
             "responses": [http_error(500, {"error": "count unavailable"}), http_ok(page(2, []))]},
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=2&offset=0",
             "responses": [http_ok(page(2, [msg_row("user", "hello", "u_old"),
                                            msg_row("assistant", "old reply", "m_old")]))]},
            {"match": f"POST /api/threads/{tid}/send", "responses": [http_ok({"ok": True})]},
            {"match": f"GET /api/threads/{tid}/run-status?reply=1",
             "responses": [http_error(500, {"error": "status unavailable"}),
                           http_ok({"busy": False, "state": "done",
                                    "reply": {"messageId": "m_old", "text": "old reply"}})]},
        ]
        proc, _calls = self.run_client(
            ["ask_agent_sync", "--task", "hello", "--timeout", "30", "--thread-id", tid], rules)
        self.assertEqual(proc.returncode, 1)
        self.assertNotIn('"reply": "old reply"', proc.stdout)


class R3ConcurrentIdenticalTests(ClientTestCase):
    """Acceptance 3: two concurrent identical-text tasks cannot be bound
    by taking the first same-text message."""

    def test_two_identical_user_turns_are_ambiguous(self):
        tid = "th_conc"
        rules = [
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=1&offset=0",
             "responses": [http_ok(page(0, [])), http_ok(page(4, []))]},
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=4&offset=0",
             "responses": [http_ok(page(4, [msg_row("user", "hello", "u_1"),
                                            msg_row("assistant", "first reply", "m_a"),
                                            msg_row("user", "hello", "u_2"),
                                            msg_row("assistant", "second reply", "m_b")]))]},
            {"match": f"POST /api/threads/{tid}/send", "responses": [http_ok({"ok": True})]},
            {"match": f"GET /api/threads/{tid}/run-status?reply=1",
             "responses": [http_ok({"busy": False, "state": "idle"}),
                           http_ok({"busy": False, "state": "done",
                                    "reply": {"messageId": "m_a", "text": "first reply"}})]},
        ]
        proc, _calls = self.run_client(
            ["ask_agent_sync", "--task", "hello", "--timeout", "30", "--thread-id", tid], rules)
        self.assertEqual(proc.returncode, 1)
        self.assertNotIn('"reply": "first reply"', proc.stdout)


class StagedReplyTests(ClientTestCase):
    """Acceptance 4: staged and final assistant rows after one user turn
    must resolve to the final reply, never the staged content."""

    def test_staged_reply_not_reported_as_final(self):
        tid = "th_stage"
        rules = [
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=1&offset=0",
             "responses": [http_ok(page(0, [])), http_ok(page(3, []))]},
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=3&offset=0",
             "responses": [http_ok(page(3, [msg_row("user", "hello", "u_1"),
                                            msg_row("assistant", "working on it", "m_stage"),
                                            msg_row("assistant", "final answer", "m_final")]))]},
            {"match": f"POST /api/threads/{tid}/send", "responses": [http_ok({"ok": True})]},
            {"match": f"GET /api/threads/{tid}/run-status?reply=1",
             "responses": [http_ok({"busy": False, "state": "idle"}),
                           http_ok({"busy": False, "state": "done",
                                    "reply": {"messageId": "m_final", "text": "final answer"}})]},
        ]
        proc, _calls = self.run_client(
            ["ask_agent_sync", "--task", "hello", "--timeout", "30", "--thread-id", tid], rules)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out["reply"], "final answer")
        self.assertNotEqual(out["reply"], "working on it")


class R4StrictHttpTests(ClientTestCase):
    """Acceptance 5: only real 2xx responses can confirm a write."""

    def _send_with_status(self, response):
        rules = [CREATE_OK, COUNT_0,
                 {"match": "POST /api/threads/th_test_1/send", "responses": [response]}]
        return self.run_client(["ask_agent", "--task", "hello"], rules)

    def test_http_101_not_confirmed(self):
        proc, _calls = self._send_with_status({"exit": 0, "status": 101, "body": {"ok": True}})
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(out["http_status"], 101)

    def test_http_0_not_confirmed(self):
        proc, _calls = self._send_with_status({"exit": 0, "status": 0, "body": {"ok": True}})
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(out["http_status"], 0)

    def test_negative_http_status_not_confirmed(self):
        proc, _calls = self._send_with_status({"exit": 0, "status": -1, "body": {"ok": True}})
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(out["http_status"], -1)

    def test_missing_status_line_not_confirmed(self):
        proc, _calls = self._send_with_status({"exit": 0, "body": {"ok": True}})
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "unknown")


class R6HelperScrubTests(ClientTestCase):
    """Acceptance 7/8: helper argv/requests/outputs never carry a
    pairing-link-shaped value, including probe/state/time/arg errors."""

    def test_probe_output_is_scrubbed(self):
        rules = [{"match": "probe", "responses": [{"exit": 0, "body": {
            "ok": True, "status": 200, "via": "relay",
            "name": f"host {FAKE_LINK}", "version": FAKE_LINK,
            "host": {"app": f"app {FAKE_LINK}", "nested": [FAKE_LINK]},
        }}]}]
        proc, _calls = self.run_client(["probe"], rules)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("alma://connect", proc.stdout + proc.stderr)
        self.assertNotIn(FAKE_CODE, proc.stdout + proc.stderr)

    def test_thread_status_state_and_reasons_are_scrubbed(self):
        tid = "th_s"
        rules = [
            {"match": f"GET /api/threads/{tid}/run-status?reply=1", "responses": [http_ok({
                "busy": False, "state": f"weird {FAKE_LINK}", "title": f"title {FAKE_LINK}",
                "reasons": [f"reason {FAKE_LINK}"], "error": f"err {FAKE_LINK}",
            })]},
            {"match": f"GET /api/threads/{tid}/messages?page=1&limit=1&offset=0",
             "responses": [http_ok(page(0, []))]},
        ]
        proc, _calls = self.run_client(["thread_status", "--thread-id", tid], rules)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("alma://connect", proc.stdout + proc.stderr)
        self.assertNotIn(FAKE_CODE, proc.stdout + proc.stderr)

    def test_list_threads_fallback_time_is_scrubbed(self):
        rules = [{"match": "GET /api/threads?fields=list", "responses": [http_ok([{
            "id": "th_x", "title": "t", "isGenerating": False,
            "metadata": {"chronology": {"lastUserMessageAt": f"bad {FAKE_LINK}"}},
        }])]}]
        proc, _calls = self.run_client(["list_threads"], rules)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("alma://connect", proc.stdout + proc.stderr)
        self.assertNotIn(FAKE_CODE, proc.stdout + proc.stderr)

    def test_credential_in_thread_id_or_workspace_is_rejected_without_argv(self):
        for args in (
            ["ask_agent", "--task", "hello", "--thread-id", FAKE_LINK],
            ["ask_agent", "--task", "hello", "--workspace-id", FAKE_LINK],
            ["ask_agent_sync", "--task", "hello", "--timeout", FAKE_LINK],
            ["ask_agent", "--task", "hello", "--limit", FAKE_LINK],
        ):
            proc, calls = self.run_client(args, [])
            self.assertEqual(proc.returncode, 2, args)
            self.assertEqual(calls, [], args)
            self.assertNotIn("alma://connect", proc.stdout + proc.stderr, args)
            self.assertNotIn(FAKE_CODE, proc.stdout + proc.stderr, args)


class R8EncodingTests(ClientTestCase):
    """Acceptance 10: after a confirmed send, an unencodable final reply
    must still report thread_id and write_result on the error path."""

    def test_unencodable_reply_keeps_thread_id_and_write_result(self):
        bad_page = (
            '{"messages": [{"role": "user", "content": "hello"}, '
            '{"role": "assistant", "content": "bad \\ud800 reply", "id": "m_new"}], '
            '"total": 2, "hasMore": false, "nextOffset": null}'
        )
        count_rule = {"match": "GET /api/threads/th_test_1/messages?page=1&limit=1&offset=0",
                      "responses": [http_ok(page(0, [])), http_ok(page(2, []))]}
        page_rule = {"match": "GET /api/threads/th_test_1/messages?page=1&limit=2&offset=0",
                     "responses": [{"exit": 0, "status": 200, "body": bad_page}]}
        status_rule = {"match": "GET /api/threads/th_test_1/run-status?reply=1",
                       "responses": [http_ok({"busy": False, "state": "idle"}),
                                     http_ok({"busy": False, "state": "done",
                                              "reply": {"messageId": "m_new", "text": "bad"}})]}
        proc, _calls = self.run_client(
            ["ask_agent_sync", "--task", "hello", "--timeout", "30"],
            [CREATE_OK, SEND_OK, count_rule, page_rule, status_rule])
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertEqual(proc.stdout.strip(), "")
        out = json.loads(proc.stderr)
        self.assertEqual(out["thread_id"], "th_test_1")
        self.assertEqual(out["write_result"], "confirmed")
        self.assertEqual(out["state"], "error")
        self.assertEqual(out["category"], "INVALID_RESPONSE")


class R9StatusCategoryTests(ClientTestCase):
    """Acceptance 11: learned HTTP status and original category survive
    business rejection, read errors and timeouts."""

    def test_send_200_without_ok_preserves_status(self):
        rules = [CREATE_OK, COUNT_0,
                 {"match": "POST /api/threads/th_test_1/send",
                  "responses": [http_ok({"ok": False})]}]
        proc, _calls = self.run_client(["ask_agent", "--task", "hello"], rules)
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stdout)
        self.assertEqual(out["write_result"], "unknown")
        self.assertEqual(out["category"], "WRITE_UNCONFIRMED")
        self.assertEqual(out["http_status"], 200)

    def test_sync_read_error_preserves_status_and_category(self):
        rules = [CREATE_OK, COUNT_0, SEND_OK,
                 {"match": "GET /api/threads/th_test_1/run-status?reply=1",
                  "responses": [http_ok([1, 2, 3])]}]
        proc, _calls = self.run_client(["ask_agent_sync", "--task", "hello", "--timeout", "30"], rules)
        self.assertEqual(proc.returncode, 1)
        out = json.loads(proc.stderr)
        self.assertEqual(out["category"], "INVALID_RESPONSE")
        self.assertEqual(out["http_status"], 200)
        self.assertEqual(out["thread_id"], "th_test_1")
        self.assertEqual(out["write_result"], "confirmed")

    def test_sync_timeout_after_status_preserves_status(self):
        rules = [CREATE_OK, COUNT_0, SEND_OK,
                 {"match": "GET /api/threads/th_test_1/run-status?reply=1",
                  "responses": [{"exit": 3, "error_category": "TIMEOUT", "error_status": 200, "body": ""}]}]
        proc, _calls = self.run_client(["ask_agent_sync", "--task", "hello", "--timeout", "30"], rules)
        self.assertEqual(proc.returncode, 124)
        out = json.loads(proc.stdout)
        self.assertEqual(out["state"], "timeout")
        self.assertEqual(out["category"], "TIMEOUT")
        self.assertEqual(out["http_status"], 200)
        self.assertEqual(out["thread_id"], "th_test_1")


if __name__ == "__main__":
    unittest.main()
