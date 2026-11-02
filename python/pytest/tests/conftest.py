"""Makes the `pytester` fixture available to the tests of this package, without pytest-asyncio.

`pytest_plugins = ["pytester"]` works only in the top-level conftest of a run, and that is another
file when someone runs `pytest` for the whole repository. Importing the plugin here works in both.

The tests import their helpers as `python.pytest.tests.support`. In `importlib` mode, pytest 8.0
makes `python`, `python.pytest` and `python.pytest.tests` empty modules unless Python can import
them, and then that import fails. The root of the repository on `sys.path` lets Python import them.
The CI job for the oldest supported pytest runs these tests.

Each test runs in an empty directory of its own (`working_directory`).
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


@pytest.fixture(autouse=True)
def working_directory(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Runs the test in an empty directory.

    A suite that gets no `reporters` writes `eval-results/` to the working directory. A test that
    runs a suite in its own process (`test_runs.py`) must not leave that folder in the repository.
    """
    monkeypatch.chdir(tmp_path)


@pytest.fixture
def pytester(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch) -> pytest.Pytester:
    """`pytester`, with pytest-asyncio blocked in the runs that it makes.

    pytest-asyncio is a development dependency, and pytest loads it in every session that it
    finds by its entry point. It warns when its settings are not set, and these tests count the
    warnings of their sessions. The tests for pytest-asyncio ask for it (`-p asyncio`): pytest
    applies `PYTEST_ADDOPTS` before the arguments of the run, so the argument wins.
    """
    monkeypatch.setenv("PYTEST_ADDOPTS", "-p no:asyncio")
    return pytester
