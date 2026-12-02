"""The judge wheel owns its implementation and versioned template resources."""

from __future__ import annotations

from pathlib import Path

from python.core.tests.support import assert_wheel_license, assert_wheel_requirements, built_wheel

ROOT = Path(__file__).resolve().parents[3]


def test_judge_wheel_contents_and_requirements(tmp_path: Path) -> None:
    source = ROOT / "python/judge/src/trialkit/judge"
    expected = {
        f"trialkit/judge/{file.name}"
        for file in source.iterdir()
        if file.suffix in {".py", ".json"} or file.name == "py.typed"
    }
    with built_wheel("trialkit-judge", tmp_path) as (archive, metadata):
        names = archive.namelist()
        assert {
            "trialkit/judge/_decision.py",
            "trialkit/judge/_decision_clients.py",
            "trialkit/judge/_reply.py",
        }.issubset(names)
        assert {
            name for name in names if not name.endswith("/") and ".dist-info/" not in name
        } == expected
        assert "trialkit/__init__.py" not in names
        # The only other requirement is the extra that read_template needs.
        assert_wheel_requirements(
            metadata,
            "trialkit-core>=0.1.0,<0.2",
            'trialkit-cases[yaml]>=0.1.0,<0.2; extra == "yaml"',
        )
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)
