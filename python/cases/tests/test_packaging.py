"""The cases wheel owns its namespace modules, typing marker and optional YAML parser."""

from __future__ import annotations

from email.message import Message
from pathlib import Path

import pytest

from python.core.tests.support import (
    assert_wheel_license,
    assert_wheel_requirements,
    built_wheel,
    wheel_files,
    wheel_release_range,
)

ROOT = Path(__file__).resolve().parents[3]


def test_cases_wheel_contents_and_requirements(tmp_path: Path) -> None:
    expected = wheel_files(ROOT / "python/cases/src", "evalmany/cases")
    with built_wheel("evalmany-cases", tmp_path) as (archive, metadata):
        names = archive.namelist()
        assert {
            name for name in names if not name.endswith("/") and ".dist-info/" not in name
        } == expected
        assert "evalmany/__init__.py" not in names
        assert_wheel_requirements(
            metadata,
            f"evalmany-core{wheel_release_range(metadata)}",
            'ruamel-yaml>=0.17.11,<0.20; extra == "yaml"',
        )
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)


def test_wheel_requirements_ignore_order_but_keep_markers_and_multiplicity() -> None:
    core = "evalmany-core>=0.1.0,<0.2"
    cases = 'evalmany-cases[yaml]>=0.1.0,<0.2; extra == "yaml"'
    metadata = Message()
    metadata["Requires-Dist"] = "evalmany_cases[yaml]<0.2,>=0.1.0; extra == 'yaml'"
    metadata["Requires-Dist"] = core
    assert_wheel_requirements(metadata, core, cases)
    for expected in [
        (core,),
        (cases, core, core),
        (core, cases.replace('== "yaml"', '== "toml"')),
        (core, cases.replace("[yaml]", "")),
    ]:
        with pytest.raises(AssertionError):
            assert_wheel_requirements(metadata, *expected)
