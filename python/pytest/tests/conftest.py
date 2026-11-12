"""Makes the `pytester` fixture available to the tests of this package, without pytest-asyncio.

`pytest_plugins = ["pytester"]` works only in the top-level conftest of a run, and that is another
file when someone runs `pytest` for the whole repository. Importing the plugin here works in both.

The tests import their helpers as `python.pytest.tests.support`. In `importlib` mode, pytest can
make `python`, `python.pytest` and `python.pytest.tests` empty modules unless Python can import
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
    """`pytester`, with pytest-asyncio and the cache blocked in the runs that it makes.

    pytest-asyncio is a development dependency, and pytest loads it in every session that it
    finds by its entry point. It warns when its settings are not set, and these tests count the
    warnings of their sessions. The tests for pytest-asyncio ask for it (see `test_asyncio.py`).

    The cache plugin writes `.pytest_cache` at the end of a session. When that write fails (on
    Windows, `[WinError 5] Access is denied`), pytest adds a `PytestCacheWarning`, and an exact
    warning count is off by one (issue #62). The tests of `--ff` and `--lf` need the cache: they
    ask for it with `keep_pytest_cache`.
    """
    monkeypatch.setenv("PYTEST_ADDOPTS", "-p no:asyncio -p no:cacheprovider")
    return pytester


@pytest.fixture
def keep_pytest_cache(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch) -> None:
    """Lets the runs of the test write and read `.pytest_cache`, as `--ff` and `--lf` need.

    `-p cacheprovider` cannot undo `-p no:cacheprovider`: pytest has loaded the plugin by then, and
    loading it again fails with "option names already added". So this sets the variable again
    without that option. It asks for `pytester` first: the variable is set in that fixture.
    """
    monkeypatch.setenv("PYTEST_ADDOPTS", "-p no:asyncio")
