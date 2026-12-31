"""`evalmany doctor`: the rows that both command lines share, and the checks that read the Python
environment."""

from __future__ import annotations

import json
import os
import re
import stat as _stat
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli import _version, main
from evalmany.cli._doctor.environment import (
    Distribution,
    check_adapter,
    check_environment,
    check_packages,
    check_runtime,
    installed_distributions,
    is_prerelease,
    satisfies,
)
from evalmany.cli._init.detect import project

_FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/cli/doctor.json").read_text("utf-8")
)
SHA = "0123456789abcdef0123456789abcdef01234567"


@pytest.fixture(autouse=True)
def action_commit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_version, "ACTION_COMMIT", SHA)


def _write(root: Path, files: dict[str, str]) -> None:
    for name, text in files.items():
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")


def _doctor(
    capsys: pytest.CaptureFixture[str], root: Path, *args: str
) -> tuple[int, dict[str, dict[str, str]], str]:
    code = main(["doctor", "--dir", str(root), "--format", "json", *args])
    out = capsys.readouterr().out
    report = json.loads(out)
    return code, {check["name"]: check for check in report["checks"]}, report["status"]


@pytest.mark.parametrize("row", _FIXTURE["rows"], ids=lambda row: row["name"])
def test_shared_rows(
    row: dict[str, Any],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    symlink: Callable[[Path, Path, str], None],
) -> None:
    def text(value: str) -> str:
        return value.replace("$run", json.dumps(_FIXTURE["runStarted"])).replace(
            "$cassette", json.dumps(_FIXTURE["cassette"])
        )

    _write(tmp_path, {name: text(value) for name, value in row["files"].items()})
    for name, target in row.get("links", {}).items():
        symlink(Path(target), tmp_path / name, "file")
    if row.get("git"):
        subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    monkeypatch.chdir(tmp_path)
    _, checks, _ = _doctor(capsys, tmp_path / row.get("dir", ""), *row["args"])
    for name, (status, fragment) in row["expect"].items():
        assert checks[name]["status"] == status
        assert fragment in checks[name]["message"]
    for name in row.get("absent", []):
        assert name not in checks


def test_doctor_fails_on_setuptools_discovering_evals(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _write(
        tmp_path,
        {
            "pyproject.toml": (
                '[build-system]\nrequires = ["setuptools"]\n'
                'build-backend = "setuptools.build_meta"\n'
                '[project]\nname = "demo"\nversion = "0.1.0"\n'
            ),
            "billing/__init__.py": "",
        },
    )
    _, checks, _ = _doctor(capsys, tmp_path)
    assert "packaging" not in checks

    _write(tmp_path, {"evals/test_example_eval.py": ""})
    code, checks, status = _doctor(capsys, tmp_path)
    assert code == 1
    assert status == "fail"
    assert checks["packaging"]["status"] == "fail"
    assert "flat-layout" in checks["packaging"]["message"]
    assert "evals/" in checks["packaging"]["message"]
    assert "[tool.setuptools.packages.find]" in checks["packaging"]["fix"]
    assert 'include = ["billing*"]' in checks["packaging"]["fix"]


def test_doctor_warns_about_requirements_not_installed_in_ci(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    metadata = '[project]\nname = "demo"\nversion = "0.1.0"\n'
    _write(tmp_path, {"requirements.txt": "slugify\n", "pyproject.toml": metadata})
    _, checks, _ = _doctor(capsys, tmp_path)
    assert "requirements" not in checks
    assert main(["init", "--dir", str(tmp_path), "--yes", "--pm", "uv"]) == 0
    capsys.readouterr()
    _, checks, _ = _doctor(capsys, tmp_path)
    assert "requirements" not in checks  # Init added dependencies to the default dev group.
    _write(tmp_path, {"pyproject.toml": metadata})
    _, checks, _ = _doctor(capsys, tmp_path)
    assert checks["requirements"]["status"] == "warn"
    assert "pyproject.toml" in checks["requirements"]["message"]
    assert "uv add -r requirements.txt" in checks["requirements"]["fix"]

    _write(tmp_path, {"pyproject.toml": '[project]\ndependencies = ["slugify"]\n'})
    _, checks, _ = _doctor(capsys, tmp_path)
    assert "requirements" not in checks


def _dist(name: str, version: str, *requires: str) -> Distribution:
    return Distribution(name, version, requires)


def test_installed_environment_passes() -> None:
    found = installed_distributions()
    assert check_runtime().status == "ok"
    assert check_packages(found).status == "ok"
    assert check_adapter(found).status == "ok"


def test_packages_fail_when_versions_differ_and_name_both() -> None:
    check = check_packages(
        [_dist("evalmany-core", "0.1.0"), _dist("evalmany-scorers", "0.2.0")], lambda _: None
    )
    assert check.status == "fail"
    assert "evalmany-core 0.1.0" in check.message
    assert "evalmany-scorers 0.2.0" in check.message
    assert check.fix


def test_packages_check_requirements_but_only_installed_extras() -> None:
    versions = {"evalmany-core": "0.1.0", "pytest": "8.0.0"}
    found = [
        _dist("evalmany-core", "0.1.0"),
        _dist(
            "pytest-evalmany",
            "0.1.0",
            "evalmany-core>=0.1.0,<0.2",
            "pytest>=9.0.3,<10",
            "httpx>=0.28.1,<0.29 ; extra == 'httpx'",
            "missing-package>=1 ; extra == 'extra'",
            "evalmany-gone>=0.1.0,<0.2",
        ),
    ]
    message = check_packages(found, versions.get).message
    assert "pytest>=9.0.3,<10, found 8.0.0" in message
    assert "evalmany-gone" in message
    assert "httpx" not in message
    assert "missing-package" not in message


def test_packages_warn_for_a_prerelease_and_do_not_judge_its_range() -> None:
    found = [_dist("pytest-evalmany", "0.1.0", "pytest>=9.0.3,<10")]
    check = check_packages(found, {"pytest": "9.0.3rc1"}.get)
    assert check.status == "warn"
    assert "pytest 9.0.3rc1 is a prerelease; range not checked" in check.message
    assert check.fix
    worse = check_packages([*found, _dist("evalmany-core", "0.2.0")], {"pytest": "9.0.3rc1"}.get)
    assert worse.status == "fail"


@pytest.mark.parametrize(
    ("version", "specifiers", "status"),
    [
        ("0.1.0a1", ">=0.1.0a1,<0.2", "ok"),
        ("0.1.0", ">=0.1.0a1,<0.2", "ok"),
        ("0.1.0a10", ">=0.1.0a9,<0.2", "ok"),
        ("0.1.0a1", ">=0.1.0a2,<0.2", "fail"),
        ("0.1.0a1", ">=0.1.0,<0.2", "fail"),
        ("0.2.0a1", ">=0.1.0a1,<0.2", "fail"),
    ],
)
def test_packages_judge_the_prereleases_of_this_repository(
    version: str, specifiers: str, status: str
) -> None:
    found = [
        _dist("evalmany-core", version),
        _dist("pytest-evalmany", version, f"evalmany-core{specifiers}"),
    ]
    assert check_packages(found, lambda _: version).status == status


def test_packages_fail_without_any_distribution_and_adapter_without_the_plugin() -> None:
    assert check_packages([]).status == "fail"
    missing = check_adapter([_dist("evalmany-core", "0.1.0")])
    assert missing.status == "fail"
    assert "pytest-evalmany" in missing.message


def test_runtime_warns_for_a_prerelease_python_and_never_raises() -> None:
    check = check_runtime((3, 14, 0), "candidate")
    assert (check.name, check.status) == ("runtime", "warn")
    assert "prerelease" in check.message
    assert check_runtime((3, 14, 0), "final").status == "ok"


def test_runtime_floor_comes_from_the_metadata() -> None:
    assert check_runtime((3, 10, 14)).status == "fail"
    assert check_runtime((3, 11, 0)).status == "ok"
    assert check_runtime(tuple(sys.version_info[:3])).status == "ok"


@pytest.mark.parametrize(
    ("version", "specifiers", "expected"),
    [
        ("0.1.0", ">=0.1.0,<0.2", True),
        ("0.2.0", ">=0.1.0,<0.2", False),
        ("0.1.9", ">=0.1.0,<0.2", True),
        ("9.0.3", ">=9.0.3,<10", True),
        ("9.0.2", ">=9.0.3,<10", False),
        ("1.4.5", "~=1.4", True),
        ("2.0.0", "~=1.4", False),
        ("1.4.5", "~=1.4.2", True),
        ("1.5.0", "~=1.4.2", False),
        ("2.0", "==2.0.0", True),
        ("2.0.1", "!=2.0.1", False),
        ("3.11.9", ">=3.11", True),
        ("3.10.0", ">=3.11", False),
    ],
)
def test_specifiers(version: str, specifiers: str, *, expected: bool) -> None:
    assert satisfies(version, specifiers) is expected


@pytest.mark.parametrize("version", ["9.0.3rc1", "1.0a1", "2.0.dev3", "1.0b2"])
def test_prereleases_are_not_judged_against_a_range(version: str) -> None:
    assert is_prerelease(version)
    with pytest.raises(ValueError, match="unsupported version"):
        satisfies(version, ">=0.1")
    assert not is_prerelease("1.0.post2")


def test_text_output_prints_a_fix_under_each_problem(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert main(["doctor", "--dir", str(tmp_path)]) == 0
    out = capsys.readouterr().out
    lines = out.splitlines()
    assert lines[0].startswith("ok    runtime ")
    gitignore = next(i for i, line in enumerate(lines) if line.startswith("warn  gitignore"))
    assert lines[gitignore + 1].lstrip().startswith("fix: ")


def test_exit_code_is_1_for_a_failed_check(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _write(tmp_path, {"eval-results": "a file\n"})
    code, checks, status = _doctor(capsys, tmp_path)
    assert (code, status, checks["results"]["status"]) == (1, "fail", "fail")


def test_workflow_matches_what_init_wrote(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tmp_path / ".git").mkdir()
    _write(tmp_path, {"pyproject.toml": "[project]\nname = 'demo'\nversion = '0'\n"})
    assert main(["init", "--dir", str(tmp_path), "--yes"]) == 0
    capsys.readouterr()
    _, checks, _ = _doctor(capsys, tmp_path)
    assert checks["workflow"]["status"] == "ok"
    workflow = tmp_path / ".github" / "workflows" / "evalmany.yml"
    workflow.write_text(workflow.read_text("utf-8") + "# local note\n", encoding="utf-8")
    _, checks, _ = _doctor(capsys, tmp_path)
    assert checks["workflow"]["status"] == "warn"
    assert re.search(r"evalmany init --dry-run.*evalmany init --force", checks["workflow"]["fix"])


def test_workflow_that_init_did_not_write_for_this_project_is_not_checked(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tmp_path / ".git").mkdir()
    _write(tmp_path, {"pyproject.toml": "[project]\nname = 'demo'\nversion = '0'\n"})
    assert main(["init", "--dir", str(tmp_path), "--yes"]) == 0
    capsys.readouterr()
    workflow = tmp_path / ".github" / "workflows" / "evalmany.yml"
    text = workflow.read_text("utf-8")
    workflow.write_text(text.replace('# Project: "."', '# Project: "other"'), encoding="utf-8")
    _, checks, _ = _doctor(capsys, tmp_path)
    assert "workflow" not in checks
    workflow.write_text("name: my own ci\non: push\n", encoding="utf-8")
    _, checks, _ = _doctor(capsys, tmp_path)
    assert "workflow" not in checks


def test_workflow_is_not_listed_without_one(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _, checks, _ = _doctor(capsys, tmp_path)
    assert "workflow" not in checks


def test_workflow_planning_error_is_a_warning(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tmp_path / ".git").mkdir()
    _write(tmp_path, {"pyproject.toml": "[project]\nname = 'demo'\nversion = '0'\n"})
    assert main(["init", "--dir", str(tmp_path), "--yes"]) == 0
    capsys.readouterr()
    _write(tmp_path, {"uv.lock": "", "poetry.lock": ""})
    _, checks, _ = _doctor(capsys, tmp_path)
    assert checks["workflow"]["status"] == "warn"
    assert "multiple lockfiles" in checks["workflow"]["message"]


@pytest.mark.parametrize(
    "args",
    [["--format", "yaml"], ["extra"], ["--dir", "missing"], ["--cassettes", "missing"]],
)
def test_invalid_arguments_exit_2(
    args: list[str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    assert main(["doctor", *args]) == 2


def test_cassette_symlink_to_a_file_is_read(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    symlink: Callable[[Path, Path, str], None],
) -> None:
    _write(tmp_path, {"target/bad.json": "{}", "cassettes/placeholder.txt": "x"})
    symlink(tmp_path / "target" / "bad.json", tmp_path / "cassettes" / "link.json", "file")
    monkeypatch.chdir(tmp_path)
    _, checks, _ = _doctor(capsys, tmp_path, "--cassettes", "cassettes")
    assert checks["cassettes"]["status"] == "fail"
    assert "link.json" in checks["cassettes"]["message"]


def test_cassette_folder_that_cannot_be_read_fails_and_is_named(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    cassette = json.dumps(_FIXTURE["cassette"])
    _write(tmp_path, {"cassettes/a.json": cassette, "cassettes/locked/b.json": cassette})
    real = os.scandir

    def scandir(path: Any = ".") -> Any:
        if "locked" in str(path):
            raise PermissionError(13, "Permission denied", str(path))
        return real(path)

    monkeypatch.setattr(os, "scandir", scandir)
    monkeypatch.chdir(tmp_path)
    _, checks, _ = _doctor(capsys, tmp_path, "--cassettes", "cassettes")
    assert checks["cassettes"]["status"] == "fail"
    assert "locked" in checks["cassettes"]["message"]


def test_cassette_that_is_not_a_regular_file_is_skipped_and_never_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    cassette = json.dumps(_FIXTURE["cassette"])
    _write(tmp_path, {"cassettes/a.json": cassette, "cassettes/pipe.json": cassette})
    real = os.stat

    def stat(path: Any, *args: Any, **kwargs: Any) -> Any:
        result = real(path, *args, **kwargs)
        if str(path).endswith("pipe.json"):
            # A pipe: a read would block.
            return os.stat_result((_stat.S_IFIFO | 0o600, *tuple(result)[1:]))
        return result

    monkeypatch.setattr(os, "stat", stat)
    monkeypatch.chdir(tmp_path)
    _, checks, _ = _doctor(capsys, tmp_path, "--cassettes", "cassettes")
    assert checks["cassettes"]["status"] == "warn"
    assert "skipped" in checks["cassettes"]["message"]
    assert "pipe.json" in checks["cassettes"]["message"]


def test_gitignore_warns_when_git_is_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _write(tmp_path, {".gitignore": "eval-results/\n"})
    monkeypatch.setenv("PATH", "")
    _, checks, _ = _doctor(capsys, tmp_path)
    assert checks["gitignore"]["status"] == "warn"
    assert "Git" in checks["gitignore"]["message"]


def test_help_exits_0(capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["doctor", "--help"]) == 0
    assert "--cassettes" in capsys.readouterr().out


def _environment(root: Path) -> Path:
    _write(root, {".venv/pyvenv.cfg": "home = x\n", ".venv/Lib/site-packages/.keep": ""})
    return root / ".venv" / "Lib" / "site-packages"


def test_doctor_outside_the_project_environment_gives_the_command_and_does_not_fail(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _write(tmp_path, {"uv.lock": ""})
    site = _environment(tmp_path)

    code, checks, _ = _doctor(capsys, tmp_path)

    assert code == 0
    assert checks["packages"]["status"] == "warn"
    assert "outside the project's environment" in checks["packages"]["message"]
    assert checks["packages"]["fix"].startswith("run uv run ")
    assert "adapter" not in checks
    monkeypatch.syspath_prepend(str(site))
    assert _doctor(capsys, tmp_path)[1]["adapter"]["status"] == "ok"


@pytest.mark.parametrize(
    ("under_uv", "plugin", "outside"),
    [(True, False, True), (True, True, False), (False, False, False)],
)
def test_doctor_before_the_first_sync_is_outside_only_under_uv_without_the_plugin(
    tmp_path: Path, *, under_uv: bool, plugin: bool, outside: bool
) -> None:
    found = [_dist("pytest-evalmany", "0.1.0")] if plugin else []

    check = check_environment(project(str(tmp_path)), ".", found, under_uv=under_uv, configured="")

    assert (check is not None) is outside
