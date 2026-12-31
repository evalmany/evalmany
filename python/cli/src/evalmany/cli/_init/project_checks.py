"""Read project settings that affect whether the generated evals can run."""

from __future__ import annotations

import ast
import configparser
import json
from pathlib import Path

from evalmany.cli._init.detect import Project, read_text

SETUPTOOLS_EVALS = "setuptools flat-layout discovery would include evals/ and another package"
SETUPTOOLS_FIND = "[tool.setuptools.packages.find]"

_PACKAGE_OPTIONS = {"packages", "py_modules", "package_dir"}
# Setuptools' flat-layout finder ignores these top-level names, and private and hidden folders.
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


def _explicit_setup_cfg(path: Path) -> bool:
    text = read_text(path)
    if text is None:
        return False
    cfg = configparser.ConfigParser(interpolation=None)
    try:
        cfg.read_string(text, source=str(path))
    except configparser.Error as error:
        raise ValueError(f"{path}: not valid INI ({error})") from error
    return cfg.has_section("options.packages.find") or (
        cfg.has_section("options")
        and any(name.replace("-", "_") in _PACKAGE_OPTIONS for name in cfg["options"])
    )


def _explicit_setup_py(path: Path) -> bool:
    text = read_text(path)
    if text is None:
        return False
    try:
        tree = ast.parse(text, filename=str(path))
    except SyntaxError as error:
        raise ValueError(f"{path}: not valid Python ({error.msg})") from error
    for call in ast.walk(tree):
        if not isinstance(call, ast.Call):
            continue
        name = call.func
        if not (
            (isinstance(name, ast.Name) and name.id == "setup")
            or (isinstance(name, ast.Attribute) and name.attr == "setup")
        ):
            continue
        for keyword in call.keywords:
            if keyword.arg in _PACKAGE_OPTIONS:
                return True
            if (
                keyword.arg is None
                and isinstance(keyword.value, ast.Dict)
                and any(
                    isinstance(key, ast.Constant) and key.value in _PACKAGE_OPTIONS
                    for key in keyword.value.keys
                )
            ):
                return True
    return False


def setuptools_evals_include(p: Project) -> str | None:
    """The package filter to add when flat discovery would include the new eval directory."""
    setup_py = p.dir / "setup.py"
    if p.manifest_text is None and not setup_py.is_file():
        return None
    build = p.manifest.get("build-system")
    backend = build.get("build-backend") if isinstance(build, dict) else None
    if backend not in (None, "setuptools.build_meta", "setuptools.build_meta:__legacy__"):
        return None
    tool = p.manifest.get("tool")
    settings = tool.get("setuptools") if isinstance(tool, dict) else None
    if isinstance(settings, dict) and (
        "packages" in settings or "py-modules" in settings or settings.get("package-dir")
    ):
        return None
    if (p.dir / "src").is_dir():
        return None
    packages = sorted(
        folder.name
        for folder in p.dir.iterdir()
        if folder.name.isidentifier()
        and not folder.name.startswith("_")
        and folder.name not in _FLAT_EXCLUDES
        and folder.is_dir()
    )
    if not packages or _explicit_setup_cfg(p.dir / "setup.cfg") or _explicit_setup_py(setup_py):
        return None
    return f"include = {json.dumps([name + '*' for name in packages], ensure_ascii=False)}"
