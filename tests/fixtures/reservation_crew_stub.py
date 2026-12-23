import json
import os
from pathlib import Path
import sys

if sys.argv[1:] == ["reports", "--parent", "parent-1", "--generation", "generation-1", "--task-id", "org/repo#7"]:
    print((Path(os.environ["HOME"]) / "crew-report.json").read_text())
    sys.exit(0)
value = json.load(sys.stdin)
if sys.argv[1:] != ["reservation-observe"] or value != {"kind":"candidate","taskId":"org/repo#7","slotId":"example-slot"}:
    sys.exit(1)
candidate_path = Path(os.environ["HOME"]) / "crew-candidate.json"
if candidate_path.exists():
    print(json.dumps({"candidate": json.loads(candidate_path.read_text())}))
    sys.exit(0)
print(json.dumps({"candidate":{"taskId":"org/repo#7","identities":["gh:org/repo#7"],"repositories":["org/repo"],"issues":["org/repo#7"],"operations":["research"],"slotId":"example-slot","startsAt":"2030-01-01T06:00:00+09:00","endsAt":"2030-01-01T07:00:00+09:00","slotLimit":2,"continuationLimit":1}}))
