import json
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
        revision = task["updatedAt"]
        self.assertEqual(self.post("send", {"body": "no transmission"}), 403)
        self.assertEqual(self.post("mark-read", {"target": target, "revision": "old"}), 409)
        self.assertEqual(self.post("mark-read", {"target": target, "revision": revision}), 200)
        self.stop()
        self.start()
        self.assertEqual(self.state()["legacy"]["seen"], [{"target": target, "revision": revision}])
        original = json.loads(self.report.read_text())
        other = json.loads(self.report.read_text())
        other["tasks"][0]["identity"]["parentThreadId"] = "other-parent"
        self.report.write_text(json.dumps(other))
        self.assertEqual(self.state()["legacy"]["seen"], [])
        self.report.write_text(json.dumps({"version": 1, "tasks": []}))
        self.assertEqual(self.state()["legacy"]["seen"], [])
        self.report.write_text(json.dumps(original))
        self.assertEqual(self.state()["legacy"]["seen"], [{"target": target, "revision": revision}])
        updated = json.loads(self.report.read_text())
        updated["tasks"][0]["updatedAt"] = "2026-01-03T00:00:00Z"
        self.report.write_text(json.dumps(updated))
        self.assertNotEqual(self.state()["legacy"]["seen"][0]["revision"], updated["tasks"][0]["updatedAt"])
        self.assertEqual(self.post("mark-read", {"target": target, "revision": revision}), 409)


if __name__ == "__main__":
    unittest.main()
