import json
import os
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
BINARY = ROOT / "target/debug/harnexus-desk"


def refresh_with_mark_read(url, target="missing", revision="old"):
    parsed = urlsplit(url)
    request = urllib.request.Request(url + "mark-read", json.dumps({"target": target, "revision": revision}).encode(), {"Content-Type": "application/json", "Origin": f"{parsed.scheme}://{parsed.netloc}"})
    try:
        with urllib.request.urlopen(request) as response:
            return response.status
    except urllib.error.HTTPError as error:
        status = error.code
        error.close()
        return status


class CrewReportTest(unittest.TestCase):
    def test_selection_is_fixed_and_failures_are_not_empty_reports(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixture = json.loads((ROOT / "tests/fixtures/common-report/report.json").read_text())
            task = fixture["tasks"][0]
            task["identity"] = {"parentThreadId": "p", "generation": "g", "taskId": "t"}
            task["coverage"] = {"claims": "unavailable", "questions": "unavailable"}
            fixture["coverage"] = {"parentTasks": "unknown", "legacyUnmatched": [{"reportThread": "old", "item": "manual:unknown"}]}
            source = root / "source.json"
            source.write_text(json.dumps(fixture))
            selection = root / "selection.json"
            chosen = {"reportThread": "old", "items": [{"item": "manual:chosen", "identity": task["identity"]}, {"item": "manual:unknown"}]}
            selection.write_text(json.dumps(chosen))
            stub = root / "harnexus-crew"
            stub.write_text('''#!/usr/bin/env python3
import json, os, sys
assert sys.argv[1:6] == ["reports", "--parent", "p", "--generation", "g"]
assert json.load(open(sys.argv[7])) == json.loads(os.environ["CHOSEN"])
with open(os.environ["SOURCE"]) as source:
    print(source.read())
''')
            stub.chmod(0o700)
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}", "SOURCE": str(source), "CHOSEN": json.dumps(chosen)}
            process = subprocess.Popen([str(BINARY), "report", "--parent", "p", "--generation", "g", "--selection", str(selection), "--desk", str(root)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
            try:
                url = process.stdout.readline().strip()
                self.assertTrue(url.startswith("http://127.0.0.1:"), process.stderr.read() if process.poll() is not None else url)
                selection.write_text('{}')
                with urllib.request.urlopen(url + "state") as response:
                    report = json.load(response)["commonReport"]
                self.assertEqual(report["tasks"][0]["identity"]["taskId"], "t")
                self.assertEqual(report["coverage"]["parentTasks"], "unknown")
                self.assertEqual(report["coverage"]["legacyUnmatched"][0]["item"], "manual:unknown")
                fixture["tasks"][0]["identity"]["taskId"] = "other"
                source.write_text(json.dumps(fixture))
                self.assertEqual(refresh_with_mark_read(url), 503)
                with self.assertRaises(urllib.error.HTTPError) as failure:
                    urllib.request.urlopen(url + "state")
                self.assertEqual(failure.exception.code, 503)
                failure.exception.close()
                source.write_text('{')
                self.assertEqual(refresh_with_mark_read(url), 503)
                with self.assertRaises(urllib.error.HTTPError) as failure:
                    urllib.request.urlopen(url + "state")
                self.assertEqual(failure.exception.code, 503)
                failure.exception.close()
                fixture["tasks"] = []
                source.write_text(json.dumps(fixture))
                self.assertEqual(refresh_with_mark_read(url), 409)
                with urllib.request.urlopen(url + "state") as response:
                    self.assertEqual(json.load(response)["commonReport"]["tasks"], [])
            finally:
                process.terminate()
                process.wait(timeout=5)
                process.stdout.close()
                process.stderr.close()


    def test_concurrent_requests_share_refresh_and_recover_after_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixture = json.loads((ROOT / "tests/fixtures/common-report/report.json").read_text())
            fixture["tasks"][0]["identity"] = {"parentThreadId": "p", "generation": "g", "taskId": "t"}
            fixture["tasks"][0]["coverage"] = {"questions": "unavailable"}
            fixture["coverage"] = {"parentTasks": "unknown", "legacyUnmatched": []}
            source = root / "source.json"
            source.write_text(json.dumps(fixture))
            log = root / "calls"
            stub = root / "harnexus-crew"
            stub.write_text('''#!/usr/bin/env python3
import os, time
with open(os.environ["CALLS"], "a") as log:
    log.write("call\\n")
time.sleep(0.5)
with open(os.environ["SOURCE"]) as source:
    print(source.read())
''')
            stub.chmod(0o700)
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}", "SOURCE": str(source), "CALLS": str(log)}
            process = subprocess.Popen([str(BINARY), "report", "--parent", "p", "--generation", "g", "--desk", str(root)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
            try:
                url = process.stdout.readline().strip()
                self.assertTrue(url.startswith("http://127.0.0.1:"))
                def get_state(_):
                    with urllib.request.urlopen(url + "state") as response:
                        return response.status
                with ThreadPoolExecutor(max_workers=6) as pool:
                    self.assertEqual(list(pool.map(get_state, range(6))), [200] * 6)
                self.assertEqual(len(log.read_text().splitlines()), 1)
                with ThreadPoolExecutor(max_workers=6) as pool:
                    self.assertEqual(list(pool.map(lambda _: refresh_with_mark_read(url), range(6))), [409] * 6)
                self.assertEqual(len(log.read_text().splitlines()), 2)
                with urllib.request.urlopen(url + "state") as response:
                    previous = json.load(response)["commonReport"]["tasks"][0]
                target = json.dumps(["p", "g", "t"], separators=(",", ":"))
                fixture["tasks"][0]["progress"] = "new progress"
                source.write_text(json.dumps(fixture))
                self.assertEqual(refresh_with_mark_read(url, target, previous["revision"]), 409)
                with urllib.request.urlopen(url + "state") as response:
                    self.assertNotEqual(json.load(response)["commonReport"]["tasks"][0]["revision"], previous["revision"])
                source.write_text("{")
                self.assertEqual(refresh_with_mark_read(url), 503)
                with self.assertRaises(urllib.error.HTTPError) as failure:
                    urllib.request.urlopen(url + "state")
                self.assertEqual(failure.exception.code, 503)
                failure.exception.close()
                self.assertEqual(len(log.read_text().splitlines()), 4)
                source.write_text(json.dumps(fixture))
                time.sleep(10.1)
                self.assertEqual(get_state(0), 200)
                self.assertEqual(len(log.read_text().splitlines()), 5)
            finally:
                process.terminate()
                process.wait(timeout=5)
                process.stdout.close()
                process.stderr.close()


if __name__ == "__main__":
    unittest.main()
