"""Runs the fixtures that the TypeScript tests run as well: `validation.json`,
`adapter-reports.json` and the corpus of odd files in `read-runs/`. `spec/validation.md`,
`spec/test-form.md` and `spec/run-files.md` describe the formats.

Each test collects every difference and asserts at the end, so that one run lists them all.
"""

from __future__ import annotations

import asyncio
import copy
import errno
import functools
import json
import os
import re
from collections.abc import Callable, Mapping
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from evalmany.core import (
    AtLeast,
    CaseResult,
    CheckResult,
    Dataset,
    ErrorInfo,
    EvalCase,
    EvalDefinition,
    FileRuns,
    InfrastructureError,
    Rate,
    RunResult,
    RunSummary,
    Score,
    TokenUsage,
    TrialResult,
    rate,
    read_runs,
    run_eval,
)
from evalmany.core._checks import CloseCoverage
from evalmany.core._report import TestReport, case_report, checks_report, problems, trial_counts
from evalmany.core.adapter import create_suite, start_run
from evalmany.core.util import describe_value
from python.core.tests.support import SPEC, read_spec, revive

# --- validation.json ---------------------------------------------------------------------------

_OPTIONS = {
    "trialTimeoutMs": "trial_timeout_ms",
    "runTimeoutMs": "run_timeout_ms",
    "maxErrors": "max_errors",
    "tokenBudget": "token_budget",
    "partialChecks": "partial_checks",
}


def put(root: dict[str, Any], path: str, value: Any) -> None:
    """Sets the value at the path: `options.labels.a`. A number in the path is an index."""
    *parents, last = path.split(".")
    node: Any = root
    for part in parents:
        node = node[int(part)] if isinstance(node, list) else node[part]
    if isinstance(node, list):
        node[int(last)] = value
    else:
        node[last] = value


def namespace(value: Any, renames: dict[str, str] | None = None) -> Any:
    """A dict of a fixture as the object that Python code has: its keys are attributes."""
    if not isinstance(value, dict):
        return value
    return SimpleNamespace(
        **{str((renames or {}).get(key, key)): item for key, item in value.items()}
    )


_POLICY_FIELDS = {
    "trials": "trials",
    "verdict": "verdict",
    "earlyStop": "early_stop",
    "errorRetries": "error_retries",
}


def policy_fields_of(value: dict[str, Any]) -> dict[str, Any]:
    """The four fields of the policy that a definition of the fixture gives, in Python's words."""
    fields: dict[str, Any] = {}
    for key, name in _POLICY_FIELDS.items():
        if key not in value:
            continue
        item = value[key]
        if key == "verdict" and isinstance(item, dict) and set(item) == {"atLeast"}:
            item = AtLeast(item["atLeast"])
        fields[name] = item
    return fields


class ExtraCase(EvalCase[Any, Any]):
    """A JavaScript-style case with attributes outside the frozen dataclass fields."""


def case_of(value: Any) -> Any:
    if not isinstance(value, dict):
        return value
    fields = {"id", "input", "expected", "tags", "metadata", "skip", "xfail"}
    extras = {key: item for key, item in value.items() if key not in fields}
    known: dict[str, Any] = {
        "input": None,
        **{key: item for key, item in value.items() if key in fields},
    }
    if not extras:
        return EvalCase(**known)
    case = ExtraCase(**known)
    for key, item in extras.items():
        object.__setattr__(case, key, item)
    return case


def dataset_of(value: Any) -> Any:
    if not isinstance(value, dict):
        return value
    cases = value.get("cases")
    if isinstance(cases, list):
        cases = [case_of(item) for item in cases]
    return Dataset(id=value.get("id"), cases=cases)  # type: ignore[arg-type]


def check_of(value: Any) -> Any:
    if not isinstance(value, dict) or "$rateCheck" not in value:
        return namespace(value)
    data = value["$rateCheck"]
    builder = rate(data["name"], over=data["over"])
    if "baseline" in data:
        return builder.not_worse_than(Rate(**data["baseline"]))
    return builder.at_least(data.get("threshold", 0))


def definition_of(value: Any) -> Any:
    if not isinstance(value, dict):
        return value
    scorers: Any = value.get("scorers")
    checks: Any = value.get("checks")
    return EvalDefinition(
        name=value.get("name"),  # type: ignore[arg-type]
        dataset=dataset_of(value.get("dataset")),
        task=value.get("task"),  # type: ignore[arg-type]
        scorers=[namespace(s) for s in scorers] if isinstance(scorers, list) else scorers,
        checks=[check_of(c) for c in checks] if isinstance(checks, list) else checks,
        **policy_fields_of(value),
    )


def options_of(value: dict[str, Any]) -> dict[str, Any]:
    options: dict[str, Any] = {}
    for key, item in value.items():
        if key == "reporters" and isinstance(item, list):
            item = [namespace(r, {"onEvent": "on_event"}) for r in item]
        options[_OPTIONS.get(key, key)] = item
    return options


def run_call(call: str, definition: Any, options: dict[str, Any]) -> None:
    if call == "createSuite":
        create_suite(definition, **options)
    elif call == "startRun":
        asyncio.run(start_run(definition, **options))
    else:
        asyncio.run(run_eval(definition, **options))


def test_validation_fixture_gives_the_same_errors_as_typescript() -> None:
    fixture = read_spec("fixtures/validation.json")
    vocabulary = fixture["vocabulary"]
    differences: list[str] = []
    calls = 0

    for group in fixture["groups"]:
        has_put = "put" in group
        for value in group["values"] if has_put else [None]:
            for call in group.get("calls", ["startRun", "createSuite"]):
                root = copy.deepcopy(
                    {
                        "definition": {**fixture["base"], **group.get("definition", {})},
                        "options": group.get("options", {}),
                    }
                )
                if has_put:
                    put(root, group["put"], value)
                label = f"{group['title']} / {call} / {json.dumps(value)}"
                calls += 1
                try:
                    run_call(
                        call,
                        definition_of(revive(root["definition"])),
                        options_of(revive(root["options"])),
                    )
                except (TypeError, ValueError) as error:
                    if group.get("accepted"):
                        differences.append(f"{label}: raised {type(error).__name__}: {error}")
                        continue
                    expected = group["error"]
                    kind = TypeError if expected["kind"] == "type" else ValueError
                    template = expected["message"]
                    for word in vocabulary:
                        template = template.replace(word["typescript"], word["python"])
                    text = template.replace("{value}", describe_value(revive(value)))
                    if type(error) is not kind or str(error) != text:
                        differences.append(
                            f"{label}:\n    Python: {type(error).__name__}: {error}\n"
                            f"    fixture: {kind.__name__}: {text}"
                        )
                else:
                    if not group.get("accepted"):
                        differences.append(f"{label}: did not raise")

    assert calls >= 100, "an empty fixture must not pass"
    assert differences == [], "\n" + "\n".join(differences[:40])


@pytest.mark.parametrize("call", ["startRun", "createSuite", "runEval"])
def test_dataset_case_subclass_with_extra_slot_is_refused(call: str) -> None:
    class ExtraSlotCase(EvalCase[Any, Any]):
        __slots__ = ("expcted",)

    case = ExtraSlotCase(id="a", input="x")
    object.__setattr__(case, "expcted", "x")
    fixture = read_spec("fixtures/validation.json")
    definition = definition_of(revive(fixture["base"]))
    definition.dataset.cases[0] = case
    with pytest.raises(TypeError, match=r'dataset.cases\[0\] has unknown field "expcted"'):
        run_call(call, definition, {})
    object.__setattr__(case, "tags", "ab")
    with pytest.raises(TypeError, match=r"dataset.cases\[0\].tags must be a list or tuple"):
        run_call(call, definition, {})


# --- adapter-reports.json ----------------------------------------------------------------------


def error_of(value: Any) -> ErrorInfo | None:
    if value is None:
        return None
    return ErrorInfo(
        name=value["name"],
        message=value["message"],
        stack=value.get("stack"),
        cause=error_of(value.get("cause")),
    )


def trial_of(value: dict[str, Any]) -> TrialResult:
    scores = tuple(
        Score(
            name=score["name"],
            version=score.get("version", "1"),
            value=score.get("value", 0.0),
            passed=score.get("pass", False),
            reason=score.get("reason"),
        )
        for score in value.get("scores", [])
    )
    return TrialResult(
        trial=value.get("trial", 1),
        outcome=value["outcome"],
        scores=scores,
        duration_ms=0.0,
        error=error_of(value.get("error")),
    )


def case_result_of(value: dict[str, Any]) -> CaseResult:
    return CaseResult(
        case_id=value["caseId"],
        tags=tuple(value.get("tags", ())),
        outcome=value["outcome"],
        trials=tuple(trial_of(trial) for trial in value.get("trials", [])),
        passes=value["passes"],
        failures=value["failures"],
        errors=value["errors"],
        reason=value.get("reason"),
    )


def answer_of(make: Callable[[], TestReport]) -> dict[str, Any]:
    """What the test of a case or of the set checks answers, in the words of the fixture."""
    try:
        report = make()
    except InfrastructureError as error:
        return {"error": {"kind": "infrastructure", "message": str(error)}}
    except AssertionError as error:
        return {"error": {"kind": "failure", "message": str(error)}}
    answer: dict[str, Any] = {"status": report.status}
    if report.status == "skip":
        answer["message"] = report.message
    if report.warning is not None:
        answer["warning"] = report.warning
    return {"report": answer}


def test_adapter_reports_fixture_gives_the_same_answers_as_typescript() -> None:
    fixture = read_spec("fixtures/adapter-reports.json")
    differences: list[str] = []

    for row in fixture["cases"]:
        result = case_result_of(row["result"])
        got = answer_of(functools.partial(case_report, result, row["needs"]))
        want = {key: row[key] for key in ("report", "error") if key in row}
        if got != want:
            differences.append(f"case: {row['title']}\n    Python: {got}\n    fixture: {want}")
        counts = trial_counts(result.passes, result.failures, result.errors)
        if counts != row["trials"]:
            differences.append(
                f"counts: {row['title']}\n    Python: {counts}\n    fixture: {row['trials']}"
            )

    for row in fixture["checks"]:
        checks = tuple(
            CheckResult(
                name=check["name"],
                outcome=check["outcome"],
                value=check.get("value"),
                reason=check.get("reason"),
            )
            for check in row["checks"]
        )
        got = answer_of(functools.partial(checks_report, checks))
        want = {key: row[key] for key in ("report", "error") if key in row}
        if got != want:
            differences.append(f"checks: {row['title']}\n    Python: {got}\n    fixture: {want}")

    outcomes = ("pass", "fail", "error", "skip", "xfail", "xpass")
    # The lines are in the words of TypeScript: the fixture says what to say in Python.
    words = {entry["typescript"]: entry["python"] for entry in fixture["vocabulary"]}
    for row in fixture["close"]:
        counts = row["summary"]
        usage = counts.get("usage", {})
        summary = RunSummary(
            cases={outcome: counts["cases"].get(outcome, 0) for outcome in outcomes},  # type: ignore[misc]
            checks={
                "pass": counts.get("checks", {}).get("pass", 0),
                "fail": counts.get("checks", {}).get("fail", 0),
                "error": counts.get("checks", {}).get("error", 0),
                "skip": counts.get("checks", {}).get("skip", 0),
            },
            ok=counts["ok"],
            duration_ms=0.0,
            usage=TokenUsage(usage.get("inputTokens", 0), usage.get("outputTokens", 0)),
            stopped_by=counts.get("stoppedBy"),
        )
        finished = RunResult(
            run_id="run",
            eval_name="eval",
            dataset_id="dataset",
            dataset_hash="sha256:0",
            cases=tuple(
                CaseResult(
                    case_id=case["caseId"],
                    tags=(),
                    outcome=case["outcome"],
                    trials=(),
                    passes=0,
                    failures=0,
                    errors=0,
                    reason=case.get("reason"),
                )
                for case in row.get("cases", [])
            ),
            checks=tuple(
                CheckResult(
                    name=check["name"], outcome=check["outcome"], reason=check.get("reason")
                )
                for check in row.get("checks", [])
            ),
            summary=summary,
            reporter_errors=tuple(
                ErrorInfo(error["name"], error["message"]) for error in row["reporterErrors"]
            ),
        )
        facts = row.get("coverage", {})
        coverage = CloseCoverage(
            counted=facts.get("counted", 0),
            skipped=tuple(
                (skip["caseId"], skip.get("reason")) for skip in facts.get("skipped", ())
            ),
            trials=tuple(
                (trial["name"], trial["observed"], trial["requested"])
                for trial in facts.get("trials", ())
            ),
        )
        lines = problems(
            finished,
            row.get("tokenBudget"),
            coverage=coverage,
            checks_reported=row.get("checksReported", True),
        )
        wanted = [words.get(line, line) for line in row["lines"]]
        if lines != wanted:
            differences.append(f"close: {row['title']}\n    Python: {lines}\n    fixture: {wanted}")

    assert len(fixture["cases"]) + len(fixture["checks"]) + len(fixture["close"]) >= 30
    assert differences == [], "\n" + "\n".join(differences)


# --- read-runs ---------------------------------------------------------------------------------


def runs_and_problems(found: FileRuns) -> dict[str, Any]:
    """What `expected.json` says about one file: its runs, with the types of their events, and its
    problems.
    """
    return {
        "runs": [
            {
                "runId": run.run_id,
                "complete": run.complete,
                "events": " ".join(event["type"] for event in run.events),
            }
            for run in found.runs
        ],
        "problems": [
            {"reason": p.reason, **({"line": p.line} if p.line is not None else {})}
            for p in found.problems
        ],
    }


def test_the_corpus_of_odd_files_gives_the_same_runs_and_problems_as_typescript() -> None:
    folder = SPEC / "fixtures" / "read-runs"
    expected = json.loads((folder / "expected.json").read_text("utf-8"))["files"]
    differences: list[str] = []
    seen: set[str] = set()

    for found in read_runs([folder]):
        name = Path(found.file).name
        seen.add(name)
        got = runs_and_problems(found)
        if got != expected.get(name):
            differences.append(f"{name}:\n    Python: {got}\n    fixture: {expected.get(name)}")

    assert seen == set(expected), "the folder and expected.json list the same files"
    assert os.path.exists(folder / "ts-run.jsonl"), (
        "the file that TypeScript wrote is in the corpus"
    )
    assert differences == [], "\n" + "\n".join(differences)


def projected(attachment: Mapping[str, object]) -> dict[str, object]:
    """The fields of a kept attachment that `expected.json` lists."""
    return {key: attachment[key] for key in ("caseId", "trial", "name", "value")}


def test_the_corpus_of_odd_files_is_read_in_the_order_of_the_fixture() -> None:
    folder = SPEC / "fixtures" / "read-runs"
    order = json.loads((folder / "expected.json").read_text("utf-8"))["order"]["files"]

    assert [Path(found.file).name for found in read_runs([folder])] == order


def test_the_corpus_of_odd_files_gives_the_same_kept_attachments_as_typescript() -> None:
    folder = SPEC / "fixtures" / "read-runs"
    fixture = json.loads((folder / "expected.json").read_text("utf-8"))
    block = fixture["attachments"]
    differences: list[str] = []
    seen: set[str] = set()

    for found in read_runs([folder], attachments=block["names"]):
        name = Path(found.file).name
        seen.add(name)
        kept = {
            run.run_id: [projected(item) for item in run.attachments]
            for run in found.runs
            if run.attachments
        }
        if kept != block["files"].get(name, {}):
            differences.append(
                f"{name}:\n    Python: {kept}\n    fixture: {block['files'].get(name)}"
            )
        # The option changes neither the runs nor the problems.
        if runs_and_problems(found) != fixture["files"].get(name):
            differences.append(f"{name}: the option changed the runs or the problems")

    assert set(block["files"]) <= seen, "the files of the block are in the folder"
    assert differences == [], "\n" + "\n".join(differences)


def test_the_corpus_of_odd_files_has_no_attachment_in_a_run_unless_the_names_are_given() -> None:
    folder = SPEC / "fixtures" / "read-runs"

    kept = [run.run_id for found in read_runs([folder]) for run in found.runs if run.attachments]

    assert kept == []


# --- read-folders.json -------------------------------------------------------------------------

_FOLDERS: list[dict[str, Any]] = read_spec("fixtures/read-folders.json")["cases"]
_CLEAN = (SPEC / "fixtures" / "read-runs" / "clean.jsonl").read_bytes()
_CLEAN_RUN_ID = b"00000000-0000-4000-8000-000000000001"


def make_folder(folder: Path, case: dict[str, Any]) -> None:
    """Write the files and links. CI must be able to create both kinds of link."""
    ci = os.environ.get("CI", "").lower() not in {"", "0", "false"}
    for name, run_id in case["files"].items():
        file = folder.joinpath(*name.split("/"))
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(_CLEAN.replace(_CLEAN_RUN_ID, run_id.encode()))
    for name, target in case.get("links", {}).items():
        link = folder.joinpath(*name.split("/"))
        link.parent.mkdir(parents=True, exist_ok=True)
        goal = folder.joinpath(*target.split("/")) if target else folder
        try:
            os.symlink(goal, link, target_is_directory=goal.is_dir())
        except OSError as error:
            if ci:
                raise
            pytest.skip(f"this host cannot make a symbolic link: {error}")
    for name, target in case.get("hardLinks", {}).items():
        link = folder.joinpath(*name.split("/"))
        link.parent.mkdir(parents=True, exist_ok=True)
        goal = folder.joinpath(*target.split("/"))
        try:
            os.link(goal, link)
        except OSError as error:
            if ci or error.errno not in {errno.EPERM, errno.EACCES, errno.ENOSYS, errno.ENOTSUP}:
                raise
            pytest.skip(f"this host cannot make a hard link: {error}")


def test_a_folder_symlink_capability_failure_fails_ci(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    failure = PermissionError("symlink privilege unavailable")

    def denied(source: Path, target: Path, *, target_is_directory: bool) -> None:
        raise failure

    monkeypatch.setattr(os, "symlink", denied)
    monkeypatch.setenv("CI", "true")
    with pytest.raises((PermissionError, pytest.skip.Exception)) as raised:
        make_folder(tmp_path, {"files": {}, "links": {"alias": "target"}})
    assert raised.value is failure


def test_the_fixture_of_folders_has_its_cases() -> None:
    assert len(_FOLDERS) >= 12
    assert any("hardLinks" in case for case in _FOLDERS)


@pytest.mark.parametrize("case", _FOLDERS, ids=lambda case: case["why"][:60])
def test_a_folder_of_the_fixture_gives_the_files_that_typescript_gives(
    case: dict[str, Any], tmp_path: Path
) -> None:
    folder = tmp_path / "folder"
    folder.mkdir()
    make_folder(folder, case)
    paths = [
        str(folder.joinpath(*name.split("/"))) if name else str(folder) for name in case["paths"]
    ]
    if os.name != "nt" and "posixError" in case:
        with pytest.raises(NotADirectoryError):
            list(read_runs(paths))
        return

    found = list(read_runs(paths))
    expected_files = (
        case.get("windowsExpected", case["expected"]) if os.name == "nt" else case["expected"]
    )

    def reason_of(want: dict[str, str]) -> str:
        text = want.get("reason", want.get("reasonStartsWith", ""))
        return re.sub(r"\{file:([^}]*)\}", lambda m: os.path.join(str(folder), m[1]), text)

    assert [Path(item.file).relative_to(folder).as_posix() for item in found] == [
        item["file"] for item in expected_files
    ]
    for item, want in zip(found, expected_files, strict=True):
        assert [run.run_id for run in item.runs] == want["runs"]
        assert len(item.problems) == len(want["problems"])
        for problem, expected in zip(item.problems, want["problems"], strict=True):
            if "reason" in expected:
                assert problem.reason == reason_of(expected)
            else:
                assert problem.reason.startswith(reason_of(expected))
