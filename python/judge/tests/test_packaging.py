"""The judge wheel owns its implementation and versioned template resources."""

from __future__ import annotations

from pathlib import Path

from python.core.tests.support import (
    assert_wheel_license,
    assert_wheel_requirements,
    built_wheel,
    wheel_files,
)

ROOT = Path(__file__).resolve().parents[3]


def test_judge_wheel_contents_and_requirements(tmp_path: Path) -> None:
    expected = wheel_files(ROOT / "python/judge/src", "evalmany/judge")
    with built_wheel("evalmany-judge", tmp_path) as (archive, metadata):
        names = archive.namelist()
        assert {
            name for name in names if not name.endswith("/") and ".dist-info/" not in name
        } == expected
        assert "evalmany/__init__.py" not in names
        # The only other requirement is the extra that read_template needs.
        assert_wheel_requirements(
            metadata,
            "evalmany-core>=0.1.0,<0.2",
            'evalmany-cases[yaml]>=0.1.0,<0.2; extra == "yaml"',
        )
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)
