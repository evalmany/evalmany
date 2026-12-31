"""Read project settings that affect whether the generated evals can run."""

from __future__ import annotations

import configparser
import json
import re
from pathlib import Path

from evalmany.cli._init.detect import Project, read_text

SETUPTOOLS_EVALS = "setuptools flat-layout discovery would include evals/ and another package"
_SETUPTOOLS_FIND = "[tool.setuptools.packages.find]"
REQUIREMENTS_CI = "generated CI installs dependencies from pyproject.toml, not requirements.txt"
REQUIREMENTS_FIX = "uv add -r requirements.txt"

_PACKAGE_OPTIONS = {"packages", "py_modules", "package_dir"}
# Match setuptools' flat-layout exclusions, plus evals/ itself: it is the new discovery.
_FLAT_EXCLUDES = {
    "ci",
    "bin",
    "debian",
    "doc",
    "docs",
    "documentation",
    "manpages",
    "news",
    "newsfragments",
    "changelog",
    "test",
    "tests",
    "unit_test",
    "unit_tests",
    "example",
    "examples",
    "scripts",
    "tools",
    "util",
    "utils",
    "python",
    "build",
    "dist",
    "venv",
    "env",
    "requirements",
    "tasks",
    "fabfile",
    "site_scons",
    "benchmark",
    "benchmarks",
    "exercise",
    "exercises",
    "htmlcov",
    "evals",
}


def _table(value: object) -> dict[str, object]:
    return value if isinstance(value, dict) else {}


def _uv_settings(p: Project) -> dict[str, object]:
    return _table(_table(p.manifest.get("tool")).get("uv"))


def _group_name(value: str) -> str:
    return re.sub(r"[-_.]+", "-", value).lower()


def _syncs_group_dependencies(p: Project) -> bool:
    uv = _uv_settings(p)
    groups = {
        _group_name(name): items
        for name, items in _table(p.manifest.get("dependency-groups")).items()
    }
    defaults = uv.get("default-groups")
    if defaults == "all":
        pending = [*groups, "dev"]
    elif isinstance(defaults, list):
        pending = [_group_name(name) for name in defaults if isinstance(name, str)]
    else:
        pending = ["dev"]
    seen: set[str] = set()
    while pending:
        name = pending.pop()
        if name in seen:
            continue
        seen.add(name)
        if name == "dev" and uv.get("dev-dependencies"):
            return True
        entries = groups.get(name)
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if isinstance(entry, str):
                return True
            if isinstance(entry, dict) and isinstance(included := entry.get("include-group"), str):
                pending.append(_group_name(included))
    return False


def requirements_missing_from_manifest(p: Project) -> bool:
    metadata = p.manifest.get("project")
    if not isinstance(metadata, dict) or not (p.dir / "requirements.txt").is_file():
        return False
    dynamic = metadata.get("dynamic")
    return (
        not metadata.get("dependencies")
        and not (isinstance(dynamic, list) and "dependencies" in dynamic)
        and not _syncs_group_dependencies(p)
    )


def _allows_flat_discovery(path: Path) -> bool:
    cfg = configparser.ConfigParser(interpolation=None)
    try:
        text = read_text(path)
        if text is None:
            return True
        cfg.read_string(text, source=str(path))
    except (OSError, ValueError, configparser.Error):
        return False
    return not (
        cfg.has_section("options.packages.find")
        or (
            cfg.has_section("options")
            and any(name.replace("-", "_") in _PACKAGE_OPTIONS for name in cfg["options"])
        )
    )


def setuptools_evals_fix(p: Project, *, multiline: bool = False) -> str | None:
    """The package filter to add when flat discovery would include the new eval directory."""
    backend = _table(p.manifest.get("build-system")).get("build-backend")
    if not isinstance(p.manifest.get("project"), dict) or backend not in (
        "setuptools.build_meta",
        "setuptools.build_meta:__legacy__",
    ):
        return None
    if _uv_settings(p).get("package") is False or (p.dir / "setup.py").exists():
        return None
    settings = _table(_table(p.manifest.get("tool")).get("setuptools"))
    if (
        "packages" in settings
        or "py-modules" in settings
        or settings.get("package-dir")
        or (p.dir / "src").is_dir()
        or not _allows_flat_discovery(p.dir / "setup.cfg")
    ):
        return None
    patterns = sorted(
        f"{folder.name}*"
        for folder in p.dir.iterdir()
        if folder.name.isidentifier()
        and not folder.name.startswith("_")
        and folder.name not in _FLAT_EXCLUDES
        and folder.is_dir()
    )
    if not patterns:
        return None
    include = f"include = {json.dumps(patterns, ensure_ascii=False)}"
    if multiline:
        return f"Add to pyproject.toml:\n{_SETUPTOOLS_FIND}\n{include}"
    return f"add {include} under {_SETUPTOOLS_FIND} in pyproject.toml"
