"""The layout of the distribution: pytest must find the plugin module without a warning.

pytest marks the modules of an installed plugin for assertion rewriting from the file list of its
distribution (`_iter_rewritable_modules` in `_pytest.config`). A namespace package such as
`trialkit.pytest` has no `__init__.py` at the top of the distribution, so pytest strips the first
path component, reads the name `pytest`, and warns on every run of a non-editable install:
`PytestAssertRewriteWarning: Module already imported so cannot be rewritten; pytest`. A package at
the top level (`pytest_trialkit`, the plugin) gives it the right name. An editable install lists no
Python file, so only a wheel shows the problem. These tests check the files that the wheel holds.
"""

from __future__ import annotations

import tomllib
from collections.abc import Callable, Iterable
from pathlib import Path

import pytest

PROJECT = Path(__file__).resolve().parents[1]
CONFIG = tomllib.loads((PROJECT / "pyproject.toml").read_text("utf-8"))

# The files of the `.dist-info` folder that the wheel holds, besides the modules.
DIST_INFO = [
    "trialkit_pytest-0.0.0.dist-info/METADATA",
    "trialkit_pytest-0.0.0.dist-info/RECORD",
    "trialkit_pytest-0.0.0.dist-info/WHEEL",
    "trialkit_pytest-0.0.0.dist-info/entry_points.txt",
]


def rewritable_modules() -> Callable[[Iterable[str]], Iterable[str]]:
    """The function of pytest that names the modules to mark for rewriting, for a file list."""
    config = pytest.importorskip("_pytest.config")
    function = getattr(config, "_iter_rewritable_modules", None)
    if function is None:
        pytest.skip("this pytest has no `_iter_rewritable_modules`")
    return function  # type: ignore[no-any-return]


def module_names() -> list[str]:
    names = CONFIG["tool"]["uv"]["build-backend"]["module-name"]
    return [names] if isinstance(names, str) else list(names)


def wheel_files() -> list[str]:
    """The files of the wheel: every file under each module that `pyproject.toml` names."""
    src = PROJECT / "src"
    files = [
        path.relative_to(src).as_posix()
        for module in module_names()
        for path in sorted((src / Path(*module.split("."))).rglob("*"))
        if path.is_file() and "__pycache__" not in path.parts
    ]
    return [*files, *DIST_INFO]


def test_the_entry_point_names_a_module_at_the_top_level_of_the_distribution() -> None:
    (entry_point,) = CONFIG["project"]["entry-points"]["pytest11"].values()

    assert "." not in entry_point
    assert entry_point in module_names()


def test_the_wheel_holds_the_api_and_the_plugin_and_both_have_their_files() -> None:
    files = wheel_files()

    assert "trialkit/pytest/__init__.py" in files
    assert "pytest_trialkit/__init__.py" in files
    # Core and the other trialkit packages share the namespace: no file may be at its top.
    assert "trialkit/__init__.py" not in files


def test_pytest_marks_the_plugin_package_for_rewriting_and_no_name_that_it_has_imported() -> None:
    names = set(rewritable_modules()(wheel_files()))

    # `pytest` is imported when the check runs, so marking it warns on every run.
    assert names == {"pytest_trialkit"}


def test_the_layout_of_a_namespace_package_alone_would_give_the_name_pytest() -> None:
    # This is why the plugin is not a module of `trialkit.pytest`. The test skips when pytest no
    # longer reads the name `pytest` for this layout: the plugin may then move back.
    namespace_only = ["trialkit/pytest/__init__.py", "trialkit/pytest/plugin.py", *DIST_INFO]

    names = set(rewritable_modules()(namespace_only))

    if names != {"pytest"}:
        pytest.skip(f"pytest marks {sorted(names)} for a namespace package")
    assert names == {"pytest"}
