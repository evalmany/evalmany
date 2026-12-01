"""The MLflow wheel holds its module, the typing marker and the license, and needs only core."""

from __future__ import annotations

import email
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

from packaging.requirements import Requirement

from python.core.tests.support import assert_wheel_license

ROOT = Path(__file__).resolve().parents[3]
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
    uv = shutil.which("uv")
    assert uv is not None, "uv is required to build the wheel"
    command = [
        uv,
        "build",
        "--package",
        "trialkit-report-mlflow",
        "--wheel",
        "--out-dir",
        str(tmp_path),
        "--no-build-isolation",
        "--offline",
        "--python",
        sys.executable,
    ]
    subprocess.run(command, cwd=ROOT, check=True, capture_output=True, text=True, timeout=180)

    (wheel,) = tmp_path.glob("*.whl")
    with zipfile.ZipFile(wheel) as archive:
        names = archive.namelist()
        assert {name for name in names if not name.endswith("/") and ".dist-info/" not in name} == {
            f"trialkit/report_mlflow/{module}" for module in _MODULES
        }
        assert "trialkit/__init__.py" not in names
        (metadata_name,) = [name for name in names if name.endswith(".dist-info/METADATA")]
        metadata = email.message_from_bytes(archive.read(metadata_name))
        assert metadata["Name"] == "trialkit-report-mlflow"
        requirements = [Requirement(value) for value in metadata.get_all("Requires-Dist", [])]
        assert [requirement.name for requirement in requirements] == ["trialkit-core"]
        assert {str(specifier) for specifier in requirements[0].specifier} == {">=0.1.0", "<0.2"}
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)
