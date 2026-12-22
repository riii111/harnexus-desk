"""Synthetic responses for commands invoked by the Desk fixture."""
import json
import os
import sys
import time
import uuid
from pathlib import Path

root = Path(os.environ["DESK_FIXTURE_ROOT"])
delay = json.loads((root / "fixture-config.json").read_text())["delay"]
name = Path(sys.argv[0]).name
args = sys.argv[1:]


def emit(value):
    print(json.dumps(value))


def bridge(value):
    emit({"outcome": "done", "result": {"content": [{"type": "text", "text": json.dumps(value)}]}})


if name == "yq":
    print(Path(args[-1]).read_text())
elif name == "harnexus-crew" and args == [
    "monitor", "list", "--manifest", str(root / "manifest"), "--state", str(root / "state"), "--all"
]:
    print((root / "state").read_text())
elif name == "harnexus-crew" and args[:2] == ["state", "--request"]:
    request = json.loads(Path(args[2]).read_text())
    emit({"kind": "launch", "taskId": request["taskId"], "workerThreadId": "fixture-worker"})
elif name == "gh-loupe" and args[:2] == ["pr", "overview"]:
    url = args[2]
    emit({"data": {"pullRequest": {
        "url": url, "headRefOid": "a"*40, "baseRefOid": "b"*40, "state": "OPEN",
        "isDraft": False, "mergeStateStatus": "DIRTY", "reviewDecision": None,
    }, "checks": {"required": 1}}, "observedAt": "2026-01-01T00:00:00Z"})
elif name == "gh-loupe" and args[:2] == ["pr", "checks"]:
    emit({"data": {"checks": [{"bucket": "fail", "state": "FAILURE"}]},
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
