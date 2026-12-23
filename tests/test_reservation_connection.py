import json
import os
from pathlib import Path
import shlex
import sqlite3
import subprocess
import tempfile
import unittest
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]
HOST_SOURCE = os.environ.get("HARNEXUS_TEST_HOST_SOURCE")


class ReservationConnectionTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        fixture = json.loads((ROOT / "tests/fixtures/reservation-preview.json").read_text())
        fixture.update(mode="reservation", planId="plan-1", planRevision="revision-1")
        self.fixture = self.root / "plan.json"
        self.fixture.write_text(json.dumps(fixture))
        host = self.bin / "harnexus"
        host_command = ("bun --no-env-file " + shlex.quote(HOST_SOURCE)) if HOST_SOURCE else ("python3 " + shlex.quote(str(ROOT / "tests/fixtures/reservation_host_stub.py")))
        host.write_text('''#!/bin/sh
if [ "$2" = reservation-get ] && [ -f "$HOME/get-fails" ]; then
  exit 1
fi
if [ "$2" = reservation-propose ] && [ -f "$HOME/drop-before" ]; then
  exit 1
fi
if [ "$2" = reservation-propose ] && [ -f "$HOME/drop-response" ] && [ ! -f "$HOME/dropped" ]; then
  ''' + host_command + ''' "$@" > /dev/null
  touch "$HOME/dropped"
  exit 1
fi
exec ''' + host_command + ''' "$@"
''')
        host.chmod(0o700)
        crew = self.bin / "harnexus-crew"
        crew.write_text('#!/bin/sh\nexec python3 '+ shlex.quote(str(ROOT / "tests/fixtures/reservation_crew_stub.py")) + ' "$@"\n')
        crew.chmod(0o700)
        self.env = dict(os.environ, PATH=str(self.bin) + os.pathsep + os.environ["PATH"])
        self.process = None
        self.start()

    def start(self):
        self.process = subprocess.Popen([str(ROOT / "target/debug/harnexus-desk"), "reservation-connect", str(self.fixture), str(self.root)], env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.url = self.process.stdout.readline().strip()
        self.assertTrue(self.url.startswith("http://127.0.0.1:"), self.process.stderr.read() if self.process.poll() is not None else self.url)

    def stop(self):
        if self.process:
            self.process.terminate()
            self.process.communicate(timeout=5)
            self.process = None

    def tearDown(self):
        self.stop()
        self.temp.cleanup()

    def request(self, path, data=None):
        url = self.url + path
        headers = {}
        body = None
        if data is not None:
            body = json.dumps(data).encode()
            headers = {"Content-Type": "application/json", "Origin": self.url.rstrip("/").rsplit("/", 1)[0]}
        with urllib.request.urlopen(urllib.request.Request(url, data=body, headers=headers), timeout=20) as response:
            return json.load(response)

    def reservation_list(self, plan=None):
        return subprocess.run([str(ROOT / "target/debug/harnexus-desk"), "reservation-list", str(plan or self.fixture), str(self.root)], env=self.env, text=True, capture_output=True)

    def test_host_save_restart_change_and_cancel(self):
        self.assertNotEqual(self.reservation_list().returncode, 0)
        self.request("select", {"keys": ["gh:org/repo#7"]})
        empty = json.loads(self.reservation_list().stdout)
        self.assertEqual(empty["reservations"], [{"taskId":"org/repo#7", "reservationId":None, "revision":None, "status":"unknown"}])
        draft = {"startsAt":"2030-01-01T06:00:00+09:00","endsAt":"2030-01-01T07:00:00+09:00","expiresAt":"2030-01-01T08:00:00+09:00","slotLimit":2,"continuationLimit":1,"target":"research","operations":["research"],"stopCondition":"調査完了"}
        result = self.request("propose", {"operationId":str(uuid.uuid4()),"key":"gh:org/repo#7","expectedRevision":None,"draft":draft})
        self.assertEqual(result["status"], "awaiting_confirmation")
        listed = json.loads(self.reservation_list().stdout)
        self.assertEqual(listed["reservations"], [{"taskId":"org/repo#7", "reservationId":result["reservationId"], "revision":result["revision"], "status":"awaiting_confirmation"}])
        (self.root / "get-fails").touch()
        listed = json.loads(self.reservation_list().stdout)
        self.assertEqual(listed["reservations"][0]["status"], "unknown")
        (self.root / "get-fails").unlink()
        changed_plan = json.loads(self.fixture.read_text())
        changed_plan["planRevision"] = "other-version"
        other = self.root / "other-plan.json"
        other.write_text(json.dumps(changed_plan))
        self.assertNotEqual(self.reservation_list(other).returncode, 0)
        self.assertEqual(self.request("status", {"operationId":result["operationId"]}), result)
        self.assertEqual(self.request("status", {"operationId":result["operationId"]}), result)
        self.stop()
        self.start()
        state = self.request("state")
        self.assertEqual(state["selected"], ["gh:org/repo#7"])
        saved = state["candidates"][0]["reservation"]
        self.assertEqual(saved["revision"], result["revision"])
        self.assertEqual(saved["proposal"]["stopCondition"], "調査完了")
        draft["stopCondition"] = "調査結果を提出"
        changed = self.request("propose", {"operationId":str(uuid.uuid4()),"key":"gh:org/repo#7","expectedRevision":saved["revision"],"draft":draft})
        self.assertNotEqual(changed["revision"], result["revision"])
        self.assertEqual(self.request("status", {"operationId":result["operationId"]})["status"], "unknown")
        cancelled = self.request("cancel", {"operationId":str(uuid.uuid4()),"key":"gh:org/repo#7","revision":changed["revision"]})
        self.assertEqual(cancelled["status"], "cancelled")
        self.stop()
        self.start()
        self.assertEqual(self.request("state")["candidates"][0]["reservation"]["status"], "cancelled")

    def test_list_keeps_uncreated_tasks_in_the_fixed_selection(self):
        self.stop()
        snapshot = json.loads(self.fixture.read_text())
        snapshot["planId"] = "plan-multi"
        snapshot["slot"]["limit"] = 3
        self.fixture.write_text(json.dumps(snapshot))
        candidates = {}
        for item in snapshot["candidates"]:
            candidates[item["taskId"]] = {"taskId":item["taskId"], "identities":item["identities"], "repositories":item["grant"]["repositories"], "issues":item["grant"]["issues"], "operations":item["grant"]["operations"], "slotId":snapshot["slot"]["id"], "startsAt":snapshot["slot"]["startsAt"], "endsAt":snapshot["slot"]["endsAt"], "slotLimit":3, "continuationLimit":1}
        (self.root / "crew-candidates.json").write_text(json.dumps(candidates))
        self.start()
        self.request("select", {"keys": ["gh:org/repo#7", "manual:example"]})
        draft = {"startsAt":"2030-01-01T06:00:00+09:00","endsAt":"2030-01-01T07:00:00+09:00","expiresAt":"2030-01-01T08:00:00+09:00","slotLimit":3,"continuationLimit":1,"target":"research","operations":["research"],"stopCondition":"調査完了"}
        result = self.request("propose", {"operationId":str(uuid.uuid4()),"key":"gh:org/repo#7","expectedRevision":None,"draft":draft})
        before = (self.root / "desk.sqlite3").read_bytes()
        listed = json.loads(self.reservation_list().stdout)
        self.assertEqual(listed["reservations"], [
            {"taskId":"org/repo#7", "reservationId":result["reservationId"], "revision":result["revision"], "status":"awaiting_confirmation"},
            {"taskId":"manual/example", "reservationId":None, "revision":None, "status":"unknown"},
        ])
        self.assertEqual((self.root / "desk.sqlite3").read_bytes(), before)

    @unittest.skipIf(HOST_SOURCE, "invalid host output is supplied by the stub")
    def test_mismatched_host_identity_is_not_used_by_either_view(self):
        self.request("select", {"keys": ["gh:org/repo#7"]})
        draft = {"startsAt":"2030-01-01T06:00:00+09:00","endsAt":"2030-01-01T07:00:00+09:00","expiresAt":"2030-01-01T08:00:00+09:00","slotLimit":2,"continuationLimit":1,"target":"research","operations":["research"],"stopCondition":"調査完了"}
        result = self.request("propose", {"operationId":str(uuid.uuid4()),"key":"gh:org/repo#7","expectedRevision":None,"draft":draft})
        host_file = self.root / "host-fixture.json"
        host = json.loads(host_file.read_text())
        host["reservations"][result["reservationId"]]["proposal"]["taskId"] = "org/repo#8"
        host_file.write_text(json.dumps(host))
        with self.assertRaises(urllib.error.HTTPError) as failure:
            self.request("state")
        self.assertEqual(failure.exception.code, 503)
        failure.exception.close()
        listed = json.loads(self.reservation_list().stdout)["reservations"][0]
        self.assertEqual(listed["status"], "unknown")
        self.assertIsNone(listed["revision"])

    def test_lost_reply_is_reconciled_after_restart(self):
        self.request("select", {"keys": ["gh:org/repo#7"]})
        (self.root / "drop-response").touch()
        operation = str(uuid.uuid4())
        draft = {"startsAt":"2030-01-01T06:00:00+09:00","endsAt":"2030-01-01T07:00:00+09:00","expiresAt":"2030-01-01T08:00:00+09:00","slotLimit":2,"continuationLimit":1,"target":"research","operations":["research"],"stopCondition":"調査完了"}
        with self.assertRaises(urllib.error.HTTPError) as failure:
            self.request("propose", {"operationId":operation,"key":"gh:org/repo#7","expectedRevision":None,"draft":draft})
        self.assertEqual(failure.exception.code, 503)
        failure.exception.close()
        self.stop()
        self.start()
        state = self.request("state")
        self.assertEqual(state["pendingOperation"]["operationId"], operation)
        self.assertEqual(state["candidates"][0]["reservation"]["status"], "awaiting_confirmation")
        result = self.request("status", {"operationId":operation})
        self.assertEqual(result["status"], "awaiting_confirmation")
        self.assertIsNone(self.request("state")["pendingOperation"])

    def test_unrecorded_operation_remains_pending(self):
        self.request("select", {"keys": ["gh:org/repo#7"]})
        (self.root / "drop-before").touch()
        operation = str(uuid.uuid4())
        draft = {"startsAt":"2030-01-01T06:00:00+09:00","endsAt":"2030-01-01T07:00:00+09:00","expiresAt":"2030-01-01T08:00:00+09:00","slotLimit":2,"continuationLimit":1,"target":"research","operations":["research"],"stopCondition":"調査完了"}
        with self.assertRaises(urllib.error.HTTPError) as failure:
            self.request("propose", {"operationId":operation,"key":"gh:org/repo#7","expectedRevision":None,"draft":draft})
        failure.exception.close()
        self.stop()
        self.start()
        self.assertEqual(self.request("state")["pendingOperation"]["operationId"], operation)
        pending = json.loads(self.reservation_list().stdout)["reservations"][0]
        self.assertEqual((pending["status"], pending["revision"]), ("unknown", None))
        with self.assertRaises(urllib.error.HTTPError) as failure:
            self.request("status", {"operationId":operation})
        self.assertEqual(failure.exception.code, 503)
        failure.exception.close()
        self.assertEqual(self.request("state")["pendingOperation"]["operationId"], operation)

    @unittest.skipIf(HOST_SOURCE, "the real isolated host does not expose a fixture for consumption")
    def test_morning_report_requires_the_saved_identity(self):
        self.request("select", {"keys": ["gh:org/repo#7"]})
        draft = {"startsAt":"2030-01-01T06:00:00+09:00","endsAt":"2030-01-01T07:00:00+09:00","expiresAt":"2030-01-01T08:00:00+09:00","slotLimit":2,"continuationLimit":1,"target":"research","operations":["research"],"stopCondition":"調査完了"}
        result = self.request("propose", {"operationId":str(uuid.uuid4()),"key":"gh:org/repo#7","expectedRevision":None,"draft":draft})
        host_file = self.root / "host-fixture.json"
        host = json.loads(host_file.read_text())
        host["reservations"][result["reservationId"]].update(status="consumed", parentThreadId="parent-1", generation="generation-1")
        host_file.write_text(json.dumps(host))
        report = json.loads((ROOT / "tests/fixtures/common-report/report.json").read_text())
        report["tasks"][0]["identity"] = {"parentThreadId":"parent-1", "generation":"generation-1", "taskId":"org/repo#7"}
        report_file = self.root / "crew-report.json"
        report_file.write_text(json.dumps(report))
        candidate = self.request("state")["candidates"][0]
        self.assertEqual(candidate["morningReport"]["identity"], report["tasks"][0]["identity"])
        report["tasks"][0]["identity"]["generation"] = "another-generation"
        report_file.write_text(json.dumps(report))
        candidate = self.request("state")["candidates"][0]
        self.assertIsNone(candidate["morningReport"])
        self.assertTrue(candidate["morningUnavailable"])

    def test_declined_version_is_distinct_and_can_be_changed_or_cancelled(self):
        self.request("select", {"keys": ["gh:org/repo#7"]})
        draft = {"startsAt":"2030-01-01T06:00:00+09:00","endsAt":"2030-01-01T07:00:00+09:00","expiresAt":"2030-01-01T08:00:00+09:00","slotLimit":2,"continuationLimit":1,"target":"research","operations":["research"],"stopCondition":"調査完了"}
        result = self.request("propose", {"operationId":str(uuid.uuid4()),"key":"gh:org/repo#7","expectedRevision":None,"draft":draft})
        def confirmation(revision, outcome):
            if HOST_SOURCE:
                path = self.root / "host/threads.json.autonomy.sqlite"
                with sqlite3.connect(path) as db:
                    db.execute("CREATE TABLE IF NOT EXISTS reservation_confirmations (id TEXT NOT NULL, revision TEXT NOT NULL, requestId TEXT NOT NULL UNIQUE, proposal TEXT NOT NULL, candidate TEXT NOT NULL, outcome TEXT NOT NULL, PRIMARY KEY(id, revision))")
                    proposal = db.execute("SELECT proposal FROM reservation_proposals WHERE id=? AND revision=?", (result["reservationId"], revision)).fetchone()[0]
                    db.execute("INSERT INTO reservation_confirmations VALUES (?,?,?,?,?,?) ON CONFLICT(id, revision) DO UPDATE SET outcome=excluded.outcome", (result["reservationId"], revision, str(uuid.uuid4()), proposal, "{}", outcome))
            else:
                host_file = self.root / "host-fixture.json"
                host = json.loads(host_file.read_text())
                host["reservations"][result["reservationId"]]["status"] = "unknown" if outcome == "pending" else outcome
                host_file.write_text(json.dumps(host))

        confirmation(result["revision"], "pending")
        self.assertEqual(self.request("state")["candidates"][0]["reservation"]["status"], "unknown")
        with self.assertRaises(urllib.error.HTTPError) as failure:
            self.request("propose", {"operationId":str(uuid.uuid4()),"key":"gh:org/repo#7","expectedRevision":result["revision"],"draft":draft})
        self.assertEqual(failure.exception.code, 409)
        failure.exception.close()
        confirmation(result["revision"], "declined")
        self.stop()
        self.start()
        self.assertEqual(self.request("state")["candidates"][0]["reservation"]["status"], "declined")
        self.assertEqual(self.request("status", {"operationId":result["operationId"]})["status"], "declined")
        draft["stopCondition"] = "新たな終了条件"
        changed = self.request("propose", {"operationId":str(uuid.uuid4()),"key":"gh:org/repo#7","expectedRevision":result["revision"],"draft":draft})
        self.assertNotEqual(changed["revision"], result["revision"])
        self.assertEqual(self.request("status", {"operationId":result["operationId"]})["status"], "unknown")
        self.assertEqual(changed["status"], "awaiting_confirmation")
        confirmation(changed["revision"], "declined")
        cancelled = self.request("cancel", {"operationId":str(uuid.uuid4()),"key":"gh:org/repo#7","revision":changed["revision"]})
        self.assertEqual(cancelled["status"], "cancelled")


if __name__ == "__main__":
    unittest.main()
