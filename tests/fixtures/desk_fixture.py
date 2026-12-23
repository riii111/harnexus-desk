"""Run the production server with isolated synthetic command responses."""
import json
import os
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FIRST = "https://github.com/example/first/pull/1"
SECOND = "https://github.com/example/second/pull/1"
THIRD = "https://github.com/example/third/pull/2"


def run(delay):
    child = None

    def stop(*_):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    try:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bin_dir = root / "bin"
            bin_dir.mkdir()
            stub = bin_dir / "stub"
            stub.write_text(f"#!{sys.executable}\n" + (Path(__file__).parent / "desk_stub.py").read_text())
            stub.chmod(0o700)
            for name in ("yq", "harnexus-crew", "harnexus", "gh-loupe", "gh", "env"):
                (bin_dir / name).symlink_to(stub)
            keys = ["manual:delay"] if delay else [
                "gh:example/first#1", "gh:example/second#1", "manual:no-pr"
            ]
            items = [
                {"key": key, "group": f"案件{chr(65+i)}", "title": title, "summary": "架空の報告"}
                for i, (key, title) in enumerate(zip(keys, ["遅延回答の案件"] if delay else
                    ["架空の案件A", "架空の案件B", "PRなしの案件"]))
            ]
            report = root / "report.json"
            report.write_text(json.dumps({"reportThread": "fixture", "items": items}))
            (root / "fixture-config.json").write_text(json.dumps({"delay": delay}))
            (root / "items").mkdir()
            (root / "requests").mkdir()
            for i, key in enumerate(keys):
                stem = "".join(c if c.isascii() and (c.isalnum() or c in ".-") else "_" for c in key)
                pr = None if delay or i == 2 else [FIRST, SECOND][i]
                (root / "items" / f"{stem}.yaml").write_text(json.dumps({
                    "key": key, "worker_thread": "fixture-worker", "pr": pr
                }))
                task = key[3:] if key.startswith("gh:") else key.replace(":", "/")
                refs = []
                if key.startswith("gh:"):
                    repo, number = key[3:].split("#")
                    refs.append(f"https://github.com/{repo}/issues/{number}")
                (root / "requests" / f"{stem}.json").write_text(json.dumps({
                    "taskId": task, "documentRefs": refs, "completionTarget": "implementation"
                }))
            env = dict(os.environ, PATH=str(bin_dir), HOME=tmp, CODEX_THREAD_ID="fixture",
                       XDG_STATE_HOME=tmp, XDG_DATA_HOME=tmp, DESK_FIXTURE_ROOT=tmp)
            binary = ROOT / "target/debug/harnexus-desk"
            child = subprocess.Popen([str(binary), "morning", "--desk", tmp, "--report", str(report), "serve"],
                                     env=env, stdout=subprocess.PIPE, text=True)
            try:
                url = child.stdout.readline().strip()
                if not url.startswith("http://127.0.0.1:"):
                    raise RuntimeError(f"server failed: {url}")
                for _ in range(300):
                    with urllib.request.urlopen(url + "state", timeout=5) as response:
                        state = json.load(response)
                    if not state["refreshing"]:
                        break
                    time.sleep(0.1)
                else:
                    raise RuntimeError("initial refresh timed out")
                seed(root, keys, delay)
                print(url, flush=True)
                child.wait()
            finally:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
    finally:
        if child is not None and child.poll() is None:
            child.kill()
            child.wait()


def seed(root, keys, delay):
    with sqlite3.connect(root / "runs/morning/fixture.sqlite3") as db:
        db.execute("DELETE FROM snapshots")
        db.execute("DELETE FROM questions")
        for i, key in enumerate(keys):
            worker = {"thread": "fixture-worker", "turnId": "fixture-turn",
                      "sendable": True, "status": "idle" if delay else "active",
                      "report": "検証の報告\n" * 50 if delay else "実行した検証の証拠"}
            obs = {"worker": worker, "question": None}
            if not delay:
                if i == 0:
                    obs["testEvidence"] = "テスト成功"
                    obs["pr"] = {"url": FIRST, "state": "OPEN", "head": "a"*40,
                                 "base": "b"*40, "merge": "DIRTY", "ci": "CI失敗", "ciStale": True}
                elif i == 1:
                    obs["pr"] = {"url": SECOND, "state": "OPEN"}
                    obs["completion"] = "verified"
                    obs["worker"] = {"status": "done", "sendable": False}
                else:
                    obs["worker"] = {"thread": "uncertain-worker", "status": "idle", "sendable": False}
            db.execute("INSERT INTO snapshots VALUES (?,?,?,NULL)",
                       (key, json.dumps(obs), "2026-01-01T00:00:00Z"))
        if delay:
            return
        for q in [
            {"id": "decision", "kind": "decision", "text": "実施方法を選ぶ", "recipient": "person",
             "notify": True, "options": [{"text": "実施する", "recommended": True}]},
            {"id": "action", "kind": "action", "text": "架空の操作をする", "recipient": "person",
             "notify": False, "options": []},
        ]:
            db.execute("INSERT INTO questions(item,worker,turn,id,data) VALUES (?,?,?,?,?)",
                       (keys[0], "fixture-worker", "fixture-turn", q["id"], json.dumps(q)))
        db.execute("""INSERT INTO consultations
            (id,item,worker,body,mode,state,turn,created,baseline,wire_format)
            VALUES ('uncertain','manual:no-pr','uncertain-worker','架空の相談','相談','unknown',
                    'same-turn',0,'same-turn','raw')""")
        graph = [
            {"url": FIRST, "title": "親PR", "dependsOn": [THIRD],
             "snapshot": {"state": "OPEN", "head": "a"},
             "branches": {"baseRepository": "example/first", "headRepository": "example/first",
                          "baseName": "main", "headName": "first"}},
            {"url": THIRD, "title": "案件なしPR", "dependsOn": [FIRST],
             "snapshot": {"state": "OPEN", "head": "c", "base": "b"},
             "branches": {"baseRepository": "example/second", "headRepository": "example/third",
                          "baseName": "second", "headName": "third"}},
            {"url": SECOND, "title": "依存PR", "dependsOn": [FIRST],
             "snapshot": {"state": "OPEN", "head": "b", "base": "a"},
             "branches": {"baseRepository": "example/first", "headRepository": "example/second",
                          "baseName": "first", "headName": "second"}},
        ]
        db.execute("INSERT OR REPLACE INTO settings VALUES ('prGraph',?)", (json.dumps(graph),))
