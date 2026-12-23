"""Keep the installed paths used by task-dispatch and older launchers."""

import os
import sys
from pathlib import Path

entry = Path(__file__)
binary = entry.with_name("harnexus-desk")
mode = {"morning-report.py": "morning", "dispatch-picker.py": "picker"}[entry.name]
os.execv(binary, [str(binary), mode, *sys.argv[1:]])
