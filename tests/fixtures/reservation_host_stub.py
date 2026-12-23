import json
import os
from pathlib import Path
import sys
import uuid

path = Path(os.environ["HOME"]) / "host-fixture.json"
state = json.loads(path.read_text()) if path.exists() else {"reservations": {}, "operations": {}}
data = json.load(sys.stdin)
operation = sys.argv[2]
reservations = state["reservations"]
operations = state["operations"]
if operation == "reservation-get":
    result = reservations.get(data["reservationId"], {"error": "not_found"})
elif operation == "reservation-status":
    result = operations.get(data.get("operationId"), {"error": "not_found"})
    if "reservationId" in result:
        current = reservations[result["reservationId"]]
        result = {**result, "status": current["status"] if current["revision"] == result["revision"] else "unknown"}
elif operation == "reservation-propose":
    old = reservations.get(data["reservationId"])
    if (old or {}).get("revision") != data["expectedRevision"]:
        result = {"error": "revision_changed"}
    else:
        revision = str(uuid.uuid4())
        record = {"reservationId":data["reservationId"], "revision":revision, "status":"awaiting_confirmation", "proposal":data["proposal"], "parentThreadId":None, "generation":None}
        reservations[data["reservationId"]] = record
        result = {"operationId":data["operationId"], "reservationId":data["reservationId"], "revision":revision, "status":"awaiting_confirmation"}
        operations[data["operationId"]] = result
elif operation == "reservation-cancel":
    record = reservations[data["reservationId"]]
    if record["revision"] != data["revision"]:
        result = {"error":"revision_changed"}
    else:
        record["status"] = "cancelled"
        result = {"operationId":data["operationId"], "reservationId":data["reservationId"], "revision":data["revision"], "status":"cancelled"}
        operations[data["operationId"]] = result
else:
    sys.exit(1)
if operation in ("reservation-propose", "reservation-cancel"):
    path.write_text(json.dumps(state))
    Path(os.environ["HARNEXUS_STATE_PATH"] + ".autonomy.sqlite").touch()
print(json.dumps(result))
