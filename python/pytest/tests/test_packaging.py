"""The wheel of the distribution: what it holds, how pytest finds the plugin, and its metadata.

The tests build the real wheel with `uv build` and open it. A list of files that a test builds from
`src/` cannot see a wrong `module-name`, a missing `py.typed` or a changed entry point.

pytest marks the modules of an installed plugin for assertion rewriting from the file list of its
distribution (`_iter_rewritable_modules` in `_pytest.config`). A namespace package such as
`trialkit.pytest` has no `__init__.py` at the top of the distribution, so pytest strips the first
path component, reads the name `pytest`, and warns on every run of a non-editable install:
`PytestAssertRewriteWarning: Module already imported so cannot be rewritten; pytest`. A package at
the top level (`pytest_trialkit`, the plugin) gives it the right name. An editable install lists no
Python file, so only a wheel shows the problem.
"""

from __future__ import annotations

import configparser
import csv
import email
import importlib.util
import re
import shutil
import subprocess
import sys
import zipfile
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from email.message import Message
from pathlib import Path

import pytest
from packaging.requirements import Requirement

from python.core.tests.support import assert_wheel_license
from python.pytest.tests.environment import lacking

ROOT = Path(__file__).resolve().parents[3]

# Of the requirements of the wheel, only these may be there: trialkit, and what it integrates.
ALLOWED_REQUIREMENTS = {"trialkit-core", "pytest"}
# A link target that PyPI can follow: an address on the web, or a place in the same page.
ABSOLUTE_TARGET = re.compile(r"(https?://|mailto:|#)")


@dataclass(frozen=True)
class Wheel:
    """What the built wheel holds."""

    # The files that its `RECORD` lists: what `importlib.metadata` shows as the files of an
    # installed distribution.
    files: list[str]
    metadata: Message
    entry_points: configparser.ConfigParser
    # The wheel file, for a test that reads a file in it.
    path: Path


def build_wheel(out: Path) -> Path:
    uv = shutil.which("uv")
    if uv is None:
        lacking("uv is not installed, and it builds the wheel")
    if importlib.util.find_spec("uv_build") is None:
        lacking("uv-build is not installed, and it is the build backend (`uv sync` installs it)")
    # The backend is the dev package `uv-build` of this environment, so the build asks no index:
    # no network, no new release of the backend and no outage of the index can change the test.
    command = [uv, "build", "--package", "pytest-trialkit", "--wheel", "--out-dir", str(out)]
    command += ["--no-build-isolation", "--offline", "--python", sys.executable]
    try:
        subprocess.run(command, cwd=ROOT, check=True, capture_output=True, text=True, timeout=180)
    except subprocess.CalledProcessError as error:
        pytest.fail(f"{' '.join(command)} failed:\n{error.stdout}\n{error.stderr}")
    (wheel,) = out.glob("pytest_trialkit-*.whl")
    return wheel


@pytest.fixture(scope="module")
def wheel(tmp_path_factory: pytest.TempPathFactory) -> Wheel:
    path = build_wheel(tmp_path_factory.mktemp("dist"))
    with zipfile.ZipFile(path) as archive:

        def read(suffix: str) -> str:
            (name,) = [name for name in archive.namelist() if name.endswith(f".dist-info/{suffix}")]
            return archive.read(name).decode("utf-8")

        entry_points = configparser.ConfigParser()
        entry_points.read_string(read("entry_points.txt"))
        return Wheel(
            files=[row[0] for row in csv.reader(read("RECORD").splitlines())],
            metadata=email.message_from_string(read("METADATA")),
            entry_points=entry_points,
            path=path,
        )


def rewritable_modules() -> Callable[[Iterable[str]], Iterable[str]]:
    """The function of pytest that names the modules to mark for rewriting, for a file list."""
    config = pytest.importorskip("_pytest.config")
    function = getattr(config, "_iter_rewritable_modules", None)
    if function is None:
        pytest.skip("this pytest has no `_iter_rewritable_modules`")
    return function  # type: ignore[no-any-return]


def relative_links(markdown: str) -> list[str]:
    """The targets of the links of a Markdown text that PyPI cannot resolve: the relative ones."""
    # Code is not a link: `handlers[kind](event)` has the characters of one.
    text = re.sub(r"```.*?```", "", markdown, flags=re.DOTALL)
    text = re.sub(r"`[^`\n]*`", "", text)
    targets = re.findall(r"\]\(\s*<?([^)\s>]+)", text)
    targets += re.findall(r"^\[[^\]]+\]:\s*(\S+)", text, flags=re.MULTILINE)
    return [target for target in targets if not ABSOLUTE_TARGET.match(target)]


def test_the_wheel_holds_the_api_and_the_plugin_and_nothing_else(wheel: Wheel) -> None:
    modules = {file for file in wheel.files if ".dist-info/" not in file}

    assert modules == {
        "trialkit/pytest/__init__.py",
        "trialkit/pytest/py.typed",
        "pytest_trialkit/__init__.py",
        "pytest_trialkit/_form.py",
        "pytest_trialkit/_runs.py",
        "pytest_trialkit/py.typed",
    }
    # Core and the other trialkit packages share the namespace: no file may be at its top.
    assert "trialkit/__init__.py" not in wheel.files


def test_the_entry_point_names_a_module_at_the_top_level_of_the_wheel(wheel: Wheel) -> None:
    assert dict(wheel.entry_points["pytest11"]) == {"trialkit": "pytest_trialkit"}

    assert "pytest_trialkit/__init__.py" in wheel.files


def test_pytest_marks_the_plugin_package_for_rewriting_and_no_name_that_it_has_imported(
    wheel: Wheel,
) -> None:
    names = set(rewritable_modules()(wheel.files))

    # `pytest` is imported when the check runs, so marking it warns on every run.
    assert names == {"pytest_trialkit"}


def test_the_layout_of_a_namespace_package_alone_would_give_the_name_pytest() -> None:
    # This is why the plugin is not a module of `trialkit.pytest`. The test skips when pytest no
    # longer reads the name `pytest` for this layout: the plugin may then move back.
    namespace_only = [
        "trialkit/pytest/__init__.py",
        "trialkit/pytest/plugin.py",
        "pytest_trialkit-0.1.0.dist-info/METADATA",
    ]

    names = set(rewritable_modules()(namespace_only))

    if names != {"pytest"}:
        pytest.skip(f"pytest marks {sorted(names)} for a namespace package")
    assert names == {"pytest"}


def test_the_wheel_requires_trialkit_core_and_pytest_and_each_with_a_range(wheel: Wheel) -> None:
    requirements = [Requirement(line) for line in wheel.metadata.get_all("Requires-Dist", [])]

    assert {requirement.name for requirement in requirements} == ALLOWED_REQUIREMENTS
    for requirement in requirements:
        operators = {specifier.operator for specifier in requirement.specifier}
        assert operators & {">=", ">", "~="}, f"{requirement}: no lower bound"
        assert operators & {"<", "<=", "~="}, f"{requirement}: no upper bound"
        assert not operators & {"==", "==="}, f"{requirement}: an exact pin"
    assert wheel.metadata["Requires-Python"] == ">=3.11"


def test_the_description_has_no_relative_link_because_pypi_cannot_follow_one(
    wheel: Wheel,
) -> None:
    description = wheel.metadata.get_payload()
    assert isinstance(description, str)
    assert wheel.metadata["Description-Content-Type"] == "text/markdown"

    assert relative_links(description) == []


def test_the_wheel_holds_the_mit_license_of_the_repository(wheel: Wheel) -> None:
    with zipfile.ZipFile(wheel.path) as archive:
        assert_wheel_license(archive, wheel.metadata)
