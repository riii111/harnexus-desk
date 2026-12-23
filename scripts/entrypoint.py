"""Run the installed picker from its script path."""

import os
import sys
from pathlib import Path

binary = Path(__file__).with_name("harnexus-desk")
os.execv(binary, [str(binary), "picker", *sys.argv[1:]])
