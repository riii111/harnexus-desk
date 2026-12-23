"""Synthetic responses for commands invoked by the Desk fixture."""
import json
import os
import sys
import time
import uuid
from pathlib import Path

root = Path(os.environ["DESK_FIXTURE_ROOT"])
config = json.loads((root / "fixture-config.json").read_text())
delay = config["delay"]
completed = config.get("completed", False)
head = config.get("head", "a" * 40)
name = Path(sys.argv[0]).name
args = sys.argv[1:]


def emit(value):
    print(json.dumps(value))


def bridge(value):
    emit({"outcome": "done", "result": {"content": [{"type": "text", "text": json.dumps(value)}]}})


if name == "yq":
    print(Path(args[-1]).read_text())
elif name == "harnexus-crew" and args == [
    "review-status", "--task", "manual:fixture", "--worker", "fixture-worker",
    "--head", head, "--pr", "https://github.com/example/desk/pull/1"
]:
    if not (root / "state").exists():
        sys.exit(1)
    print((root / "state").read_text())
elif name == "harnexus-crew" and args[:2] == ["state", "--request"]:
    request = json.loads(Path(args[2]).read_text())
    emit({"kind": "launch", "taskId": request["taskId"], "workerThreadId": "fixture-worker"})
elif name == "gh-loupe" and args[:2] == ["pr", "overview"]:
    if (root / "pause-once").exists():
        (root / "pause-once").rename(root / "paused")
        for _ in range(200):
            if not (root / "paused").exists():
                break
            time.sleep(0.05)
    url = args[2]
    emit({"data": {"pullRequest": {
        "url": url, "headRefOid": head, "baseRefOid": "b"*40, "state": config.get("prState", "OPEN"),
        "isDraft": config.get("draft", False), "mergeStateStatus": config.get("merge", "DIRTY"), "reviewDecision": None,
    }, "checks": {"required": 1}}, "observedAt": "2026-01-01T00:00:00Z"})
elif name == "gh-loupe" and args[:2] == ["pr", "checks"]:
    check = {"bucket": "pass", "state": "SUCCESS"} if completed else {"bucket": "fail", "state": "FAILURE"}
    if config.get("ci") == "pending":
        check = {"bucket": "pending", "state": "IN_PROGRESS"}
    emit({"data": {"checks": [check]},
          "observedAt": "2026-01-01T00:00:00Z"})
elif name == "gh-loupe" and args[:2] == ["pr", "review-threads"]:
    emit({"data": {"reviewThreads": []}})
elif name == "harnexus" and args == ["call"]:
    request = json.load(sys.stdin)
    tool, arguments = request["tool"], request["arguments"]
    marker = root / "sent.json"
    if tool == "send_to_ordinary_thread":
        if arguments["threadId"] != "fixture-worker":
            sys.exit(1)
        turn = str(uuid.uuid4())
        marker.write_text(json.dumps({"id": turn}))
        bridge({"threadId": "fixture-worker", "turnId": turn})
    elif tool == "read_thread":
        turns = [{"id": "fixture-turn", "status": "completed" if delay else "inProgress", "items": []}]
        if completed or config.get("stopped"):
            result = {"outcome": "completed", "commit": "a" * 40,
                      "tests": {"status": "passed", "evidence": "cargo test"}}
            if config.get("stopped"):
                result.update(outcome="stopped", reason=config.get("reason", "CI待機の期限切れ"))
            if config.get("questionKnown"):
                result["question"] = None
            turns[0].update(status="completed", items=[
                {"type": "agentMessage", "phase": "final_answer", "text": "朝報結果: " + json.dumps(result)}
            ])
            if config.get("scope"):
                turns[0]["items"].insert(0, {"type": "userMessage", "content": [
                    {"type": "text", "text": "朝報の作業種別: implementation\n進めてよい範囲: " + config["scope"]}
                ]})
        if arguments.get("turnLimit") == 10 and marker.exists():
            if delay:
                time.sleep(2)
            turn = json.loads(marker.read_text())["id"]
            turns.insert(0, {"id": turn, "status": "completed", "items": [
                {"type": "agentMessage", "phase": "final_answer",
                 "text": "遅れて届いた回答" if delay else "架空の回答"}
            ]})
        bridge({"thread": {"id": "fixture-worker", "status": {"type": "idle"}, "title": "担当"},
                "turns": turns, "page": {"hasMore": False, "order": "newest_first"}})
    else:
        sys.exit(1)
else:
    sys.exit(1)
