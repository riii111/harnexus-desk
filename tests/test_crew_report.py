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
    def test_mark_read_ignores_check_observation_time_but_rejects_changed_checks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixture = json.loads((ROOT / "tests/fixtures/common-report/report.json").read_text())
            task = fixture["tasks"][0]
            task["identity"] = {"parentThreadId": "p", "generation": "g", "taskId": "t"}
            task["coverage"] = {"questions": "reported"}
            task["observations"] = [{"fixedChecks": {"data": {"status": "success"}}}]
            task["completion"]["evidence"] = {"observation": {"fixedChecks": {"data": {"status": "success"}}}}
            fixture["coverage"] = {"parentTasks": "complete"}
            source = root / "source.json"
            source.write_text(json.dumps(fixture))
            counter = root / "counter"
            stub = root / "harnexus-crew"
            stub.write_text('''#!/usr/bin/env python3
import json, os
from pathlib import Path
counter = Path(os.environ["COUNTER"])
count = int(counter.read_text()) + 1 if counter.exists() else 1
counter.write_text(str(count))
report = json.loads(Path(os.environ["SOURCE"]).read_text())
report["tasks"][0]["observations"][0]["fixedChecks"]["observedAt"] = f"2026-12-24T00:00:{count:02}Z"
report["tasks"][0]["completion"]["evidence"]["observation"]["fixedChecks"]["observedAt"] = f"2026-12-24T00:00:{count:02}Z"
print(json.dumps(report))
''')
            stub.chmod(0o700)
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}", "SOURCE": str(source), "COUNTER": str(counter)}
            process = subprocess.Popen([str(BINARY), "report", "--parent", "p", "--generation", "g", "--desk", str(root)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
            try:
                url = process.stdout.readline().strip()
                self.assertTrue(url.startswith("http://127.0.0.1:"))
                with urllib.request.urlopen(url + "state") as response:
                    revision = json.load(response)["commonReport"]["tasks"][0]["revision"]
                target = json.dumps(["p", "g", "t"], separators=(",", ":"))
                self.assertEqual(refresh_with_mark_read(url, target, revision), 200)
                self.assertEqual(refresh_with_mark_read(url, target, revision), 200)
                with urllib.request.urlopen(url + "state") as response:
                    state = json.load(response)
                self.assertEqual(state["seen"], [{"target": target, "revision": revision}])
                self.assertEqual(state["commonReport"]["tasks"][0]["revision"], revision)
                task["observations"][0]["fixedChecks"]["data"]["status"] = "failure"
                source.write_text(json.dumps(fixture))
                self.assertEqual(refresh_with_mark_read(url, target, revision), 409)
            finally:
                process.terminate()
                process.wait(timeout=5)
                process.stdout.close()
                process.stderr.close()

    def test_retired_options_do_not_fall_back_to_all_tasks(self):
        with tempfile.TemporaryDirectory() as tmp:
            for option in (["--selection", "old.json"], ["--enable-responses"]):
                result = subprocess.run(
                    [BINARY, "report", "--parent", "p", "--generation", "g", *option, "--desk", tmp],
                    env={"PATH": tmp}, capture_output=True, text=True, timeout=5,
                )
                self.assertEqual(result.returncode, 2)
                self.assertIn(option[0], result.stderr)

    def test_crew_failures_are_not_empty_reports(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixture = json.loads((ROOT / "tests/fixtures/common-report/report.json").read_text())
            task = fixture["tasks"][0]
            task["identity"] = {"parentThreadId": "p", "generation": "g", "taskId": "t"}
            task["coverage"] = {"claims": "unavailable", "questions": "unavailable"}
            fixture["coverage"] = {"parentTasks": "unknown"}
            source = root / "source.json"
            source.write_text(json.dumps(fixture))
            stub = root / "harnexus-crew"
            stub.write_text('''#!/usr/bin/env python3
import os, sys
assert sys.argv[1:] == ["reports", "--parent", "p", "--generation", "g"]
with open(os.environ["SOURCE"]) as source:
    print(source.read())
''')
            stub.chmod(0o700)
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}", "SOURCE": str(source)}
            process = subprocess.Popen([str(BINARY), "report", "--parent", "p", "--generation", "g", "--desk", str(root)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
            try:
                url = process.stdout.readline().strip()
                self.assertTrue(url.startswith("http://127.0.0.1:"), process.stderr.read() if process.poll() is not None else url)
                with urllib.request.urlopen(url + "state") as response:
                    report = json.load(response)["commonReport"]
                self.assertEqual(report["tasks"][0]["identity"]["taskId"], "t")
                self.assertEqual(report["coverage"]["parentTasks"], "unknown")
                fixture["tasks"][0]["identity"]["generation"] = "other"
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
            fixture["legacyMappings"] = []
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
