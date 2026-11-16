"""The cases wheel owns its namespace modules, typing marker and optional YAML parser."""

from __future__ import annotations

import email
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name

from python.core.tests.support import assert_wheel_license

ROOT = Path(__file__).resolve().parents[3]


def test_cases_wheel_contents_and_requirements(tmp_path: Path) -> None:
    uv = shutil.which("uv")
    assert uv is not None, "uv is required to build the wheel"
    subprocess.run(
        [
            uv,
            "build",
            "--package",
            "trialkit-cases",
            "--wheel",
            "--out-dir",
            str(tmp_path),
            "--no-build-isolation",
            "--offline",
            "--python",
            sys.executable,
        ],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
        timeout=180,
    )
    (wheel,) = tmp_path.glob("*.whl")
    source = ROOT / "python/cases/src/trialkit/cases"
    expected = {
        f"trialkit/cases/{file.name}"
        for file in source.iterdir()
        if file.suffix in {".py", ".json"} or file.name == "py.typed"
    }
    with zipfile.ZipFile(wheel) as archive:
        names = archive.namelist()
        assert {
            name for name in names if not name.endswith("/") and ".dist-info/" not in name
        } == expected
        assert "trialkit/__init__.py" not in names
        (metadata_name,) = [name for name in names if name.endswith(".dist-info/METADATA")]
        metadata = email.message_from_bytes(archive.read(metadata_name))
        requirements = [Requirement(value) for value in metadata.get_all("Requires-Dist", [])]
        assert len(requirements) == 2
        assert requirements[0].name == "trialkit-core"
        assert {str(specifier) for specifier in requirements[0].specifier} == {">=0.1.0", "<0.2"}
        yaml = requirements[1]
        assert canonicalize_name(yaml.name) == "ruamel-yaml"
        assert {str(specifier) for specifier in yaml.specifier} == {">=0.17.11", "<0.20"}
        assert str(yaml.marker) == 'extra == "yaml"'
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)
