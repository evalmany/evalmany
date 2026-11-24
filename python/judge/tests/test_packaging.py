"""The judge wheel owns its implementation and versioned template resources."""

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


def test_judge_wheel_contents_and_requirements(tmp_path: Path) -> None:
    uv = shutil.which("uv")
    assert uv is not None, "uv is required to build the wheel"
    subprocess.run(
        [
            uv,
            "build",
            "--package",
            "trialkit-judge",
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
    source = ROOT / "python/judge/src/trialkit/judge"
    expected = {
        f"trialkit/judge/{file.name}"
        for file in source.iterdir()
        if file.suffix in {".py", ".json"} or file.name == "py.typed"
    }
    with zipfile.ZipFile(wheel) as archive:
        names = archive.namelist()
        assert {
            "trialkit/judge/_decision.py",
            "trialkit/judge/_decision_clients.py",
            "trialkit/judge/_decision_error.py",
        }.issubset(names)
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
        # The only other requirement is the extra that `read_template` needs.
        cases = requirements[1]
        assert canonicalize_name(cases.name) == "trialkit-cases"
        assert cases.extras == {"yaml"}
        assert {str(specifier) for specifier in cases.specifier} == {">=0.1.0", "<0.2"}
        assert str(cases.marker) == 'extra == "yaml"'
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)
