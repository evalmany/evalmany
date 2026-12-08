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
    "_cases.py",
    "_checks.py",
    "_context.py",
    "_decision.py",
    "_definitions.py",
    "_diagnostic.py",
    "_discover.py",
    "_errors.py",
    "_events.py",
    "_hashing.py",
    "_json_syntax.py",
    "_jsonl.py",
    "_jsontext.py",
    "_junit.py",
    "_logs.py",
    "_model.py",
    "_policy.py",
    "_read.py",
    "_redaction.py",
    "_report.py",
    "_reporters.py",
    "_results.py",
    "_run.py",
    "_sampling.py",
    "_score.py",
    "_spans.py",
    "_stream.py",
    "_testform.py",
    "_time.py",
    "_trial.py",
    "_usage.py",
    "_util.py",
    "_validate.py",
    "_version.py",
    "_with_usage.py",
    "adapter.py",
    "internal.py",
    "otel.py",
    "py.typed",
    "stats.py",
    "testing.py",
    "util.py",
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
