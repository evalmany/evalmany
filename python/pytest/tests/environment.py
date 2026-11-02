"""What a missing tool means for a test.

A developer who has not installed every dev package can still run the tests: a test that needs one
skips. In CI (the variable `CI` is set), the same gap must fail. A run that skips part of the
suite and passes is a gate that ran less than it says.
"""

from __future__ import annotations

import os
from typing import NoReturn

import pytest


def in_ci() -> bool:
    """True when the variable `CI` is set, and not to `0` or `false`."""
    return os.environ.get("CI", "") not in ("", "0", "false")


def lacking(what: str) -> NoReturn:
    """Ends the test because the machine lacks `what`: a failure in CI, a skip elsewhere."""
    if in_ci():
        pytest.fail(f"{what}, and a run in CI must not skip the tests that need it", pytrace=False)
    pytest.skip(what)
