"""The OpenTelemetry wheel holds its modules, the typing marker and the license, and needs core and
the OpenTelemetry API from the first release that has no known advisory."""

from __future__ import annotations

from pathlib import Path

from python.core.tests.support import (
    assert_wheel_license,
    assert_wheel_requirements,
    built_wheel,
    wheel_files,
    wheel_release_range,
)

ROOT = Path(__file__).resolve().parents[3]


def test_wheel_contents_and_metadata(tmp_path: Path) -> None:
    with built_wheel("evalmany-report-otel", tmp_path) as (archive, metadata):
        names = archive.namelist()
        assert {
            name for name in names if not name.endswith("/") and ".dist-info/" not in name
        } == wheel_files(ROOT / "python/report-otel/src", "evalmany/report_otel")
        assert "evalmany/__init__.py" not in names
        assert metadata["Name"] == "evalmany-report-otel"
        # 1.45.2 is the first release of the API that GHSA-mf5v-w3w3-f6cg does not affect.
        assert_wheel_requirements(
            metadata,
            f"evalmany-core{wheel_release_range(metadata)}",
            "opentelemetry-api>=1.45.2,<2",
        )
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)
