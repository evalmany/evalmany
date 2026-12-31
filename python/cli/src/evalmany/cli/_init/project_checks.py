"""Read project settings that affect whether the generated evals can run."""

from __future__ import annotations

import configparser
import json
import re
from fnmatch import fnmatchcase
from pathlib import Path
from typing import NamedTuple

from evalmany.cli._init.detect import Project, read_text

REQUIREMENTS_CI = "generated CI installs dependencies from pyproject.toml, not requirements.txt"

_PACKAGE_OPTIONS = {"packages", "py_modules", "package_dir"}
# Match setuptools' flat-layout exclusions, plus evals/ itself: it is the new discovery.
_FLAT_PACKAGE_EXCLUDES = {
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
_FLAT_MODULE_EXCLUDES = {
    "setup",
    "conftest",
    "test",
    "tests",
    "example",
    "examples",
    "build",
    "toxfile",
    "noxfile",
    "pavement",
    "dodo",
    "tasks",
    "fabfile",
    "conanfile",
    "manage",
    "benchmark",
    "benchmarks",
    "exercise",
    "exercises",
}


class SetuptoolsFix(NamedTuple):
    message: str
    header: str
    setting: str
    pip_only: bool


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


def requirements_import_command(p: Project, *, created_manifest: bool = False) -> str | None:
    if not (p.dir / "requirements.txt").is_file():
        return None
    if created_manifest:
        return "uv add --dev -r requirements.txt"
    metadata = p.manifest.get("project")
    if not isinstance(metadata, dict):
        return None
    dynamic = metadata.get("dynamic")
    if (
        metadata.get("dependencies")
        or (isinstance(dynamic, list) and "dependencies" in dynamic)
        or _syncs_group_dependencies(p)
    ):
        return None
    return "uv add -r requirements.txt"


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


def setuptools_evals_fix(p: Project) -> SetuptoolsFix | None:
    """The packaging change that keeps flat discovery from shipping the new eval directory."""
    if not isinstance(p.manifest.get("project"), dict) or (p.dir / "setup.py").exists():
        return None
    pip_only = "build-system" not in p.manifest
    build = p.manifest.get("build-system")
    if not pip_only and (
        not isinstance(build, dict)
        or build.get("build-backend", "setuptools.build_meta:__legacy__")
        not in ("setuptools.build_meta", "setuptools.build_meta:__legacy__")
        or _uv_settings(p).get("package") is False
    ):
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
    packages = sorted(
        f"{folder.name}*"
        for folder in p.dir.iterdir()
        if folder.name.isidentifier()
        and not folder.name.startswith("_")
        and folder.name not in _FLAT_PACKAGE_EXCLUDES
        and folder.is_dir()
    )
    if packages:
        header, key, names = "[tool.setuptools.packages.find]", "include", packages
        effect = "fail"
        reason = "include evals/ and another package"
    else:
        modules = sorted(
            name
            for path in p.dir.glob("*.py")
            if (name := path.stem).isidentifier()
            and not name.startswith("_")
            and name not in _FLAT_MODULE_EXCLUDES
            and not fnmatchcase(name, "[Ss][Cc]onstruct")
            and path.is_file()
        )
        if not modules:
            return None
        header, key, names = "[tool.setuptools]", "py-modules", modules
        effect = "omit the app's modules"
        reason = "include evals/ instead of the app's modules"
    cause = f"setuptools flat-layout discovery would {reason}"
    message = f"pip install . would {effect}: {cause}" if pip_only else cause
    setting = f"{key} = {json.dumps(names, ensure_ascii=False)}"
    return SetuptoolsFix(message, header, setting, pip_only)
