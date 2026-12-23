"""Exercise the shipped CLI and HTTP boundary without a real Crew or Desk."""

import http.client
import json
import os
import sqlite3
import subprocess
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
BINARY = ROOT / "target/debug/harnexus-desk"


class ServerTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = dict(os.environ, PATH=temp.name, HOME=temp.name, CODEX_THREAD_ID="fixture")
        self.report = self.root / "report.json"
        self.key = "manual:fixture"
        self.report.write_text(json.dumps({"reportThread": "fixture", "items": [
            {"key": self.key, "title": "Test", "group": "A", "summary": "Example"},
        ]}))
        self.cmd = [BINARY, "morning", "--desk", self.root, "--report", self.report]
        self.path = self.root / "runs/morning/fixture.sqlite3"

    def cli(self, *args, body="", ok=True):
        result = subprocess.run([*self.cmd, *args], env=self.env, capture_output=True,
                                text=True, input=body, timeout=10)
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        return result.stdout.strip()

    def serve(self):
        server = subprocess.Popen([*self.cmd, "serve"], env=self.env,
                                  text=True, stdout=subprocess.PIPE)
        self.addCleanup(server.stdout.close)
        self.addCleanup(server.wait, 5)
        self.addCleanup(server.terminate)
        self.url = server.stdout.readline().strip()
        self.assertTrue(self.url.startswith("http://127.0.0.1:"))
        self.addr = urlsplit(self.url)
        for _ in range(100):
            status, data = self.request("state")
            self.assertEqual(status, 200)
            if not json.loads(data)["refreshing"]:
                return
            time.sleep(0.05)
        self.fail("refresh timed out")

    def request(self, name, body=None, **headers):
        conn = http.client.HTTPConnection(self.addr.netloc, timeout=5)
        try:
            base = {"Origin": "http://" + self.addr.netloc, "Content-Type": "application/json"}
            path = name if name.startswith("/") else self.addr.path + name
            conn.request("GET" if body is None else "POST", path, body, {**base, **headers})
            result = conn.getresponse()
            self.assertEqual(result.getheader("Cache-Control"), "no-store")
            return result.status, result.read()
        finally:
            conn.close()

    def test_server_reuse_and_http_boundaries(self):
        self.serve()
        self.assertEqual(self.cli("start"), self.url)
        self.assertEqual(self.request("state", Host="attacker.test")[0], 403)
        self.assertEqual(self.request("/wrong/state")[0], 404)
        self.assertEqual(self.request("refresh", "{}", Origin="https://attacker.test")[0], 403)
        self.assertEqual(self.request("refresh", "{}", **{"Content-Type": "text/plain"})[0], 403)
        self.assertEqual(self.request("refresh", " " * 32768 + "{}")[0], 409)
        self.assertEqual(self.request("refresh", "[]")[0], 409)
        self.assertEqual(self.request("state")[0], 200)
        self.env["CODEX_THREAD_ID"] = "other"
        self.cli("question-list", ok=False)

    def test_recovery_does_not_resend_and_drafts_survive(self):
        self.cli("question-list")
        with sqlite3.connect(self.path) as db:
            db.execute("""INSERT INTO consultations
                (id,item,worker,body,mode,state,created,wire_format)
                VALUES ('id',?,'w','hello','相談','reserved',1,'raw')""", (self.key,))
            db.execute("INSERT INTO drafts VALUES (?, 'draft', '質問')", (self.key,))
        self.serve()
        state = json.loads(self.request("state")[1])
        self.assertEqual(state["drafts"][self.key]["body"], "draft")
        self.assertEqual(state["consultations"][0]["state"], "unknown")
        self.assertFalse((self.path.stat().st_mode & 0o077))

    def test_team_request_round_trip_and_repeated_reply(self):
        self.serve()
        ident = str(uuid.uuid4())
        payload = json.dumps({"id": ident, "items": [self.key], "body": "team question"})
        code, response = self.request("team", payload)
        self.assertEqual(code, 200, response)
        self.assertEqual(json.loads(self.cli("team-read"))["id"], ident)
        self.cli("team-reply", ident, body="answer")
        self.cli("team-reply", ident, body="different", ok=False)
        state = json.loads(self.request("state")[1])
        self.assertEqual(state["team"][0]["answer"], "answer")

    def test_claim_and_escalate_preserve_recipient_and_question(self):
        self.cli("question-list")
        args = (self.key, "w", "t", "q")
        with sqlite3.connect(self.path) as db:
            db.execute("INSERT INTO snapshots VALUES (?,?,'today',NULL)",
                       (self.key, json.dumps({"worker": {"thread": "w", "turnId": "t"}})))
            db.execute("INSERT INTO questions(item,worker,turn,id,data) VALUES (?,?,?,?,?)",
                       (*args, json.dumps({"recipient": "coordinator", "id": "q"})))
        self.cli("question-claim", *args)
        self.cli("question-claim", *args, ok=False)
        self.cli("question-escalate", *args, body=json.dumps(
            {"kind": "action", "text": "check", "notify": False}))
        self.cli("question-claim", *args, ok=False)
        question = json.loads(self.cli("question-list"))[0]
        self.assertEqual(question["data"]["recipient"], "person")
        self.assertEqual(question["state"], "open")

    def test_external_resolution_preserves_unread_and_other_question(self):
        self.cli("question-list")
        with sqlite3.connect(self.path) as db:
            db.execute("""INSERT INTO consultations
                (id,item,worker,turn,body,mode,state,created,decision)
                VALUES ('consult',?,'w','t','相談','相談','unread',1,'古い問い')""", (self.key,))
            for ident in ("resolved", "open"):
                db.execute("INSERT INTO questions(item,worker,turn,id,data) VALUES (?,?,?,?,?)",
                           (self.key, "w", "t", ident, json.dumps({"id": ident})))
        self.assertEqual(json.loads(self.cli("consultation-list"))[0]["id"], "consult")
        self.cli("consultation-resolve", "consult", body="別経路で回答し反映済み")
        self.assertEqual(json.loads(self.cli("consultation-list")), [])
        self.cli("question-resolve", self.key, "w", "t", "resolved", body="別経路で回答し反映済み")
        self.cli("question-resolve", self.key, "w", "t", "open", body="", ok=False)
        with sqlite3.connect(self.path) as db:
            self.assertEqual(db.execute("SELECT state FROM consultations").fetchone()[0], "unread")
            self.assertEqual(db.execute("SELECT evidence FROM consultation_resolutions").fetchone()[0],
                             "別経路で回答し反映済み")
            self.assertEqual(dict(db.execute("SELECT id,state FROM questions")),
                             {"resolved": "completed", "open": "open"})

    def test_crew_verdict_and_live_head_are_required(self):
        import sys

        key = self.key
        url = "https://github.com/example/desk/pull/1"
        head, base = "a" * 40, "b" * 40
        worker = "fixture-worker"
        for name in ("items", "requests"):
            (self.root / name).mkdir()
        (self.root / "items/manual_fixture.yaml").write_text(json.dumps(
            {"key": key, "worker_thread": worker, "pr": url}))
        (self.root / "requests/manual_fixture.json").write_text(json.dumps(
            {"taskId": "manual/fixture", "documentRefs": [], "completionTarget": "draft_pr"}))
        (self.root / "fixture-config.json").write_text(json.dumps({"delay": False}))
        self.env["DESK_FIXTURE_ROOT"] = str(self.root)
        stub = self.root / "cmd"
        stub.write_text(f"#!{sys.executable}\n" + (ROOT / "tests/fixtures/desk_stub.py").read_text())
        stub.chmod(0o700)
        for tool in ("yq", "gh-loupe", "harnexus-crew", "harnexus"):
            (self.root / tool).symlink_to(stub)
        review = {"worker": worker, "reviewer": "reviewer", "task": key, "pr": url,
                  "head": head, "base": base, "status": "answered", "verdict": "lgtm"}
        state_file = self.root / "state"
        state_file.write_text(json.dumps(review))
        self.serve()
        obs = json.loads(self.request("state")[1])["items"][0]["observation"]
        self.assertEqual(obs["review"]["verdict"], "passed")
        self.assertEqual(obs["pr"]["ciState"], "failure")
        self.assertNotEqual(obs.get("completion"), "verified")
        displayed = {"worker": worker, "pr": url, "head": "c" * 40, "base": base}
        payload = {"item": key, "id": str(uuid.uuid4()), "body": "question",
                   "mode": "相談", "displayed": displayed}
        self.assertEqual(self.request("send", json.dumps(payload))[0], 409)
        self.assertFalse((self.root / "sent.json").exists())
        (self.root / "fixture-config.json").write_text(json.dumps({"delay": False, "completed": True}))
        self.assertEqual(self.refresh_observation()["completion"], "verified")

        state_file.write_text(json.dumps(dict(review, head="c" * 40)))
        obs = self.refresh_observation()
        self.assertEqual(obs["review"]["verdict"], "unknown")
        self.assertNotEqual(obs.get("completion"), "verified")

        state_file.unlink()
        obs = self.refresh_observation()
        self.assertTrue(obs["reviewError"])
        self.assertNotEqual(obs.get("completion"), "verified")

    def test_ci_timeout_reassessed_and_new_head_does_not_inherit_evidence(self):
        import sys
        import shutil

        url = "https://github.com/example/desk/pull/1"
        head, base = "a" * 40, "b" * 40
        for name in ("items", "requests"):
            (self.root / name).mkdir()
        ledger = self.root / "items/manual_fixture.yaml"
        entry = {"key": self.key, "worker_thread": "fixture-worker", "pr": url,
                 "completion_target": "implementation"}
        ledger.write_text(json.dumps(entry))
        (self.root / "requests/manual_fixture.json").write_text(json.dumps(
            {"taskId": "manual/fixture", "documentRefs": [], "completionTarget": "implementation"}))
        config = self.root / "fixture-config.json"
        settings = {"delay": False, "stopped": True, "ci": "pending", "draft": True,
                    "merge": "CLEAN", "questionKnown": True}
        config.write_text(json.dumps(settings))
        self.env["DESK_FIXTURE_ROOT"] = str(self.root)
        stub = self.root / "cmd"
        stub.write_text(f"#!{sys.executable}\n" + (ROOT / "tests/fixtures/desk_stub.py").read_text())
        stub.chmod(0o700)
        for tool in ("yq", "gh-loupe", "harnexus-crew", "harnexus"):
            (self.root / tool).symlink_to(stub)
        (self.root / "state").write_text(json.dumps(
            {"worker": "fixture-worker", "reviewer": "reviewer", "task": self.key, "pr": url,
             "head": head, "base": base, "status": "answered", "verdict": "lgtm"}))
        self.serve()
        def column():
            program = """import {describe} from './frontend/src/features/report/report.ts';
import fs from 'node:fs';
const state=JSON.parse(fs.readFileSync(0));
console.log(describe(state,state.items[0]).column);"""
            result = subprocess.run([shutil.which("node"), "--input-type=module", "-e", program],
                                    cwd=ROOT, input=self.request("state")[1], capture_output=True,
                                    check=True)
            return result.stdout.decode().strip()

        initial = json.loads(self.request("state")[1])["items"][0]["observation"]
        self.assertEqual(initial["worker"]["completionTarget"], "implementation")
        self.assertNotEqual(initial.get("completion"), "verified")
        entry.update(completion_target="draft_pr", attempts=[{"result": "continue_sent"}])
        ledger.write_text(json.dumps(entry))
        settings["scope"] = "draft_pr"
        config.write_text(json.dumps(settings))
        self.assertEqual(self.refresh_observation()["draftPhase"], "ci_pending")
        self.assertEqual(column(), "ci")
        settings.update(completed=True, ci="success")
        config.write_text(json.dumps(settings))
        self.assertEqual(self.refresh_observation()["completion"], "verified")
        self.assertEqual(column(), "done")
        settings["reason"] = "観測したCIは成功したが、必須チェックの網羅性を確認できない"
        config.write_text(json.dumps(settings))
        self.assertEqual(self.refresh_observation()["completion"], "verified")
        settings["head"] = "c" * 40
        config.write_text(json.dumps(settings))
        current = self.refresh_observation()
        self.assertEqual(current["review"]["verdict"], "unknown")
        self.assertEqual(current["completion"], "unknown")
        self.assertNotEqual(column(), "done")
        entry["completion_target"] = "merge"
        ledger.write_text(json.dumps(entry))
        settings.update(head=head, stopped=False)
        config.write_text(json.dumps(settings))
        self.assertNotEqual(self.refresh_observation().get("completion"), "verified")
        self.assertEqual(column(), "ci")
        settings.update(stopped=True, ci="pending")
        config.write_text(json.dumps(settings))
        self.assertEqual(self.refresh_observation()["draftPhase"], "ci_pending")
        self.assertEqual(column(), "ci")
        settings.update(ci="success", prState="MERGED", draft=False)
        config.write_text(json.dumps(settings))
        self.refresh_observation()
        self.assertEqual(column(), "done")
        settings["reason"] = "必須チェックの照合保留。秘密情報が差分に残っているため作業を停止"
        config.write_text(json.dumps(settings))
        self.assertEqual(self.refresh_observation()["completion"], "stopped")
        self.assertEqual(column(), "stopped")

        entry["completion_target"] = "draft_pr"
        ledger.write_text(json.dumps(entry))
        settings.update(prState="OPEN", draft=True, reason="担当が確認を依頼")
        config.write_text(json.dumps(settings))
        self.assertEqual(self.refresh_observation()["completion"], "stopped")

        def assess(**fields):
            return json.loads(self.cli("assess", self.key, "fixture-worker", "fixture-turn",
                                       body=json.dumps({"outcome": "completed", "questions": [], **fields})))

        (self.root / "pause-once").touch()
        self.assertEqual(self.request("refresh", "{}")[0], 200)
        paused = self.root / "paused"
        for _ in range(100):
            if paused.exists():
                break
            time.sleep(0.05)
        self.assertTrue(paused.exists())
        self.assertEqual(assess()["completion"], "verified")
        self.assertEqual(column(), "done")
        paused.unlink()
        self.assertEqual(self.wait_for_refresh()["completion"], "verified")
        self.assertEqual(column(), "done")
        self.assertEqual(self.refresh_observation()["completion"], "verified")
        self.assertEqual(column(), "done")
        settings["head"] = "c" * 40
        config.write_text(json.dumps(settings))
        self.assertEqual(assess()["completion"], "unknown")
        self.assertNotEqual(column(), "done")
        self.assertNotIn("testEvidence", self.refresh_observation())

        review_file = self.root / "state"
        review_file.write_text(json.dumps(dict(json.loads(review_file.read_text()), head=settings["head"])))
        self.assertEqual(assess(commit=settings["head"])["completion"], "unknown")
        self.assertEqual(self.refresh_observation()["completion"], "unknown")
        self.assertNotEqual(column(), "done")

    def refresh_observation(self):
        self.assertEqual(self.request("refresh", "{}")[0], 200)
        return self.wait_for_refresh()

    def wait_for_refresh(self):
        for _ in range(100):
            state = json.loads(self.request("state")[1])
            if not state["refreshing"]:
                break
            time.sleep(0.05)
        self.assertFalse(state["refreshing"])
        return state["items"][0]["observation"]
