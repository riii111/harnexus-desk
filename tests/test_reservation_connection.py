import json
import os
from pathlib import Path
import shlex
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
        crew.write_text('''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
if sys.argv[1:] == ["reports", "--parent", "parent-1", "--generation", "generation-1", "--task-id", "org/repo#7"]:
    print((Path(os.environ["HOME"]) / "crew-report.json").read_text())
    sys.exit(0)
v = json.load(sys.stdin)
if sys.argv[1:] != ["reservation-observe"] or v != {"kind":"candidate","taskId":"org/repo#7","slotId":"example-slot"}:
    sys.exit(1)
print(json.dumps({"candidate":{"taskId":"org/repo#7","identities":["gh:org/repo#7"],"repositories":["org/repo"],"issues":["org/repo#7"],"operations":["research"],"slotId":"example-slot","startsAt":"2030-01-01T06:00:00+09:00","endsAt":"2030-01-01T07:00:00+09:00","slotLimit":2,"continuationLimit":1}}))
''')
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

    def test_host_save_restart_change_and_cancel(self):
        self.request("select", {"keys": ["gh:org/repo#7"]})
        draft = {"startsAt":"2030-01-01T06:00:00+09:00","endsAt":"2030-01-01T07:00:00+09:00","expiresAt":"2030-01-01T08:00:00+09:00","slotLimit":2,"continuationLimit":1,"target":"research","operations":["research"],"stopCondition":"調査完了"}
        result = self.request("propose", {"operationId":str(uuid.uuid4()),"key":"gh:org/repo#7","expectedRevision":None,"draft":draft})
        self.assertEqual(result["status"], "awaiting_confirmation")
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
        cancelled = self.request("cancel", {"operationId":str(uuid.uuid4()),"key":"gh:org/repo#7","revision":changed["revision"]})
        self.assertEqual(cancelled["status"], "cancelled")
        self.stop()
        self.start()
        self.assertEqual(self.request("state")["candidates"][0]["reservation"]["status"], "cancelled")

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


if __name__ == "__main__":
    unittest.main()
