"""Makes the helper modules of this folder importable by their names.

The tests run with `--import-mode=importlib`, which does not put the folder of a test file on
`sys.path`, and the name of this folder (`report-mlflow`) is no Python name, so a test cannot import
a helper by its path from the repository root. The helpers have names that no other package uses.
"""

from __future__ import annotations

import sys
from pathlib import Path

HERE = str(Path(__file__).resolve().parent)

if HERE not in sys.path:
    sys.path.insert(0, HERE)
