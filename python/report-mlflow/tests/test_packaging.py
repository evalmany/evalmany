"""The MLflow wheel holds its module, the typing marker and the license, and needs only core."""

from __future__ import annotations

from pathlib import Path

from python.core.tests.support import assert_wheel_license, assert_wheel_requirements, built_wheel

_MODULES = {
    "__init__.py",
    "_api.py",
    "_connection.py",
    "_history.py",
    "_http.py",
    "_mapping.py",
    "_prompt.py",
    "_reporter.py",
    "_upload.py",
    "py.typed",
}


def test_wheel_contents_and_metadata(tmp_path: Path) -> None:
    with built_wheel("trialkit-report-mlflow", tmp_path) as (archive, metadata):
        names = archive.namelist()
        assert {name for name in names if not name.endswith("/") and ".dist-info/" not in name} == {
            f"trialkit/report_mlflow/{module}" for module in _MODULES
        }
        assert "trialkit/__init__.py" not in names
        assert metadata["Name"] == "trialkit-report-mlflow"
        assert_wheel_requirements(metadata, "trialkit-core>=0.1.0,<0.2")
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)
