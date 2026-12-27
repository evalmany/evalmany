"""The core wheel contains exactly its public implementation modules."""

from __future__ import annotations

import email
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

from python.core.tests.support import assert_wheel_license, wheel_files

ROOT = Path(__file__).resolve().parents[3]


def test_wheel_contents_and_metadata(tmp_path: Path) -> None:
    uv = shutil.which("uv")
    assert uv is not None, "uv is required to build the wheel"
    command = [
        uv,
        "build",
        "--package",
        "evalmany-core",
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
        assert {
            name for name in names if not name.endswith("/") and ".dist-info/" not in name
        } == wheel_files(ROOT / "python/core/src", "evalmany/core")
        assert "evalmany/__init__.py" not in names
        (metadata_name,) = [name for name in names if name.endswith(".dist-info/METADATA")]
        metadata = email.message_from_bytes(archive.read(metadata_name))
        assert metadata["Name"] == "evalmany-core"
        assert metadata.get_all("Requires-Dist", []) == []
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)
