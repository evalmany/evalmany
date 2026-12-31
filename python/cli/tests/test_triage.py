import json
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli import main
from evalmany.cli._rerun import rerun_hint

_FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/cli/triage.json").read_text("utf-8")
)


def _record(
    path: Path,
    only: str | None = None,
    runner: str | None = None,
    other: dict[str, object] | None = None,
) -> None:
    lines = []
    for run in _FIXTURE["runs"]:
        if only is not None and run["id"] != only:
            continue
        envelope = {"schemaVersion": 1, "runId": run["id"], "time": run["time"]}
        lines.append(
            {
                **envelope,
                "type": "RunStarted",
                "evalName": run["eval"],
                "labels": {},
                "dataset": {"id": "cases", "hash": "sha256:" + "0" * 64, "size": 3},
                "policy": {
                    "trials": 2,
                    "verdict": {"atLeast": 2},
                    "earlyStop": False,
                    "errorRetries": 0,
                },
                "library": {"name": "evalmany", "version": "0.1.0"},
            }
        )
        names = iter(
            ("case[1]$", "case.2") if runner == "node-test" else ("suite case[1]$", "suite case.2")
        )
        for event in run["events"]:
            if other is not None and event.get("caseId") == "ticket-10":
                event = {
                    **event,
                    "test": {"runner": "vitest", "file": other["file"], "name": other["name"]},
                }
            elif runner is not None and "test" in event:
                target: dict[str, object] = {
                    "runner": runner,
                    "file": "evals/Bob's tests.js",
                    "name": next(names),
                }
                if runner == "node-test":
                    target["ancestors"] = ["suite"]
                if runner == "jest":
                    target["exact"] = True
                event = {**event, "test": target}
            lines.append({**envelope, **event})
    path.write_text("\n".join(map(json.dumps, lines)) + "\n", encoding="utf-8")


def test_why(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.chdir(tmp_path)
    results = Path("eval-results")
    results.mkdir()
    _record(results / "history.jsonl")
    assert main(["why", "refund", "--format", "json"]) == 0
    assert json.loads(capsys.readouterr().out) == _FIXTURE["why"]
    assert main(["why", "refund"]) == 0
    text = capsys.readouterr().out
    assert "Missing policy" in text
    assert 'Judge "quality" (rubric@1:reply)' in text
    assert "infrastructure" in text
    assert "not for display" not in text
    assert text.splitlines()[-1] == _FIXTURE["hint"]
    assert main(["why", "refund", "--eval", "legacy", "--run", "earlier"]) == 0
    assert "Rerun" not in capsys.readouterr().out
    assert main(["why", "pending", "--format", "json"]) == 0
    pending = json.loads(capsys.readouterr().out)
    assert pending["outcome"] is None
    assert pending["trials"][0]["outcome"] is None
    assert main(["why", "ticket-3"]) == 1
    err = capsys.readouterr().err
    assert 0 <= err.index("ticket-2") < err.index("ticket-10")


def test_why_names_older_evals_without_changing_the_verdict(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _record(tmp_path / "a.jsonl", "failed")
    _record(tmp_path / "b.jsonl", "earlier")
    _record(tmp_path / "z.jsonl", "archive-started")
    args = ["why", "refund", str(tmp_path)]
    assert main(args) == 0
    text = capsys.readouterr().out
    assert _FIXTURE["alsoIn"] in text.splitlines()
    assert '"refund": fail' in text
    for flag, value in (("--eval", "legacy"), ("--run", "earlier")):
        assert main([*args, flag, value]) == 0
        selected = capsys.readouterr().out
        assert '"refund": pass' in selected
        assert _FIXTURE["alsoIn"] not in selected


def test_why_counts_omitted_evidence(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    path = tmp_path / "history.jsonl"
    _record(path, "latest")
    events = [
        *({"type": "TrialStarted", "trial": i + 2} for i in range(22)),
        *(
            {"type": "AttachmentAdded", "trial": 1, "name": f"attachment-{i}", "value": "not shown"}
            for i in range(22)
        ),
        {
            "type": "TrialCompleted",
            "trial": 1,
            "outcome": "fail",
            "durationMs": 0,
            "scores": [
                {
                    "name": f"score-{i}",
                    "version": "1",
                    "value": 0,
                    "pass": False,
                    "reason": "😀" * 301,
                }
                for i in range(22)
            ],
        },
    ]
    with path.open("a", encoding="utf-8") as output:
        for event in events:
            envelope = {
                "schemaVersion": 1,
                "runId": "latest",
                "time": "2026-01-01T00:02:00Z",
                "caseId": "pending",
            }
            output.write(json.dumps({**envelope, **event}) + "\n")
    assert main(["why", "pending", str(path), "--format", "json"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["omittedTrials"] == 3
    assert report["trials"][-1]["trial"] == 20
    first = report["trials"][0]
    assert first["omittedAttachments"] == first["omittedScores"] == 2
    assert first["scores"][-1]["name"] == "score-19"
    assert first["scores"][-1]["reason"] == "😀" * 300 + "… (+1 chars)"
    assert first["attachments"][-1] == "attachment-19"


def test_report_hint(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    path = tmp_path / "history.jsonl"
    for runner, command in [(None, _FIXTURE["hint"]), *_FIXTURE["regexHints"]]:
        _record(path, "failed", runner)
        assert main(["report", str(path), "--format", "markdown"]) == 0
        text = capsys.readouterr().out
        assert text.splitlines()[-1].lstrip() == command
        assert main(["report", str(path), "--format", "json"]) == 0
        assert "Rerun" not in capsys.readouterr().out


@pytest.mark.parametrize("row", _FIXTURE["commandByteLimits"], ids=lambda row: str(row["repeat"]))
def test_rerun_command_utf8_byte_limit(row: dict[str, Any]) -> None:
    prefix = row["character"] * row["repeat"]
    cases = [
        {
            "outcome": "fail",
            "test": {"runner": "vitest", "file": "evals.test.js", "name": f"{prefix}{index}"},
        }
        for index in (1, 2)
    ]
    assert rerun_hint(cases).startswith("Rerun") is row["hint"]


def test_uses_recorded_vitest_file_evidence(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "history.jsonl"
    for other in _FIXTURE["vitestFiles"]:
        _record(path, "failed", "vitest", other)
        assert main(["why", "refund", str(path)]) == 0
        assert ("npx vitest run" in capsys.readouterr().out) == other["hint"]
        assert main(["report", str(path), "--format", "markdown"]) == 0
        assert ("npx vitest run" in capsys.readouterr().out) == other["hint"]


def test_counts_other_recorded_tests_without_counting_requested_cases(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "history.jsonl"
    notice = "also reruns: 1 other recorded test with the same name"
    for runner, _ in _FIXTURE["regexHints"]:
        _record(path, "failed", runner)
        events = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
        first, second = (event for event in events if event.get("test"))
        first["test"]["selectorMatches"] = 3
        second["test"] = first["test"]
        path.write_text("\n".join(map(json.dumps, events)) + "\n", encoding="utf-8")
        assert main(["why", "refund", str(path)]) == 0
        assert notice in capsys.readouterr().out.splitlines()
        assert main(["report", str(path), "--format", "markdown"]) == 0
        assert notice in capsys.readouterr().out.splitlines()


def test_why_bounds_warnings_across_files(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    for index in range(13):
        (tmp_path / f"{index}.jsonl").write_text("!\n", encoding="utf-8")
    _record(tmp_path / "good.jsonl", "failed")
    assert main(["why", "refund", str(tmp_path), "--format", "json"]) == 0
    output = capsys.readouterr()
    assert json.loads(output.out) == _FIXTURE["why"]
    assert len(output.err.splitlines()) == 11
    assert "3 more history warnings" in output.err


def test_python_does_not_open_the_browser(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "history.jsonl"
    _record(path, "failed")
    out = tmp_path / "report.html"
    for output_format in ("markdown", "html"):
        assert (
            main(["report", str(path), "--format", output_format, "--out", str(out), "--open"]) == 2
        )
        assert "--open needs the npm CLI" in capsys.readouterr().err
        assert not out.exists()


@pytest.mark.parametrize(
    ("command", "title", "defaults", "unrelated"),
    [
        (
            "report",
            "<paths...>",
            ("model,prompt", "evalmany-report.html", "npm CLI", "date-time with Z or an offset"),
            "--gate-flips",
        ),
        (
            "compare",
            "<base> <head>",
            ("Default: model.", "Default: regression.", "0.8", "sha256:"),
            "--open",
        ),
        ("why", "<case> [paths...]", ("eval-results", "--run", "text (default)"), "--out"),
    ],
)
def test_command_help(
    command: str,
    title: str,
    defaults: tuple[str, ...],
    unrelated: str,
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert main([command, "--help"]) == 0
    output = capsys.readouterr()
    assert output.out.splitlines()[0] == f"Usage: evalmany {command} {title} [options]"
    assert all(fact in output.out for fact in defaults)
    assert unrelated not in output.out
    assert output.err == ""
