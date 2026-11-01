"""Makes the `pytester` fixture available to the tests of this package.

`pytest_plugins = ["pytester"]` works only in the top-level conftest of a run, and that is another
file when someone runs `pytest` for the whole repository. Importing the plugin here works in both.

The tests import their helpers as `python.pytest.tests.support`. In `importlib` mode, pytest 8.0
makes `python`, `python.pytest` and `python.pytest.tests` empty modules unless Python can import
them, and then that import fails. The root of the repository on `sys.path` lets Python import them.
The CI job for the oldest supported pytest runs these tests.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def pytest_configure(config: pytest.Config) -> None:
    config.pluginmanager.import_plugin("pytester")
