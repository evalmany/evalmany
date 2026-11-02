"""The dev packages that the tests use are installed, and a missing one is a failure in CI.

Some tests run `pytest` with a plugin (`xdist`, `pytest_timeout`, ...) and end in
`pytest.importorskip` when it is missing, so a machine without the plugin skips them with no error.
`uv sync` installs every dev package, and CI runs it. These tests make a gap fail there.
"""

from __future__ import annotations

import importlib.util

import pytest

from python.pytest.tests.environment import in_ci, lacking

# The module that each dev package of the workspace root installs, and the package.
DEV_PACKAGES = {
    "xdist": "pytest-xdist",
    "pytest_timeout": "pytest-timeout",
    "pytest_rerunfailures": "pytest-rerunfailures",
    "random_order": "pytest-random-order",
    "pytest_asyncio": "pytest-asyncio",
    "uv_build": "uv-build",
}


def test_the_dev_packages_that_the_tests_use_are_installed() -> None:
    missing = [name for module, name in DEV_PACKAGES.items() if not has_module(module)]

    if missing:
        lacking(f"these dev packages are not installed: {', '.join(missing)} (`uv sync` does it)")


def has_module(name: str) -> bool:
    return importlib.util.find_spec(name) is not None


@pytest.mark.parametrize(
    ("value", "expected"),
    [("true", True), ("1", True), (None, False), ("", False), ("0", False), ("false", False)],
)
def test_ci_is_the_variable_ci_set_to_something_but_no_or_zero(
    monkeypatch: pytest.MonkeyPatch, value: str | None, *, expected: bool
) -> None:
    if value is None:
        monkeypatch.delenv("CI", raising=False)
    else:
        monkeypatch.setenv("CI", value)

    assert in_ci() is expected


def test_a_missing_tool_fails_the_test_in_ci(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CI", "true")

    with pytest.raises(pytest.fail.Exception, match=r"^Tool X is missing, and a run in CI"):
        lacking("Tool X is missing")


def test_a_missing_tool_skips_the_test_outside_ci(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CI", raising=False)

    with pytest.raises(pytest.skip.Exception, match=r"^Tool X is missing$"):
        lacking("Tool X is missing")
