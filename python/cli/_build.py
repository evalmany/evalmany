"""Embed the release commit in both the source distribution and the wheel.

Editable installs use the known source-tree pin. A wheel built from an sdist keeps the pin that
its sdist build embedded, without requiring Git at the consumer's machine.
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
_PIN = re.compile(r'^ACTION_COMMIT = "[a-f0-9]{40}"$', re.MULTILINE)


def _release_commit() -> str | None:
    repository = _ROOT.parent.parent
    if not (repository / ".git").exists() or not (repository / "action/action.yml").is_file():
        return None
    commit = subprocess.run(
        ["git", "rev-parse", "--verify", "HEAD^{commit}"],
        cwd=repository,
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    ).stdout.strip()
    if not re.fullmatch(r"[a-f0-9]{40}", commit):
        raise RuntimeError("cannot embed the CLI commit: git did not return a 40-hex SHA")
    subprocess.run(
        ["git", "cat-file", "-e", f"{commit}:action/action.yml"],
        cwd=repository,
        check=True,
        capture_output=True,
        timeout=30,
    )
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
        text = version.read_text(encoding="utf-8")
        if len(_PIN.findall(text)) != 1:
            raise RuntimeError("CLI action pin is missing or repeated")
        if commit is not None:
            version.write_text(
                _PIN.sub(f'ACTION_COMMIT = "{commit}"', text), encoding="utf-8", newline="\n"
            )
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
