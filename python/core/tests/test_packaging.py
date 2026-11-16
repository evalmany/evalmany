"""The core wheel contains exactly its public implementation modules."""

from __future__ import annotations

import email
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

from python.core.tests.support import assert_wheel_license

ROOT = Path(__file__).resolve().parents[3]
_MODULES = {
    "__init__.py",
    "adapter.py",
    "cases.py",
    "checks.py",
    "context.py",
    "definitions.py",
    "errors.py",
    "events.py",
    "hashing.py",
    "jsonl.py",
    "jsontext.py",
    "logs.py",
    "otel.py",
    "policy.py",
    "py.typed",
    "read.py",
    "report.py",
    "reporters.py",
    "results.py",
    "run.py",
    "score.py",
    "spans.py",
    "stats.py",
    "testform.py",
    "trial.py",
    "usage.py",
    "util.py",
    "validate.py",
    "version.py",
    "with_usage.py",
}


def test_wheel_contents_and_metadata(tmp_path: Path) -> None:
    uv = shutil.which("uv")
    assert uv is not None, "uv is required to build the wheel"
    command = [
        uv,
        "build",
        "--package",
        "trialkit-core",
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
            f"trialkit/core/{module}" for module in _MODULES
        }
        assert "trialkit/__init__.py" not in names
        (metadata_name,) = [name for name in names if name.endswith(".dist-info/METADATA")]
        metadata = email.message_from_bytes(archive.read(metadata_name))
        assert metadata["Name"] == "trialkit-core"
        assert metadata.get_all("Requires-Dist", []) == []
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)
