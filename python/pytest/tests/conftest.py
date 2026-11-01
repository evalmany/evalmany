"""Makes the `pytester` fixture available to the tests of this package.

`pytest_plugins = ["pytester"]` works only in the top-level conftest of a run, and that is another
file when someone runs `pytest` for the whole repository. Importing the plugin here works in both.
"""

from __future__ import annotations

import pytest


def pytest_configure(config: pytest.Config) -> None:
    config.pluginmanager.import_plugin("pytester")
