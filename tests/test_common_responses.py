import json
import os
import subprocess
import tempfile
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
BINARY = ROOT / "target/debug/harnexus-desk"


class CommonResponsesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        report = json.loads((ROOT / "tests/fixtures/common-report/report.json").read_text())
        report["coverage"] = {"parentTasks": "complete", "legacyUnmatched": []}
        report["tasks"][0]["coverage"] = {"questions": "reported"}
        self.report = self.root / "report.json"
        self.report.write_text(json.dumps(report))
        self.snapshot = {
            "status": "registered", **report["tasks"][0]["identity"], "workerThreadId": "worker",
            "revision": "snapshot-1", "reportRevision": 3, "expiresAt": "2099-01-02T00:00:00Z",
            "questions": [{"id": "method", "text": "どの方法を使う？", "options": ["方法A"], "expiresAt": "2099-01-01T00:00:00Z", "consumed": False}],
        }
        self.registration = self.root / "registration.json"
        self.registration.write_text(json.dumps(self.snapshot))
        self.outcome = self.root / "outcome"
        self.outcome.write_text("unknown")
        self.log = self.root / "log"
        stub = self.root / "harnexus-crew"
        stub.write_text('''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
root = Path(os.environ["FAKE_ROOT"])
command = sys.argv[1]
if command == "reports":
    print((root / "report.json").read_text())
elif command == "desk-get":
    print((root / "registration.json").read_text())
elif command in ("desk-send", "desk-status"):
    data = json.load(sys.stdin)
    with (root / "log").open("a") as f:
        f.write(json.dumps([command, data]) + "\\n")
    print(json.dumps({"parentThreadId": data["parentThreadId"], "generation": data["generation"], "eventId": data["eventId"], "outcome": (root / "outcome").read_text()}))
else:
    sys.exit(2)
''')
        stub.chmod(0o700)
        self.env = {**os.environ, "FAKE_ROOT": str(self.root), "PATH": f"{self.root}:{os.environ['PATH']}", "HARNEXUS_CREW_DESK_SEND": "1"}
        self.process = None

    def start(self, enabled=True):
        args = [str(BINARY), "report", "--parent", "example-parent", "--generation", "example-generation", "--desk", str(self.root)]
        if enabled:
            args.append("--enable-responses")
        self.process = subprocess.Popen(args, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.url = self.process.stdout.readline().strip()
        self.assertTrue(self.url.startswith("http://127.0.0.1:"))
        self.state()

    def stop(self):
        if self.process:
            self.process.terminate()
            self.process.wait(timeout=5)
            self.process.stdout.close()
            self.process.stderr.close()
            self.process = None

    def tearDown(self):
        self.stop()
        self.tmp.cleanup()

    def state(self):
        with urllib.request.urlopen(self.url + "state") as response:
            return json.load(response)

    def post(self, path, data):
        origin = urlsplit(self.url)
        request = urllib.request.Request(self.url + path, json.dumps(data).encode(), {"Content-Type": "application/json", "Origin": f"{origin.scheme}://{origin.netloc}"})
        try:
            with urllib.request.urlopen(request) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            code = error.code
            error.close()
            return code, None

    def context(self):
        task = self.state()["commonReport"]["tasks"][0]
        identity = task["identity"]
        target = json.dumps([identity["parentThreadId"], identity["generation"], identity["taskId"]], separators=(",", ":"))
        return {"target": target, "revision": task["revision"]}

    def test_disabled_by_default(self):
        self.start(enabled=False)
        self.assertFalse(self.state()["responsesEnabled"])
        self.assertEqual(self.post("response-context", self.context())[0], 403)
        self.assertFalse(self.log.exists())

    def test_draft_restart_uncertain_delivery_and_conflicting_choices(self):
        self.start()
        request = self.context()
        status, context = self.post("response-context", request)
        self.assertEqual(status, 200)
        response = {"kind": "answer", "questionId": "method", "option": "方法A"}
        payload = {**request, "snapshot": context["snapshot"], "response": response, "expectedVersion": 0}
        self.assertEqual(self.post("response-draft", payload)[0], 200)
        self.stop()
        self.start()
        _, context = self.post("response-context", request)
        self.assertEqual(context["local"]["drafts"][0]["body"], response)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: self.post("response-send", payload), range(2)))
        self.assertEqual(sorted(result[0] for result in results), [200, 409])
        success = next(value for code, value in results if code == 200)
        self.assertEqual(success["state"], "unknown")
        self.assertEqual(len(self.log.read_text().splitlines()), 1)
        self.stop()
        self.start()
        self.assertEqual(self.post("response-send", payload)[0], 409)
        self.outcome.write_text("done")
        self.assertEqual(self.post("response-status", {**request, "id": success["id"]})[1]["state"], "done")
        self.assertEqual(self.post("response-send", payload)[0], 409)
        self.snapshot["questions"][0]["options"] = ["方法A", "方法A"]
        self.registration.write_text(json.dumps(self.snapshot))
        _, context = self.post("response-context", request)
        self.assertEqual(context["snapshot"]["status"], "unavailable")
        self.assertEqual(len(self.log.read_text().splitlines()), 2)

    def test_changed_assignment_report_expiry_and_unregistered_refuse_send(self):
        self.start()
        request = self.context()
        _, context = self.post("response-context", request)
        payload = {**request, "snapshot": context["snapshot"], "response": {"kind": "answer", "questionId": "method", "option": "方法A"}}
        for name, value in [("workerThreadId", "replacement"), ("reportRevision", 4), ("revision", "replacement")]:
            with self.subTest(name=name):
                changed = dict(self.snapshot)
                changed[name] = value
                self.registration.write_text(json.dumps(changed))
                self.assertEqual(self.post("response-send", payload)[0], 409)
        changed = dict(self.snapshot)
        changed["expiresAt"] = "2000-01-01T00:00:00Z"
        self.registration.write_text(json.dumps(changed))
        self.assertEqual(self.post("response-send", payload)[0], 503)
        self.registration.write_text(json.dumps({"status": "stopped"}))
        self.assertEqual(self.post("response-send", payload)[0], 409)
        self.assertEqual(self.post("response-context", request)[1]["snapshot"]["status"], "stopped")
        self.assertEqual(self.post("response-status", {**request, "target": '["other","example-generation","research"]', "id": "arbitrary"})[0], 403)
        self.assertFalse(self.log.exists())

    def test_person_question_and_exact_options_are_required_for_parent_only_work(self):
        self.snapshot["workerThreadId"] = "example-parent"
        self.registration.write_text(json.dumps(self.snapshot))
        self.start()
        request = self.context()
        self.assertEqual(self.post("response-context", request)[1]["snapshot"]["workerThreadId"], "example-parent")
        report = json.loads(self.report.read_text())
        report["tasks"][0]["questions"][0]["recipient"] = "coordinator"
        self.report.write_text(json.dumps(report))
        self.assertEqual(self.post("response-context", request)[0], 409)
        request = self.context()
        self.assertEqual(self.post("response-context", request)[1]["snapshot"]["status"], "unavailable")
        self.assertFalse(self.log.exists())

    def test_only_confirmed_not_sent_retries_the_original_operation(self):
        self.start()
        request = self.context()
        _, context = self.post("response-context", request)
        payload = {**request, "snapshot": context["snapshot"], "response": {"kind": "answer", "questionId": "method", "option": "方法A"}}
        self.outcome.write_text("not_sent")
        _, sent = self.post("response-send", payload)
        self.assertEqual(sent["state"], "not_sent")
        self.snapshot["questions"][0]["consumed"] = True
        self.registration.write_text(json.dumps(self.snapshot))
        _, consumed_context = self.post("response-context", request)
        retry = {**request, "snapshot": consumed_context["snapshot"], "id": sent["id"]}
        self.assertEqual(self.post("response-send", {**payload, "snapshot": consumed_context["snapshot"]})[0], 409)
        changed = dict(self.snapshot)
        changed["workerThreadId"] = "replacement"
        self.registration.write_text(json.dumps(changed))
        self.assertEqual(self.post("response-retry", retry)[0], 409)
        self.registration.write_text(json.dumps(self.snapshot))
        self.outcome.write_text("done")
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: self.post("response-retry", retry), range(2)))
        self.assertEqual(sorted(result[0] for result in results), [200, 409])
        calls = [json.loads(line) for line in self.log.read_text().splitlines()]
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0], calls[1])

    def test_large_registered_questions_and_utf16_consultation_limit(self):
        report = json.loads(self.report.read_text())
        question = report["tasks"][0]["questions"][0]
        question["text"] = "質" * 4000
        report["tasks"][0]["questions"] = []
        self.snapshot["questions"] = []
        for index in range(3):
            entry = {**question, "id": f"q{index}"}
            report["tasks"][0]["questions"].append(entry)
            self.snapshot["questions"].append({"id": entry["id"], "text": entry["text"], "options": ["方法A"], "expiresAt": "2099-01-01T00:00:00Z", "consumed": False})
        self.report.write_text(json.dumps(report, ensure_ascii=False))
        self.registration.write_text(json.dumps(self.snapshot, ensure_ascii=False))
        self.start()
        request = self.context()
        _, context = self.post("response-context", request)
        answer = {**request, "snapshot": context["snapshot"], "response": {"kind": "answer", "questionId": "q0", "option": "方法A"}, "expectedVersion": 0}
        self.assertEqual(self.post("response-draft", answer)[0], 200)
        consultation = {**request, "snapshot": context["snapshot"], "response": {"kind": "consultation", "text": "参" * 64000}, "expectedVersion": 0}
        self.assertEqual(self.post("response-draft", consultation)[0], 200)
        self.outcome.write_text("done")
        self.assertEqual(self.post("response-send", consultation)[0], 200)
        consultation["response"]["text"] += "参"
        self.assertEqual(self.post("response-send", consultation)[0], 409)

    def test_draft_compare_and_swap_and_archive_never_overwrite_newer_edit(self):
        self.start()
        request = self.context()
        _, context = self.post("response-context", request)
        base = {**request, "snapshot": context["snapshot"], "expectedVersion": 0}
        newer = {**base, "response": {"kind": "consultation", "text": "newer"}}
        older = {**base, "response": {"kind": "consultation", "text": "older"}}
        self.assertEqual(self.post("response-draft", newer)[1]["version"], 1)
        self.assertEqual(self.post("response-draft", older)[0], 409)
        self.assertEqual(self.post("response-archive", older)[0], 200)
        _, context = self.post("response-context", request)
        self.assertEqual(context["local"]["drafts"][0]["body"]["text"], "newer")
        self.assertEqual(context["local"]["archived"][0]["body"]["text"], "older")
        next_edit = {**newer, "expectedVersion": 1, "response": {"kind": "consultation", "text": "latest"}}
        self.assertEqual(self.post("response-draft", next_edit)[1]["version"], 2)

    def test_superseded_not_sent_allows_only_a_different_question(self):
        self.start()
        request = self.context()
        _, context = self.post("response-context", request)
        payload = {**request, "snapshot": context["snapshot"], "response": {"kind": "answer", "questionId": "method", "option": "方法A"}}
        self.outcome.write_text("not_sent")
        self.assertEqual(self.post("response-send", payload)[0], 200)
        report = json.loads(self.report.read_text())
        other = dict(report["tasks"][0]["questions"][0])
        other["id"] = "other"
        report["tasks"][0]["questions"].append(other)
        self.report.write_text(json.dumps(report))
        self.snapshot["revision"] = "snapshot-2"
        self.snapshot["reportRevision"] = 4
        second = dict(self.snapshot["questions"][0])
        second["id"] = "other"
        self.snapshot["questions"].append(second)
        self.registration.write_text(json.dumps(self.snapshot))
        self.assertEqual(self.post("response-context", request)[0], 409)
        request = self.context()
        _, context = self.post("response-context", request)
        same = {**request, "snapshot": context["snapshot"], "response": payload["response"]}
        self.assertEqual(self.post("response-send", same)[0], 409)
        self.outcome.write_text("done")
        different = {**same, "response": {**payload["response"], "questionId": "other"}}
        self.assertEqual(self.post("response-send", different)[1]["state"], "done")


if __name__ == "__main__":
    unittest.main()
