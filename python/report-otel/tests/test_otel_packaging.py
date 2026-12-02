"""The OpenTelemetry wheel holds its modules, the typing marker and the license, and needs core and
the OpenTelemetry API from the first release that has no known advisory."""

from __future__ import annotations

from pathlib import Path

from python.core.tests.support import assert_wheel_license, assert_wheel_requirements, built_wheel

_MODULES = {
    "__init__.py",
    "_mapping.py",
    "_reporter.py",
    "_time.py",
    "py.typed",
}


def test_wheel_contents_and_metadata(tmp_path: Path) -> None:
    with built_wheel("trialkit-report-otel", tmp_path) as (archive, metadata):
        names = archive.namelist()
        assert {name for name in names if not name.endswith("/") and ".dist-info/" not in name} == {
            f"trialkit/report_otel/{module}" for module in _MODULES
        }
        assert "trialkit/__init__.py" not in names
        assert metadata["Name"] == "trialkit-report-otel"
        # 1.45.2 is the first release of the API that GHSA-mf5v-w3w3-f6cg does not affect.
        assert_wheel_requirements(
            metadata, "trialkit-core>=0.1.0,<0.2", "opentelemetry-api>=1.45.2,<2"
        )
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)
