"""The distribution carries the console script and an action pin through both build paths."""

from __future__ import annotations

import email
import re
import shutil
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path

from packaging.requirements import Requirement

from python.core.tests.support import assert_wheel_license

ROOT = Path(__file__).resolve().parents[3]
PIN = re.compile(r'ACTION_COMMIT = "([a-f0-9]{40})"')


def test_wheel_and_sdist_embed_release_commit(tmp_path: Path) -> None:
    uv = shutil.which("uv")
    assert uv is not None
    common = ["--no-build-isolation", "--offline", "--python", sys.executable]
    subprocess.run(
        [
            uv,
            "build",
            "--package",
            "trialkit",
            "--wheel",
            "--sdist",
            "--out-dir",
            str(tmp_path),
            *common,
        ],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
        timeout=180,
    )
    (wheel,) = tmp_path.glob("*.whl")
    (sdist,) = tmp_path.glob("*.tar.gz")
    commit = subprocess.run(
        ["git", "rev-parse", "--verify", "HEAD^{commit}"],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    ).stdout.strip()
    subprocess.run(
        ["git", "cat-file", "-e", f"{commit}:action/action.yml"], cwd=ROOT, check=True, timeout=30
    )
    with zipfile.ZipFile(wheel) as archive:
        names = archive.namelist()
        assert "trialkit/cli/__init__.py" in names
        assert "trialkit/cli/py.typed" in names
        assert "trialkit/__init__.py" not in names
        (metadata_name,) = [name for name in names if name.endswith(".dist-info/METADATA")]
        metadata = email.message_from_bytes(archive.read(metadata_name))
        requirements = [Requirement(value) for value in metadata.get_all("Requires-Dist", [])]
        assert len(requirements) == 1
        assert requirements[0].name == "trialkit-core"
        assert {str(part) for part in requirements[0].specifier} == {">=0.1.0", "<0.2"}
        (entry_name,) = [name for name in names if name.endswith(".dist-info/entry_points.txt")]
        assert "trialkit = trialkit.cli:main" in archive.read(entry_name).decode()
        match = PIN.search(archive.read("trialkit/cli/_version.py").decode())
        assert match is not None
        assert match[1] == commit
        assert_wheel_license(archive, metadata)
    with tarfile.open(sdist) as archive:
        backend = [name for name in archive.getnames() if name.endswith("/_build.py")]
        versions = [
            name for name in archive.getnames() if name.endswith("/src/trialkit/cli/_version.py")
        ]
        assert len(backend) == len(versions) == 1
        source = archive.extractfile(versions[0])
        assert source is not None
        match = PIN.search(source.read().decode())
        assert match is not None
        assert match[1] == commit
    outside = tmp_path / "from-sdist"
    subprocess.run(
        [uv, "build", "--wheel", "--out-dir", str(outside), *common, str(sdist)],
        cwd=tmp_path,
        check=True,
        capture_output=True,
        text=True,
        timeout=180,
    )
    (rebuilt,) = outside.glob("*.whl")
    with zipfile.ZipFile(rebuilt) as archive:
        match = PIN.search(archive.read("trialkit/cli/_version.py").decode())
        assert match is not None
        assert match[1] == commit
