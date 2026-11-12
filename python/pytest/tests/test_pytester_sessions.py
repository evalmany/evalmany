"""The sessions that these tests run with `pytester` write no `.pytest_cache` (issue #62).

The cache plugin writes `.pytest_cache` at the end of a session. When that write fails (on Windows,
`[WinError 5] Access is denied`), pytest adds a `PytestCacheWarning`, and a test that counts the
warnings of its session fails once in thousands of runs. `conftest.py` blocks the plugin.
"""

from __future__ import annotations

import pytest


def test_a_session_of_pytester_writes_no_cache(pytester: pytest.Pytester) -> None:
    pytester.makepyfile(test_demo="def test_ok():\n    pass\n")

    result = pytester.runpytest()

    result.assert_outcomes(passed=1, warnings=0)
    assert not (pytester.path / ".pytest_cache").exists()
