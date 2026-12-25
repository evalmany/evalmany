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

import pytest
from packaging.requirements import Requirement

from python.core.tests.support import assert_wheel_license

ROOT = Path(__file__).resolve().parents[3]
PIN = re.compile(r'ACTION_COMMIT = "([a-f0-9]{40})"')
SHARED = {
    "trialkit/cli/cli-help.txt": "spec/fixtures/cli/help.txt",
    "trialkit/cli/_render/report-v1.html": "spec/report-v1.html",
    "trialkit/cli/_init/workflow-template.yml": "spec/workflow-template.yml",
}


def test_source_has_no_claimed_release_commit() -> None:
    source = (ROOT / "python/cli/src/trialkit/cli/_version.py").read_text(encoding="utf-8")
    assert 'ACTION_COMMIT = "__TRIALKIT_ACTION_COMMIT__"' in source


@pytest.mark.parametrize("kind", ["--wheel", "--sdist"])
@pytest.mark.parametrize("pin", ["__TRIALKIT_ACTION_COMMIT__", "0" * 40])
def test_gitless_source_build_without_verified_pin_fails(
    tmp_path: Path, kind: str, pin: str
) -> None:
    uv = shutil.which("uv")
    assert uv is not None
    source = tmp_path / "source"
    shutil.copytree(
        ROOT / "python/cli",
        source,
        ignore=shutil.ignore_patterns(
            "__pycache__", "*.pyc", "dist", ".pytest_cache", ".ruff_cache"
        ),
    )
    version = source / "src/trialkit/cli/_version.py"
    text = version.read_text(encoding="utf-8")
    version.write_text(text.replace("__TRIALKIT_ACTION_COMMIT__", pin), encoding="utf-8")
    output = tmp_path / "dist"
    result = subprocess.run(
        [
            uv,
            "build",
            kind,
            "--no-build-isolation",
            "--offline",
            "--python",
            sys.executable,
            "--out-dir",
            str(output),
            str(source),
        ],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
    )
    assert result.returncode != 0
    assert "Git checkout" in result.stdout + result.stderr
    assert not list(output.glob("*.whl"))
    assert not list(output.glob("*.tar.gz"))


def test_source_build_rejects_commit_without_the_action(tmp_path: Path) -> None:
    uv = shutil.which("uv")
    assert uv is not None
    repo = tmp_path / "repo"
    subprocess.run(["git", "init", "--quiet", str(repo)], check=True, timeout=30)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=trialkit",
            "-c",
            "user.email=trialkit@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "--no-verify",
            "--quiet",
            "-m",
            "empty",
        ],
        cwd=repo,
        check=True,
        timeout=30,
    )
    source = repo / "python/cli"
    shutil.copytree(
        ROOT / "python/cli",
        source,
        ignore=shutil.ignore_patterns(
            "__pycache__", "*.pyc", "dist", ".pytest_cache", ".ruff_cache"
        ),
    )
    result = subprocess.run(
        [
            uv,
            "build",
            "--wheel",
            "--no-build-isolation",
            "--offline",
            "--python",
            sys.executable,
            "--out-dir",
            str(tmp_path / "dist"),
            str(source),
        ],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
    )
    assert result.returncode != 0
    assert "action/action.yml" in result.stdout + result.stderr
    assert not list((tmp_path / "dist").glob("*.whl"))


# Two 180 s builds and two 30 s Git probes, plus 60 s for setup and archive inspection.
@pytest.mark.timeout(2 * 180 + 2 * 30 + 60)
@pytest.mark.parametrize("cache_marker", [False, True])
def test_wheel_and_sdist_embed_release_commit(tmp_path: Path, *, cache_marker: bool) -> None:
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
    shared = {name: (ROOT / source).read_bytes() for name, source in SHARED.items()}
    with zipfile.ZipFile(wheel) as archive:
        names = archive.namelist()
        assert "trialkit/cli/__init__.py" in names
        assert "trialkit/cli/py.typed" in names
        assert {name: archive.read(name) for name in SHARED} == shared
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
    # uv can unpack into a cache with its own .git marker two levels above the sdist.
    project = sdist
    if cache_marker:
        (tmp_path / ".git").touch()
        unpacked = tmp_path / "cache"
        with tarfile.open(sdist) as archive:
            archive.extractall(unpacked, filter="data")
        (project,) = unpacked.iterdir()
    subprocess.run(
        [uv, "build", "--wheel", "--out-dir", str(outside), *common, str(project)],
        cwd=tmp_path,
        check=True,
        capture_output=True,
        text=True,
        timeout=180,
    )
    (rebuilt,) = outside.glob("*.whl")
    with zipfile.ZipFile(rebuilt) as archive:
        assert {name: archive.read(name) for name in SHARED} == shared
        match = PIN.search(archive.read("trialkit/cli/_version.py").decode())
        assert match is not None
        assert match[1] == commit
