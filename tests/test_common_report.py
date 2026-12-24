import json
import sqlite3
import subprocess
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
BINARY = ROOT / "target/debug/harnexus-desk"
EXAMPLE = ROOT / "tests/fixtures/common-report/report.json"


class CommonReportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.report = self.root / "report.json"
        self.report.write_text(EXAMPLE.read_text())
        self.start()

    def start(self):
        self.process = subprocess.Popen([str(BINARY), "report", "--input", str(self.report), "--desk", str(self.root)], stdout=subprocess.PIPE, text=True)
        self.url = self.process.stdout.readline().strip()
        self.assertTrue(self.url.startswith("http://127.0.0.1:"), self.url)

    def stop(self):
        self.process.terminate()
        self.process.wait(timeout=5)
        self.process.stdout.close()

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
                return response.status
        except urllib.error.HTTPError as error:
            status = error.code
            error.close()
            return status

    def test_read_only_and_read_state_survive_restart_and_new_revision(self):
        initial = self.state()
        task = initial["commonReport"]["tasks"][0]
        identity = task["identity"]
        target = json.dumps([identity["parentThreadId"], identity["generation"], identity["taskId"]], ensure_ascii=False, separators=(",", ":"))
        revision = task["revision"]
        self.assertTrue(revision.startswith("sha256:"))
        self.assertIsNone(task["updatedAt"])
        self.assertEqual(self.post("send", {"body": "no transmission"}), 403)
        self.assertEqual(self.post("mark-read", {"target": target, "revision": "old"}), 409)
        self.assertEqual(self.post("mark-read", {"target": target, "revision": revision}), 200)
        self.stop()
        self.start()
        self.assertEqual(self.state()["seen"], [{"target": target, "revision": revision}])
        original = json.loads(self.report.read_text())
        other = json.loads(self.report.read_text())
        other["tasks"][0]["identity"]["parentThreadId"] = "other-parent"
        self.report.write_text(json.dumps(other))
        self.assertEqual(self.state()["seen"], [])
        self.report.write_text(json.dumps({"version": 1, "tasks": []}))
        self.assertEqual(self.state()["seen"], [])
        self.report.write_text(json.dumps(original))
        self.assertEqual(self.state()["seen"], [{"target": target, "revision": revision}])
        updated = json.loads(self.report.read_text())
        updated["tasks"][0]["updatedAt"] = "2026-01-03T00:00:00Z"
        self.report.write_text(json.dumps(updated))
        self.assertNotEqual(self.state()["commonReport"]["tasks"][0]["revision"], revision)
        self.assertEqual(self.post("mark-read", {"target": target, "revision": revision}), 409)

    def test_mark_read_accepts_large_baselines_and_rejects_old_revision_atomically(self):
        initial = self.state()
        task = initial["commonReport"]["tasks"][0]
        identity = task["identity"]
        target = json.dumps([identity["parentThreadId"], identity["generation"], identity["taskId"]], separators=(",", ":"))
        baselines = [{"id": str(index), "questions": "あ" * 600} for index in range(2)]
        self.assertGreater(len(json.dumps(baselines).encode()), 4096)
        self.assertEqual(self.post("mark-read", {"target": target, "revision": "old", "baselines": baselines}), 409)
        with urllib.request.urlopen(self.url + "baselines") as response:
            self.assertEqual(json.load(response)["baselines"], [])
        self.assertEqual(self.post("mark-read", {"target": target, "revision": task["revision"], "baselines": baselines}), 200)
        self.stop()
        self.start()
        with urllib.request.urlopen(self.url + "baselines") as response:
            self.assertEqual(json.load(response)["baselines"], baselines)

    def test_existing_drafts_are_untouched_and_not_exposed(self):
        directory = self.root / "runs"
        directory.mkdir()
        db = sqlite3.connect(directory / "report.sqlite3")
        self.addCleanup(db.close)
        with db:
            db.execute("CREATE TABLE common_response_drafts(body TEXT)")
            db.execute("INSERT INTO common_response_drafts VALUES ('saved')")
        state = self.state()
        self.assertEqual(set(state), {"commonReport", "seen", "source"})
        self.assertEqual(state["source"], "file")
        self.assertEqual(self.post("response-send", {}), 403)
        self.assertEqual(db.execute("SELECT body FROM common_response_drafts").fetchall(), [("saved",)])

    def test_revision_tracks_task_content_not_input_key_order_or_other_tasks(self):
        original = json.loads(self.report.read_text())
        task = original["tasks"][0]
        target = json.dumps([task["identity"]["parentThreadId"], task["identity"]["generation"], task["identity"]["taskId"]], separators=(",", ":"))
        for updated_at in (None, "2026-01-02T00:00:00Z"):
            with self.subTest(updated_at=updated_at):
                report = json.loads(json.dumps(original))
                report["tasks"][0]["updatedAt"] = updated_at
                self.report.write_text(json.dumps(report, sort_keys=True))
                revision = self.state()["commonReport"]["tasks"][0]["revision"]
                report["tasks"][0]["revision"] = "untrusted"
                other = json.loads(json.dumps(report["tasks"][0]))
                other["identity"]["taskId"] = "other"
                other["progress"] = "別の作業"
                report["tasks"].append(other)
                self.report.write_text(json.dumps(report, sort_keys=False))
                self.assertEqual(self.state()["commonReport"]["tasks"][0]["revision"], revision)
                self.assertEqual(self.post("mark-read", {"target": target, "revision": "untrusted"}), 409)
                self.assertEqual(self.post("mark-read", {"target": target, "revision": revision}), 200)
                report["tasks"][0]["progress"] = "同じ時刻の新しい進捗"
                self.report.write_text(json.dumps(report))
                progress_revision = self.state()["commonReport"]["tasks"][0]["revision"]
                self.assertNotEqual(progress_revision, revision)
                self.assertEqual(self.post("mark-read", {"target": target, "revision": revision}), 409)
                report["tasks"][0]["questions"][0]["text"] = "変更後の質問"
                self.report.write_text(json.dumps(report))
                question_revision = self.state()["commonReport"]["tasks"][0]["revision"]
                self.assertNotEqual(question_revision, progress_revision)
                self.assertEqual(self.post("mark-read", {"target": target, "revision": progress_revision}), 409)
                report["tasks"][0]["questions"][0]["recipient"] = "coordinator"
                self.report.write_text(json.dumps(report))
                recipient_revision = self.state()["commonReport"]["tasks"][0]["revision"]
                self.assertNotEqual(recipient_revision, question_revision)


if __name__ == "__main__":
    unittest.main()
