"""The OpenTelemetry wheel holds its modules, the typing marker and the license, and needs core and
the OpenTelemetry API from the first release that has no known advisory."""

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
    "_mapping.py",
    "_reporter.py",
    "_time.py",
    "py.typed",
}


def test_wheel_contents_and_metadata(tmp_path: Path) -> None:
    uv = shutil.which("uv")
    assert uv is not None, "uv is required to build the wheel"
    command = [
        uv,
        "build",
        "--package",
        "trialkit-report-otel",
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
            f"trialkit/report_otel/{module}" for module in _MODULES
        }
        assert "trialkit/__init__.py" not in names
        (metadata_name,) = [name for name in names if name.endswith(".dist-info/METADATA")]
        metadata = email.message_from_bytes(archive.read(metadata_name))
        assert metadata["Name"] == "trialkit-report-otel"
        requirements = {
            requirement.name: {str(specifier) for specifier in requirement.specifier}
            for requirement in map(Requirement, metadata.get_all("Requires-Dist", []))
        }
        # 1.45.2 is the first release of the API that GHSA-mf5v-w3w3-f6cg does not affect.
        assert requirements == {
            "trialkit-core": {">=0.1.0", "<0.2"},
            "opentelemetry-api": {">=1.45.2", "<2"},
        }
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)
