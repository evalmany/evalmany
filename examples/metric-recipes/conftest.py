"""Makes `recipes`, `calibrate` and the helpers of `test/` importable by the tests.

They sit next to the tests, not in an installed package, so the tests import them by name. pytest
adds a folder to `sys.path` in its default import mode, and not in `--import-mode=importlib`, which
the root of this repository uses. The lines below work in both modes.
"""

from __future__ import annotations

import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
for folder in (HERE, HERE / "test"):
    if str(folder) not in sys.path:
        sys.path.insert(0, str(folder))
