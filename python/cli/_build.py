"""Embed the release commit and shared report template in the sdist and wheel.

An editable source install resolves its pin from Git at runtime. A wheel built from a generated
sdist keeps that sdist's verified pin without requiring Git on the consumer's machine.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import uv_build

_ROOT = Path(__file__).resolve().parent
_VERSION = Path("src/trialkit/cli/_version.py")
# The shared files of `spec/` that the package carries, and where each one goes.
_SHARED = {
    "spec/fixtures/cli/help.txt": Path("src/trialkit/cli/cli-help.txt"),
    "spec/report-v1.html": Path("src/trialkit/cli/_render/report-v1.html"),
    "spec/workflow-template.yml": Path("src/trialkit/cli/_init/workflow-template.yml"),
}
_PIN = re.compile(r'^ACTION_COMMIT = "([a-f0-9]{40}|__TRIALKIT_ACTION_COMMIT__)"$', re.MULTILINE)
_NO_PIN = (
    "cannot embed the CLI action commit: build from a Git checkout containing action/action.yml "
    "or from a generated trialkit source distribution with its embedded pin"
)


def _release_commit() -> str | None:
    repository = _ROOT.parent.parent
    if (_ROOT / "PKG-INFO").is_file() or not (repository / ".git").exists():
        return None
    try:
        commit = subprocess.run(
            ["git", "rev-parse", "--verify", "HEAD^{commit}"],
            cwd=repository,
            check=True,
            capture_output=True,
            text=True,
            timeout=30,
        ).stdout.strip()
        if not re.fullmatch(r"[a-f0-9]{40}", commit):
            raise RuntimeError(_NO_PIN)
        subprocess.run(
            ["git", "cat-file", "-e", f"{commit}:action/action.yml"],
            cwd=repository,
            check=True,
            capture_output=True,
            timeout=30,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise RuntimeError(_NO_PIN) from error
    return commit


def _build(
    kind: str,
    destination: str,
    config_settings: Mapping[str, Any] | None,
    metadata: str | None = None,
) -> str:
    destination = str(Path(destination).resolve())
    if metadata is not None:
        metadata = str(Path(metadata).resolve())
    commit = _release_commit()
    from_checkout = commit is not None
    text = (_ROOT / _VERSION).read_text(encoding="utf-8")
    pins = _PIN.findall(text)
    if len(pins) != 1:
        raise RuntimeError("CLI action pin is missing or repeated")
    if commit is None:
        # An extracted sdist carries PKG-INFO and the pin validated when it was built from Git.
        if not (_ROOT / "PKG-INFO").is_file() or not re.fullmatch(r"[a-f0-9]{40}", pins[0]):
            raise RuntimeError(_NO_PIN)
        commit = pins[0]
    with tempfile.TemporaryDirectory(prefix="trialkit-build-") as directory:
        project = Path(directory) / "cli"
        shutil.copytree(
            _ROOT,
            project,
            ignore=shutil.ignore_patterns(
                "__pycache__", "*.pyc", "dist", ".pytest_cache", ".ruff_cache"
            ),
        )
        version = project / _VERSION
        version.write_text(
            _PIN.sub(f'ACTION_COMMIT = "{commit}"', text), encoding="utf-8", newline="\n"
        )
        if from_checkout:
            for source, target in _SHARED.items():
                shutil.copyfile(_ROOT.parent.parent / source, project / target)
        previous = Path.cwd()
        try:
            os.chdir(project)
            if kind == "sdist":
                return uv_build.build_sdist(destination, config_settings)
            return uv_build.build_wheel(destination, config_settings, metadata)
        finally:
            os.chdir(previous)


def build_sdist(sdist_directory: str, config_settings: Mapping[str, Any] | None = None) -> str:
    return _build("sdist", sdist_directory, config_settings)


def build_wheel(
    wheel_directory: str,
    config_settings: Mapping[str, Any] | None = None,
    metadata_directory: str | None = None,
) -> str:
    return _build("wheel", wheel_directory, config_settings, metadata_directory)


def build_editable(
    wheel_directory: str,
    config_settings: Mapping[str, Any] | None = None,
    metadata_directory: str | None = None,
) -> str:
    return uv_build.build_editable(wheel_directory, config_settings, metadata_directory)


get_requires_for_build_sdist = uv_build.get_requires_for_build_sdist
get_requires_for_build_wheel = uv_build.get_requires_for_build_wheel
get_requires_for_build_editable = uv_build.get_requires_for_build_editable
prepare_metadata_for_build_wheel = uv_build.prepare_metadata_for_build_wheel
prepare_metadata_for_build_editable = uv_build.prepare_metadata_for_build_editable
