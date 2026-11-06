"""Makes the modules of this folder importable by the tests.

`app` and `fake_model` sit next to the tests, not in an installed package, so the tests import them
by name. pytest adds the folder of a test module to `sys.path` in its default import mode, and not
in `--import-mode=importlib`, which the root of this repository uses. The line below works in both
modes, and with the rootdir of the repository or of this folder.
"""

from __future__ import annotations

import sys
from pathlib import Path

HERE = str(Path(__file__).resolve().parent)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
