"""The cases wheel owns its namespace modules, typing marker and optional YAML parser."""

from __future__ import annotations

from email.message import Message
from pathlib import Path

import pytest

from python.core.tests.support import assert_wheel_license, assert_wheel_requirements, built_wheel

ROOT = Path(__file__).resolve().parents[3]


def test_cases_wheel_contents_and_requirements(tmp_path: Path) -> None:
    source = ROOT / "python/cases/src/trialkit/cases"
    expected = {
        f"trialkit/cases/{file.name}"
        for file in source.iterdir()
        if file.suffix in {".py", ".json"} or file.name == "py.typed"
    }
    with built_wheel("trialkit-cases", tmp_path) as (archive, metadata):
        names = archive.namelist()
        assert {
            name for name in names if not name.endswith("/") and ".dist-info/" not in name
        } == expected
        assert "trialkit/__init__.py" not in names
        assert_wheel_requirements(
            metadata,
            "trialkit-core>=0.1.0,<0.2",
            'ruamel-yaml>=0.17.11,<0.20; extra == "yaml"',
        )
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)


def test_wheel_requirements_ignore_order_but_keep_markers_and_multiplicity() -> None:
    core = "trialkit-core>=0.1.0,<0.2"
    cases = 'trialkit-cases[yaml]>=0.1.0,<0.2; extra == "yaml"'
    metadata = Message()
    metadata["Requires-Dist"] = "trialkit_cases[yaml]<0.2,>=0.1.0; extra == 'yaml'"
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
