"""The rules that both CLIs of `evalmany init` share (`spec/init.md`), as the rows of
`spec/fixtures/init/` say them. The TypeScript CLI reads the same rows in
`packages/cli/test/init-spec.test.ts`.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli import _version
from evalmany.cli._init.command import Io, init
from evalmany.cli._init.detect import Project, workflow_path
from evalmany.cli._init.gitignore import ignores_results, update_gitignore
from evalmany.cli._init.options import parse_init
from evalmany.cli._init.plan import FilePlan, diff
from evalmany.cli._init.workflow import _selects, fill, workflow_status

SHA = "0123456789abcdef0123456789abcdef01234567"
FIXTURES = Path(__file__).resolve().parents[3] / "spec" / "fixtures" / "init"
WORKFLOW = ".github/workflows/evalmany.yml"
ROLE_PATH = {
    "eval": "evals/test_example_eval.py",
    "workflow": WORKFLOW,
    "ignore": ".gitignore",
    "manifest": "pyproject.toml",
}
# A file that exists and holds something else than init would write.
DIFFERENT = {
    "eval": "user content\n",
    "workflow": "user content\n",
    "ignore": "node_modules/\n",
    "manifest": '[project]\nname = "x"\n',
}


def fixture(name: str) -> Any:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


IGNORED = fixture("gitignore.json")
UPDATES = fixture("gitignore-update.json")
MARKERS = fixture("workflow-marker.json")
FILLS = fixture("workflow-fill.json")
NAMES = fixture("workflow-names.json")
DIFFS = fixture("diff.json")
PLAN = fixture("plan-states.json")
GLOBS = fixture("workspace-globs.json")
AGENT_DOCS = fixture("agent-docs.json")


@pytest.fixture(autouse=True)
def action_commit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_version, "ACTION_COMMIT", SHA)


@pytest.fixture(autouse=True)
def git_root(tmp_path: Path) -> None:
    (tmp_path / ".git").mkdir()


def put(root: Path, path: str, text: str) -> None:
    target = root / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(text.encode("utf-8"))


def run(root: Path, *args: str) -> tuple[int, str, str]:
    out: list[str] = []
    err: list[str] = []
    io = Io(stdout=out.append, stderr=err.append, install=lambda command, cwd: None)
    code = init(parse_init(["--dir", str(root), "--yes", *args]), io)
    return code, "".join(out), "".join(err)


def action_of(stdout: str, path: str) -> str | None:
    """The action that the plan shows for a path."""
    match = re.search(
        rf"^(create|update|unchanged|kept|conflict|remove) +{re.escape(path)}(?:  |$)", stdout, re.M
    )
    return match.group(1) if match else None


@pytest.mark.parametrize("row", IGNORED, ids=lambda row: repr(row["text"]))
def test_gitignore_rows_say_whether_the_folder_is_ignored(row: dict[str, Any]) -> None:
    assert ignores_results(row["text"]) is row["ignored"]


@pytest.mark.parametrize("row", UPDATES, ids=lambda row: row["why"])
def test_adds_eval_results_to_a_gitignore(row: dict[str, Any]) -> None:
    assert update_gitignore(row["before"]) == row["after"]


@pytest.mark.parametrize("row", AGENT_DOCS, ids=lambda row: row["line"])
def test_prints_the_line_for_coding_agents_once_in_a_dry_run_and_in_a_run(
    tmp_path: Path, row: dict[str, Any]
) -> None:
    for args in (["--dry-run"], []):
        _, stdout, _ = run(tmp_path, "--pm", "uv", *args)
        assert stdout.splitlines().count(row["line"]) == 1


@pytest.mark.parametrize("row", MARKERS, ids=lambda row: row["why"])
def test_the_marker_and_hash_of_a_workflow(row: dict[str, Any]) -> None:
    assert workflow_status(row["text"]) == row["status"]


@pytest.mark.parametrize("row", NAMES, ids=lambda row: row["file"])
def test_names_the_workflow_file(tmp_path: Path, row: dict[str, Any]) -> None:
    # No file system: only the names of the folders count.
    root = tmp_path / "project-root"
    directory = root if row["folder"] is None else root / row["folder"]
    path = workflow_path(Project(directory, root, None, {}))

    assert path.name == row["file"]
    assert path.parent == root / ".github" / "workflows"


@pytest.mark.parametrize("row", DIFFS, ids=lambda row: row["why"])
def test_prints_a_diff(tmp_path: Path, row: dict[str, Any]) -> None:
    file = FilePlan(
        tmp_path / row["display"],
        row["display"],
        "remove" if row["remove"] else "update",
        row["before"],
        row["after"],
        workflow_removal="force" if row["remove"] else None,
    )

    assert diff(file) == row["diff"]


@pytest.mark.parametrize(
    "row",
    PLAN["files"],
    ids=lambda row: f"{row['role']}-{row['state']}-{'force' if row['force'] else 'plain'}",
)
def test_gives_each_file_the_action_that_its_state_decides(
    tmp_path: Path, row: dict[str, Any]
) -> None:
    role = row["role"]
    if row["state"] == "same":
        assert run(tmp_path)[0] == 0
    if row["state"] == "different":
        put(tmp_path, ROLE_PATH[role], DIFFERENT[role])

    _, stdout, _ = run(tmp_path, *(["--force"] if row["force"] else []))

    assert action_of(stdout, ROLE_PATH[role]) == row["action"]


@pytest.mark.parametrize(
    "row",
    PLAN["omittedWorkflow"],
    ids=lambda row: (
        f"{'-'.join(row['args'])}-{row['workflow']}-{'force' if row['force'] else 'plain'}"
    ),
)
def test_gives_a_workflow_that_init_does_not_write_the_action_that_its_state_decides(
    tmp_path: Path, row: dict[str, Any]
) -> None:
    assert run(tmp_path)[0] == 0
    text = (tmp_path / WORKFLOW).read_bytes().decode("utf-8")
    if row["workflow"] == "edited":
        put(tmp_path, WORKFLOW, f"{text}# user edit\n")
    if row["workflow"] == "unrecognized":
        put(tmp_path, WORKFLOW, "name: evalmany\n")

    code, stdout, stderr = run(tmp_path, *row["args"], *(["--force"] if row["force"] else []))

    assert action_of(stdout, WORKFLOW) == row["action"]
    assert code == (1 if row["action"] == "conflict" else 0)
    if row["action"] == "conflict":
        assert ("manually" if row["manual"] else "Run again with --force") in stderr


@pytest.mark.parametrize("row", GLOBS, ids=lambda row: f"{row['why']}: {row['pattern']}")
def test_a_workspace_pattern_selects_the_folders_that_the_rows_say(
    tmp_path: Path, row: dict[str, Any]
) -> None:
    folder = tmp_path / row["path"]
    folder.mkdir(parents=True)

    assert _selects(tmp_path, [row["pattern"]], folder) is row["selects"]


@pytest.mark.parametrize("row", FILLS, ids=lambda row: row["why"])
def test_a_workflow_template_fills_as_the_rows_say(row: dict[str, Any]) -> None:
    if "error" in row:
        with pytest.raises(ValueError, match=re.escape(row["error"])):
            fill(row["template"], row["values"])
    else:
        assert fill(row["template"], row["values"]) == row["result"]
