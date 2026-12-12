"""Makes `redteam_app` importable by the tests and the scripts of this folder.

The repository runs pytest with `--import-mode=importlib`, which does not add the folder of a test
module to `sys.path`. The lines below work in both modes.
"""

from __future__ import annotations

import sys
from pathlib import Path

HERE = str(Path(__file__).resolve().parent)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
