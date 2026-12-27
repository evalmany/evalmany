"""Build real wheels offline and check their namespace modules and metadata."""

from __future__ import annotations

from pathlib import Path

from python.core.tests.support import (
    assert_wheel_license,
    assert_wheel_requirements,
    built_wheel,
    wheel_files,
)

ROOT = Path(__file__).resolve().parents[3]


def test_wheel_contents_and_requirements(tmp_path: Path) -> None:
    with built_wheel("evalmany-scorers", tmp_path) as (archive, metadata):
        names = archive.namelist()
        assert {
            name for name in names if not name.endswith("/") and ".dist-info/" not in name
        } == wheel_files(ROOT / "python/scorers/src", "evalmany/scorers")
        assert "evalmany/__init__.py" not in names
        assert_wheel_requirements(metadata, "evalmany-core>=0.1.0,<0.2")
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(
            archive,
            metadata,
            expression="MIT AND Unicode-3.0",
            notices=(ROOT / "python/scorers/UNICODE-LICENSE",),
        )
