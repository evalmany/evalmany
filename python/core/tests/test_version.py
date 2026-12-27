import tomllib
from pathlib import Path

import pytest

import evalmany.core as core
from evalmany.core import adapter
from evalmany.core._version import VERSION


def test_the_version_in_the_events_is_the_version_of_the_distribution() -> None:
    pyproject = Path(__file__).resolve().parents[1] / "pyproject.toml"
    assert tomllib.loads(pyproject.read_text("utf-8"))["project"]["version"] == VERSION


@pytest.mark.parametrize("name", ["Run", "start_run", "VERSION"])
def test_run_plumbing_and_version_are_not_root_exports(name: str) -> None:
    assert not hasattr(core, name)


def test_run_plumbing_is_an_adapter_api() -> None:
    assert callable(adapter.start_run)
    assert adapter.Run is not None
