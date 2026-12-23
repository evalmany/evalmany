"""What `init` learns about the project: its folders, its `pyproject.toml`, its package manager and
the path of its workflow."""

from __future__ import annotations

import hashlib
import os
import re
import string
import tomllib
from dataclasses import dataclass
from pathlib import Path
from typing import Any, NamedTuple

from trialkit.cli._args import UsageError
from trialkit.cli._init.branding import BRAND
from trialkit.cli._init.options import PackageManager


@dataclass(frozen=True, slots=True)
class Project:
    """The project folder, the Git root that holds it, and its parsed `pyproject.toml`."""

    dir: Path
    root: Path
    manifest_text: str | None
    manifest: dict[str, Any]


class Detected(NamedTuple):
    """A choice that init made, and where it found it (`--pm`, `uv.lock`, `default`)."""

    value: PackageManager
    source: str


# The lockfile of each package manager that init knows by name. Init supports `uv` and `pip`: a
# lockfile of another one stops the detection, and the user chooses.
_LOCKS = (
    ("uv.lock", "uv"),
    ("poetry.lock", "poetry"),
    ("pdm.lock", "pdm"),
    ("Pipfile.lock", "pipenv"),
)
_SAFE = frozenset(string.ascii_letters + string.digits + "_-")

_PYTEST_FLOOR = (9, 0, 3)
_PYTEST_CEILING = (10, 0, 0)
_SPECIFIER = re.compile(
    r"(>=|<=|==|!=|~=|>|<)\s*(\d{1,8})(?:\.(\d{1,8}))?(?:\.(\d{1,8}))?(\.\*)?",
    re.ASCII,
)


def _excludes_pytest(specifiers: str) -> bool:
    """Prove disjointness from pytest's support window for plain release bounds."""
    specifiers = specifiers.strip()
    if specifiers.startswith("(") and specifiers.endswith(")"):
        specifiers = specifiers[1:-1]
    excluded = False
    for text in specifiers.split(","):
        match = _SPECIFIER.fullmatch(text.strip())
        if match is None:
            return False
        op, major, minor, patch, wildcard = match.groups()
        release = (int(major), int(minor or 0), int(patch or 0))
        if wildcard and op not in ("==", "!="):
            return False
        if op == "~=" and minor is None:
            return False
        if op == "!=" and wildcard:
            excluded |= release[0] == _PYTEST_FLOOR[0] and minor is None
        elif wildcard or op == "~=":
            parts = 1 if minor is None else 2 if patch is None else 3
            if op == "~=":
                parts -= 1
            ceiling = (*release[: parts - 1], release[parts - 1] + 1, *((0,) * (3 - parts)))
            excluded |= ceiling <= _PYTEST_FLOOR or release >= _PYTEST_CEILING
        elif op == "<":
            excluded |= release <= _PYTEST_FLOOR
        elif op == "<=":
            excluded |= release < _PYTEST_FLOOR
        elif op in (">", ">="):
            excluded |= release >= _PYTEST_CEILING
        elif op == "==":
            excluded |= not _PYTEST_FLOOR <= release < _PYTEST_CEILING
    return excluded


def check_pytest(p: Project) -> None:
    for table, key in (("project", "dependencies"), ("dependency-groups", "dev")):
        entries = p.manifest.get(table)
        requirements = entries.get(key) if isinstance(entries, dict) else None
        if not isinstance(requirements, list):
            continue
        for requirement in requirements:
            if not isinstance(requirement, str):
                continue
            match = re.fullmatch(r"pytest(?:\[[\w., -]+\])?\s*(.*)", requirement.strip(), re.I)
            if match is not None and _excludes_pytest(match[1]):
                raise ValueError(f"{requirement} is unsupported; declare pytest>=9.0.3,<10")


def read_text(path: Path) -> str | None:
    """The text of a file with its line endings as they are, or `None` when there is no file."""
    try:
        return path.read_bytes().decode("utf-8")
    except FileNotFoundError:
        return None
    except UnicodeDecodeError as error:
        raise ValueError(f"{path}: not UTF-8 text ({error.reason})") from error


def project(path: str) -> Project:
    """Reads the folder: its Git root is the nearest folder at or above it that has `.git`."""
    directory = Path(os.path.abspath(path))
    root = next(
        (folder for folder in (directory, *directory.parents) if (folder / ".git").exists()),
        directory,
    )
    file = directory / "pyproject.toml"
    text = read_text(file)
    try:
        manifest = {} if text is None else tomllib.loads(text)
    except tomllib.TOMLDecodeError as error:
        raise ValueError(f"{file}: not valid TOML ({error})") from error
    return Project(directory, root, text, manifest)


def project_folders(p: Project) -> tuple[Path, ...]:
    """The project folder, then each parent up to the Git root."""
    chain = (p.dir, *p.dir.parents)
    return chain[: chain.index(p.root) + 1]


def package_manager(p: Project, given: PackageManager | None, launcher: str | None) -> Detected:
    """The package manager: `--pm`, then a lockfile from the project folder up to the Git root,
    then `[tool.uv]`, then the launcher (`uvx trialkit init`), then `pip`."""
    if given:
        return Detected(given, "--pm")
    for folder in project_folders(p):
        found = [(file, name) for file, name in _LOCKS if (folder / file).exists()]
        if len({name for _, name in found}) > 1:
            raise UsageError(f"multiple lockfiles in {folder}; choose --pm")
        if found:
            file, name = found[0]
            if name != "uv":
                raise UsageError(f'unsupported package manager "{name}" ({file}); choose --pm')
            return Detected("uv", file)
    tool = p.manifest.get("tool")
    if isinstance(tool, dict) and "uv" in tool:
        return Detected("uv", "[tool.uv]")
    if launcher == "uv":
        return Detected("uv", "launcher")
    return Detected("pip", "default")


def workflow_path(p: Project) -> Path:
    """A readable basename plus the hash of the complete repo-relative project path."""
    if p.dir == p.root:
        name = f"{BRAND}.yml"
    else:
        slug = "".join(
            c if c in _SAFE else "-" * (2 if ord(c) > 0xFFFF else 1) for c in p.dir.name
        )[:48]
        digest = hashlib.sha256(p.dir.relative_to(p.root).as_posix().encode("utf-8")).hexdigest()
        name = f"{BRAND}-{slug}-{digest}.yml"
    return p.root / ".github" / "workflows" / name
