"""The goldens of `evalmany init` (`python/cli/tests/init/`): the files, the output and the
exit code of each case, and the generator that keeps them current.

    python python/cli/tests/test_init_goldens.py          # write the goldens
    python python/cli/tests/test_init_goldens.py --check  # list the stale ones, exit 1 if any

Each case folder has `input/` (the project before), `argv.json` (the arguments after `init`),
`stdout.txt`, `stderr.txt`, `exit-code.txt` and `expected/` (the project after). A Python file is
stored with the extra suffix `.txt`: pytest, mypy and ruff must not read the example evals as part
of this repository. `init/.gitattributes` keeps Git from changing a line ending in a golden.
`workflows.json` gives each case its workflow destination and representative, or null.
`workflows/<representative>.yml` holds the bytes once, under the first case with those bytes.
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pytest
from ruamel.yaml import YAML

from evalmany.cli import _version
from evalmany.cli._init.command import Io, init
from evalmany.cli._init.options import parse_init

HERE = Path(__file__).resolve().parent
GOLDEN = HERE / "init"
ROOT = HERE.parents[2]
SHA = "0123456789abcdef0123456789abcdef01234567"
ATTRIBUTES = "* -text\n"
ACTIONS = {"create", "update", "unchanged", "kept", "conflict", "remove"}
# The cases that write no workflow: no CI, a live model, and a conflict, which writes nothing.
NO_WORKFLOW = {"uv-openai-live", "uv-fake-ci-none", "uv-fake-conflict"}

PYPROJECT = '[project]\nname = "init-example"\nversion = "0.1.0"\nrequires-python = ">=3.11"\n'
WITH_GROUP = (
    f'{PYPROJECT}\n[dependency-groups]\ndev = [\n  "pytest>=9.0.3",  # the tests\n  "ruff",\n]\n'
    '\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n'
)
# A valid uv workspace: the root and its member have names of their own, and the lock is a real one,
# made with `uvx --from uv==0.13.6 uv lock --offline` (the uv of `check.yml`) in a folder that holds
# the two files. `test_init_e2e.py` runs `uv lock --check` on this input and the install of the
# generated workflow with it: a change to a file here needs a new lock, pasted below.
WORKSPACE_ROOT = (
    '[project]\nname = "init-workspace"\nversion = "0.1.0"\nrequires-python = ">=3.11"\n'
    '\n[tool.uv.workspace]\nmembers = ["apps/*"]\n'
)
WORKSPACE_MEMBER = '[project]\nname = "init-demo"\nversion = "0.1.0"\nrequires-python = ">=3.11"\n'
WORKSPACE_LOCK = """\
version = 1
revision = 5
requires-python = ">=3.11"

[manifest]
members = [
    "init-demo",
    "init-workspace",
]

[[package]]
name = "init-demo"
version = "0.1.0"
source = { virtual = "apps/demo" }

[[package]]
name = "init-workspace"
version = "0.1.0"
source = { virtual = "." }
"""


@dataclass(frozen=True)
class Case:
    name: str
    argv: tuple[str, ...]
    files: Mapping[str, str] = field(default_factory=dict)


PYPROJECT_ONLY = {"pyproject.toml": PYPROJECT}
CASES = (
    Case("uv-fake", ("--yes", "--pm", "uv"), PYPROJECT_ONLY),
    Case("uv-openai", ("--yes", "--pm", "uv", "--model", "openai"), PYPROJECT_ONLY),
    Case("uv-anthropic", ("--yes", "--pm", "uv", "--model", "anthropic"), PYPROJECT_ONLY),
    Case("pip-fake", ("--yes", "--pm", "pip"), PYPROJECT_ONLY),
    Case("pip-openai", ("--yes", "--pm", "pip", "--model", "openai"), PYPROJECT_ONLY),
    Case("pip-anthropic", ("--yes", "--pm", "pip", "--model", "anthropic"), PYPROJECT_ONLY),
    Case(
        "uv-openai-live",
        ("--yes", "--pm", "uv", "--model", "openai", "--no-replay"),
        PYPROJECT_ONLY,
    ),
    Case(
        "uv-fake-locked",
        ("--yes",),
        {"pyproject.toml": WITH_GROUP, "uv.lock": "version = 1\n", ".gitignore": "node_modules/\n"},
    ),
    Case("pip-fake-new-manifest", ("--yes", "--pm", "pip")),
    Case(
        "uv-fake-nested",
        ("--yes", "--pm", "uv", "--dir", "apps/demo"),
        {"apps/demo/pyproject.toml": PYPROJECT},
    ),
    Case(
        "uv-fake-member",
        ("--yes", "--dir", "apps/demo"),
        {
            "pyproject.toml": WORKSPACE_ROOT,
            "uv.lock": WORKSPACE_LOCK,
            "apps/demo/pyproject.toml": WORKSPACE_MEMBER,
        },
    ),
    Case("uv-fake-ci-none", ("--yes", "--pm", "uv", "--ci", "none"), PYPROJECT_ONLY),
    Case(
        "uv-fake-crlf",
        ("--yes", "--pm", "uv"),
        {"pyproject.toml": PYPROJECT.replace("\n", "\r\n"), ".gitignore": "node_modules/\r\n"},
    ),
    Case(
        "uv-fake-conflict",
        ("--yes", "--pm", "uv"),
        {"pyproject.toml": f'dependency-groups = {{ dev = ["ruff"] }}\n{PYPROJECT}'},
    ),
)


def stored(path: str) -> str:
    """The name of a golden file on disk: a Python file has the suffix `.txt`."""
    return f"{path}.txt" if path.endswith(".py") else path


def real(path: str) -> str:
    return path.removesuffix(".txt") if path.endswith(".py.txt") else path


def tree(directory: Path, *, golden: bool = False) -> dict[str, str]:
    """The files below a folder by their path with `/`, as text. `golden` maps stored names back."""
    result: dict[str, str] = {}
    for path in sorted(directory.rglob("*")):
        relative = path.relative_to(directory).as_posix()
        if path.is_file() and ".git" not in relative.split("/"):
            result[real(relative) if golden else relative] = path.read_bytes().decode("utf-8")
    return result


def write_tree(directory: Path, files: Mapping[str, str]) -> None:
    for path, text in files.items():
        target = directory / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(text.encode("utf-8"))


def run_in(scratch: Path, argv: Sequence[str]) -> tuple[int, str, str]:
    """Runs `evalmany init <argv>` in the scratch folder, which is a Git root. A relative `--dir`
    starts there; without one, the project is the folder itself."""
    (scratch / ".git").mkdir(exist_ok=True)
    arguments = list(argv)
    if "--dir" in arguments:
        index = arguments.index("--dir") + 1
        arguments[index] = str(scratch / arguments[index])
    else:
        arguments += ["--dir", str(scratch)]
    out: list[str] = []
    err: list[str] = []
    io = Io(stdout=out.append, stderr=err.append, install=lambda command, cwd: None)
    code = init(parse_init(arguments), io)
    return code, "".join(out), "".join(err)


def plan_rows(stdout: str) -> list[tuple[str, str]]:
    """The action and the path of each row of the plan."""
    parts = [line.split(None, 2) for line in stdout.splitlines()]
    return [(row[0], row[1]) for row in parts if len(row) > 1 and row[0] in ACTIONS]


def generated() -> dict[str, str]:
    """Every golden file that the CLI makes today, by its path below `init/`."""
    files = {".gitattributes": ATTRIBUTES}
    workflows: dict[str, dict[str, str] | None] = {}
    representatives: dict[str, str] = {}
    pinned = _version.ACTION_COMMIT
    _version.ACTION_COMMIT = SHA
    try:
        for case in sorted(CASES, key=lambda case: case.name):
            workflows[case.name] = None
            with tempfile.TemporaryDirectory(prefix="evalmany-init-golden-") as folder:
                scratch = Path(os.path.realpath(folder))
                write_tree(scratch, case.files)
                code, stdout, stderr = run_in(scratch, case.argv)
                prefix = f"{case.name}/"
                files[f"{prefix}argv.json"] = json.dumps(list(case.argv)) + "\n"
                files[f"{prefix}stdout.txt"] = stdout
                files[f"{prefix}stderr.txt"] = stderr
                files[f"{prefix}exit-code.txt"] = f"{code}\n"
                for path, text in case.files.items():
                    files[f"{prefix}input/{stored(path)}"] = text
                for path, text in tree(scratch).items():
                    if path.startswith(".github/workflows/") and path.endswith(".yml"):
                        representative = representatives.setdefault(text, case.name)
                        if representative == case.name:
                            files[f"workflows/{representative}.yml"] = text
                        workflows[case.name] = {"path": path, "representative": representative}
                    else:
                        files[f"{prefix}expected/{stored(path)}"] = text
    finally:
        _version.ACTION_COMMIT = pinned
    files["workflows.json"] = json.dumps(workflows, indent=2) + "\n"
    return files


def main(argv: Sequence[str]) -> int:
    if list(argv) not in ([], ["--check"]):
        sys.stderr.write("Usage: python python/cli/tests/test_init_goldens.py [--check]\n")
        return 2
    check = bool(argv)
    expected = generated()
    actual = {
        path.relative_to(GOLDEN).as_posix(): path.read_bytes()
        for path in GOLDEN.rglob("*")
        if path.is_file()
    }
    stale = sorted(
        path
        for path in expected.keys() | actual.keys()
        if path not in expected or expected[path].encode("utf-8") != actual.get(path)
    )
    for path in stale:
        sys.stdout.write(f"{path}\n")
        if check:
            continue
        target = GOLDEN / path
        if path in expected:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(expected[path].encode("utf-8"))
        else:
            target.unlink()
    if check and stale:
        return 1
    sys.stdout.write(
        "Init goldens are current.\n" if check else f"Updated {len(stale)} init golden files.\n"
    )
    return 0


def lacking(what: str) -> None:
    """A machine that lacks a tool skips the test. In CI (`CI` is set), the same gap fails it."""
    if os.environ.get("CI", "") not in ("", "0", "false"):
        pytest.fail(f"{what}, and a run in CI must not skip the test that needs it", pytrace=False)
    pytest.skip(what)


def read_golden(name: str, path: str) -> str:
    return (GOLDEN / name / path).read_bytes().decode("utf-8")


def workflow_map() -> dict[str, dict[str, str] | None]:
    workflows: dict[str, dict[str, str] | None] = json.loads(
        (GOLDEN / "workflows.json").read_bytes()
    )
    return workflows


def golden_workflows() -> list[Path]:
    return sorted((GOLDEN / "workflows").glob("*.yml"))


@pytest.fixture(autouse=True)
def action_commit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_version, "ACTION_COMMIT", SHA)


def test_the_goldens_are_current(tmp_path: Path) -> None:
    result = subprocess.run(
        [sys.executable, str(HERE / "test_init_goldens.py"), "--check"],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.stderr == ""
    assert result.returncode == 0, f"stale goldens:\n{result.stdout}Run pnpm generate:init-python"
    assert "Init goldens are current." in result.stdout


def test_every_case_has_a_folder_and_every_folder_a_case() -> None:
    folders = sorted(
        path.name for path in GOLDEN.iterdir() if path.is_dir() and path.name != "workflows"
    )

    assert folders == sorted(case.name for case in CASES)


@pytest.mark.parametrize("case", CASES, ids=lambda case: case.name)
def test_a_case_writes_the_expected_files_and_output_and_a_second_run_changes_nothing(
    tmp_path: Path, case: Case
) -> None:
    folder = GOLDEN / case.name
    write_tree(tmp_path, tree(folder / "input", golden=True))
    argv: list[str] = json.loads(read_golden(case.name, "argv.json"))

    code, stdout, stderr = run_in(tmp_path, argv)

    assert argv == list(case.argv)
    assert stdout == read_golden(case.name, "stdout.txt")
    assert stderr == read_golden(case.name, "stderr.txt")
    assert f"{code}\n" == read_golden(case.name, "exit-code.txt")
    expected = tree(folder / "expected", golden=True)
    workflow = workflow_map()[case.name]
    if workflow is not None:
        path = GOLDEN / "workflows" / f"{workflow['representative']}.yml"
        expected[workflow["path"]] = path.read_bytes().decode("utf-8")
    assert tree(tmp_path) == expected
    if code != 0:
        return
    before = tree(tmp_path)

    again_code, again, _ = run_in(tmp_path, argv)

    assert again_code == 0
    assert plan_rows(again) == [("unchanged", path) for _, path in plan_rows(stdout)]
    assert tree(tmp_path) == before


def test_the_golden_workflows_are_the_cases_that_write_one() -> None:
    workflows = workflow_map()
    assert set(workflows) == {case.name for case in CASES}
    assert {name for name, entry in workflows.items() if entry is None} == NO_WORKFLOW
    representatives = {entry["representative"] for entry in workflows.values() if entry is not None}
    assert representatives
    assert {path.stem for path in golden_workflows()} == representatives


@pytest.mark.parametrize("path", golden_workflows(), ids=lambda path: path.stem)
def test_a_golden_workflow_follows_the_rules_of_the_spec(path: Path) -> None:
    text = path.read_bytes().decode("utf-8")
    workflow: Any = YAML(typ="safe").load(text)
    steps = [*workflow["jobs"]["compare"]["steps"], *workflow["jobs"]["comment"]["steps"]]

    assert workflow["on"] == {
        "pull_request": {"types": ["opened", "synchronize", "reopened", "labeled", "unlabeled"]}
    }
    assert workflow["permissions"] == {"contents": "read"}
    assert workflow["jobs"]["comment"]["permissions"] == {"pull-requests": "write"}
    assert workflow["jobs"]["comment"]["needs"] == "compare"
    assert all(job["timeout-minutes"] > 0 for job in workflow["jobs"].values())
    for step in steps:
        if "uses" in step:
            assert re.fullmatch(r"[\w./-]+@[a-f0-9]{40}", step["uses"]), step["uses"]
        if step.get("uses", "").startswith("actions/checkout@"):
            assert step["with"]["persist-credentials"] is False
    npm_cli = json.loads((ROOT / "packages/cli/package.json").read_text("utf-8"))
    assert f"evalmany/evalmany/action@{SHA} # v{npm_cli['version']}\n" in text
    assert re.search(r"API_KEY|pull_request_target|secrets\.", text) is None


@pytest.mark.parametrize("path", golden_workflows(), ids=lambda path: path.stem)
def test_a_golden_workflow_accepts_dataset_changes_only_with_the_pr_label(path: Path) -> None:
    workflow: Any = YAML(typ="safe").load(path.read_bytes().decode("utf-8"))
    compare = next(
        step
        for step in workflow["jobs"]["compare"]["steps"]
        if step.get("name") == "Compare with the base"
    )
    assert compare["env"]["ALLOW_DATASET_CHANGE"] == (
        "${{ contains(github.event.pull_request.labels.*.name, 'dataset-change') }}"
    )
    script = compare["run"]
    assert (
        "options=(--fail-on-regression)\n"
        'if [ "$ALLOW_DATASET_CHANGE" = true ]; then\n'
        "  options+=(--allow-dataset-change)\n"
        "fi\n"
    ) in script
    assert script.count("--allow-dataset-change") == 1
    commands = [line for line in script.splitlines() if " _compare-workflow " in line]
    assert len(commands) == 1
    assert '"${options[@]}"' in commands[0]
    assert "${{" not in script


def test_every_golden_workflow_passes_actionlint() -> None:
    node = shutil.which("node")
    if node is None:
        lacking("node is not installed, so actionlint cannot run")
        return

    lint = subprocess.run(
        [node, str(ROOT / "scripts" / "actionlint.mjs"), *map(str, golden_workflows())],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )

    if lint.stdout:
        sys.stdout.write(lint.stdout)
    assert lint.stderr == ""
    assert lint.returncode == 0, lint.stdout


def test_every_golden_eval_is_formatted_typed_and_clean(tmp_path: Path) -> None:
    for tool in ("ruff", "mypy"):
        try:
            subprocess.run(
                [sys.executable, "-m", tool, "--version"], capture_output=True, check=True
            )
        except (OSError, subprocess.CalledProcessError):
            lacking(f"{tool} is not installed")
            return
    if importlib.util.find_spec("evalmany.replay") is None:
        lacking("evalmany-replay is not installed, and the replay evals import it")
        return
    names: list[str] = []
    for path in sorted(GOLDEN.glob("*/expected/evals/test_example_eval.py.txt")):
        target = tmp_path / f"eval_{path.parts[-4].replace('-', '_')}.py"
        target.write_bytes(path.read_bytes())
        names.append(str(target))
    python = [sys.executable, "-m"]

    # The project of a user has no setup of ours: the default rules of ruff, and strict mypy.
    commands = {
        "ruff format": [*python, "ruff", "format", "--check", "--isolated", *names],
        "ruff check": [*python, "ruff", "check", "--isolated", "--select", "E,F,I,UP,B", *names],
        "mypy": [*python, "mypy", "--strict", "--cache-dir", os.devnull, *names],
    }
    for label, command in commands.items():
        done = subprocess.run(command, cwd=tmp_path, capture_output=True, text=True, check=False)
        assert done.returncode == 0, f"{label}: {done.stdout}{done.stderr}"


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
