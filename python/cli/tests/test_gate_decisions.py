"""Gate decisions through decoded histories and the real Python command."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli import main
from trialkit.cli._history.read import read_history
from trialkit.cli._model.compare import compare_runs
from trialkit.cli._model.types import CompareOptions


def _case(case_id: str, outcome: str = "pass", tags: list[str] | None = None) -> dict[str, Any]:
    return {
        "caseId": case_id,
        "tags": tags or [],
        "outcome": outcome,
        "passes": 3 if outcome == "pass" else 0,
        "failures": 3 if outcome == "fail" else 0,
        "errors": 0,
        "inputHash": "sha256:" + "a" * 64,
    }


def _run(run_id: str, cases: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
    return {"id": run_id, "cases": cases, **extra}


def _history(path: Path, *runs: dict[str, Any]) -> str:
    events: list[dict[str, Any]] = []
    for run in runs:
        common = {
            "schemaVersion": 1,
            "runId": run["id"],
            "time": run.get("time", "2026-11-01T10:00:00.000Z"),
        }
        records = run["cases"]
        events.append(
            {
                **common,
                "type": "RunStarted",
                "evalName": run.get("eval", "gate"),
                "labels": run.get("labels", {"model": "m"}),
                "dataset": {
                    "id": "cases",
                    "hash": "sha256:" + "a" * 64,
                    "size": run.get("size", len(records)),
                },
                "policy": {
                    "trials": 3,
                    "verdict": "all",
                    "earlyStop": run.get("early", False),
                    "errorRetries": 0,
                },
                "library": {"name": "trialkit-core", "version": "1"},
            }
        )
        for case in records:
            events.append(
                {**common, "type": "CaseStarted", "caseId": case["caseId"], "tags": case["tags"]}
            )
            for trial, usage in enumerate(case.get("trialUsage", []), 1):
                events.append(
                    {**common, "type": "TrialStarted", "caseId": case["caseId"], "trial": trial}
                )
                events.append(
                    {
                        **common,
                        "type": "TrialCompleted",
                        "caseId": case["caseId"],
                        "trial": trial,
                        "outcome": "pass",
                        "durationMs": 1,
                        "scores": [],
                        "usage": usage,
                    }
                )
            if case.get("startedWithoutCompletion"):
                events.append(
                    {**common, "type": "TrialStarted", "caseId": case["caseId"], "trial": 1}
                )
            events.append(
                {
                    **common,
                    "type": "CaseCompleted",
                    **{
                        key: value
                        for key, value in case.items()
                        if key not in ("tags", "trialUsage", "startedWithoutCompletion")
                    },
                }
            )
        events.extend(
            {**common, "type": "CheckCompleted", **check} for check in run.get("checks", [])
        )
        if run.get("complete", True):
            summary: dict[str, Any] = {"ok": True}
            if "stopped" in run:
                summary["stoppedBy"] = run["stopped"]
            if "cost" in run:
                summary["usage"] = {"inputTokens": 1, "outputTokens": 1, "cost": run["cost"]}
            summary.update(run.get("summary", {}))
            events.append({**common, "type": "RunCompleted", "summary": summary})
    path.write_text("\n".join(json.dumps(event) for event in events) + "\n", encoding="utf-8")
    return str(path)


def _runs(path: str) -> list[Any]:
    history = read_history([path])
    assert history["warnings"] == []
    return history["runs"]


def _paired(tmp_path: Path, before: dict[str, Any], after: dict[str, Any]) -> tuple[str, str]:
    return _history(tmp_path / "base.jsonl", before), _history(tmp_path / "head.jsonl", after)


@pytest.mark.parametrize("disabled", [False, True])
def test_significant_paired_rate_gate_and_command_flag(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], *, disabled: bool
) -> None:
    before = [_case(f"c{i}") for i in range(10)]
    after = [_case(f"c{i}", "fail" if i < 4 else "pass") for i in range(10)]
    base, head = _paired(tmp_path, _run("base", before), _run("head", after))
    result = compare_runs(_runs(base), _runs(head), CompareOptions(gate_rate=not disabled))
    series = result["evals"][0]
    change = series["rates"]["paired"]["change"]
    assert change is not None
    assert change["high"] < 0
    assert [flip["kind"] for flip in series["flips"]] == ["flipped"] * 4
    if disabled:
        assert series["failure"] is None
    else:
        assert series["failure"] is not None
        assert series["failure"]["trialPassRate"] is True
    flags = ["--no-gate-rate"] if disabled else []
    code = main(["compare", base, head, "--format=json", "--fail-on-regression", *flags])
    captured = capsys.readouterr()
    assert code == (0 if disabled else 1), captured.err
    assert json.loads(captured.out)["failed"] is not disabled


@pytest.mark.parametrize("early_side", ["base", "head", "both"])
def test_early_stop_suppresses_inference_but_not_a_tagged_gate(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], early_side: str
) -> None:
    base, head = _paired(
        tmp_path,
        _run("base", [_case("guard", tags=["regression"])], early=early_side != "head"),
        _run("head", [_case("guard", "fail", ["regression"])], early=early_side != "base"),
    )
    result = compare_runs(_runs(base), _runs(head), CompareOptions(k=[2]))
    series = result["evals"][0]
    assert series["rates"]["paired"]["change"] is None
    assert "earlyStop" in series["rates"]["paired"]["reason"]
    assert "pValue" not in series["flips"][0]
    estimate = series["passK"][0]
    assert estimate["base"] is None
    assert estimate["head"] is None
    assert estimate["cases"][0]["base"]["passAtK"] is None
    assert estimate["cases"][0]["head"]["passAtK"] is None
    assert "earlyStop" in estimate["reason"]
    assert series["failure"] is not None
    assert series["failure"]["cases"] == ["guard"]
    assert main(["compare", base, head, "--k=2", "--fail-on-regression", "--format=json"]) == 1
    assert json.loads(capsys.readouterr().out)["failed"] is True


@pytest.mark.parametrize(("base_tag", "head_tag"), [(True, False), (False, True), (False, False)])
def test_tag_on_either_side_covers_a_flip(
    tmp_path: Path, *, base_tag: bool, head_tag: bool
) -> None:
    base, head = _paired(
        tmp_path,
        _run("base", [_case("guard", tags=["critical"] if base_tag else [])]),
        _run("head", [_case("guard", "fail", ["critical"] if head_tag else [])]),
    )
    result = compare_runs(
        _runs(base), _runs(head), CompareOptions(gate_flips=["critical"], gate_rate=False)
    )
    series = result["evals"][0]
    expected = base_tag or head_tag
    assert (series["failure"] is not None) is expected
    assert series["flips"][0]["kind"] == ("regression" if expected else "flipped")
    if expected:
        assert series["failure"] is not None
        assert series["failure"]["cases"] == ["guard"]


@pytest.mark.parametrize("outcome", ["skip", "xfail", "xpass"])
@pytest.mark.parametrize("base_outcome", ["pass", "fail"])
def test_lost_custom_tagged_verdict_fails_above_the_coverage_floor(
    tmp_path: Path, outcome: str, base_outcome: str
) -> None:
    before = [_case(f"c{i}") for i in range(9)] + [_case("guard", base_outcome, ["critical"])]
    after = [_case(f"c{i}") for i in range(9)] + [_case("guard", outcome, ["critical"])]
    base, head = _paired(tmp_path, _run("base", before), _run("head", after))
    options = CompareOptions(gate_flips=["critical"], gate_rate=False, allow_dataset_change=True)
    series = compare_runs(_runs(base), _runs(head), options)["evals"][0]
    assert series["coverage"]["ratio"] == 0.9
    assert series["coverage"]["accepted"] is False
    assert series["failure"] is not None
    assert series["failure"]["removed"] == ["guard"]
    assert series["failure"]["cases"] == []


def test_accepted_dataset_removal_does_not_waive_custom_tag(tmp_path: Path) -> None:
    before = [_case(f"c{i}") for i in range(9)] + [_case("guard", tags=["critical"])]
    base, head = _paired(tmp_path, _run("base", before), _run("head", before[1:-1]))
    options = CompareOptions(
        gate_flips=["critical"], gate_rate=False, allow_dataset_change=True, min_coverage=0.9
    )
    series = compare_runs(_runs(base), _runs(head), options)["evals"][0]
    assert series["coverage"]["ratio"] == 0.8
    assert series["coverage"]["accepted"] is True
    assert series["failure"] is not None
    assert series["failure"]["removed"] == ["guard"]


@pytest.mark.parametrize("before", ["pass", "fail"])
def test_skipped_set_checks_fail_with_all_cases_comparable(tmp_path: Path, before: str) -> None:
    records = [_case("one")]
    checks = [{"name": name, "outcome": before} for name in ("zeta", "alpha")]
    skipped = [{"name": name, "outcome": "skip"} for name in ("zeta", "alpha")]
    base, head = _paired(
        tmp_path, _run("base", records, checks=checks), _run("head", records, checks=skipped)
    )
    result = compare_runs(
        _runs(base), _runs(head), CompareOptions(gate_flips="none", gate_rate=False)
    )
    series = result["evals"][0]
    assert series["coverage"]["ratio"] == 1
    assert series["failureCategories"] == ["coverage"]
    assert series["failure"] is not None
    assert series["failure"]["missingChecks"] == ["alpha", "zeta"]


def test_head_only_partial_series_fails_beside_comparison_and_missing_base(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    healthy_base = _run("base", [_case("one")])
    healthy_head = _run("head", [_case("one")])
    partial = _run("partial", [_case("p")], eval="new", size=4)
    base = _history(tmp_path / "base.jsonl", healthy_base)
    head = _history(tmp_path / "head.jsonl", healthy_head, partial)
    model = compare_runs(
        _runs(base), _runs(head), CompareOptions(gate_flips="none", gate_rate=False)
    )
    assert len(model["evals"]) == 1
    assert model["notCompared"][0]["headPartial"] == {"ran": 1, "size": 4}
    assert model["failed"] is True
    assert main(["compare", base, head, "--no-gate-rate", "--fail-on-regression"]) == 1
    assert "1 of 4 cases ran in head" in capsys.readouterr().err
    assert main(["compare", str(tmp_path / "missing"), head, "--allow-missing-base"]) == 1
    assert "1 of 4 cases ran in head" in capsys.readouterr().err


@pytest.mark.parametrize("stopped", ["signal", "tokenBudget"])
@pytest.mark.parametrize("comparable", [True, False])
def test_stopped_head_fails_with_or_without_comparable_cases(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], stopped: str, *, comparable: bool
) -> None:
    base, head = _paired(
        tmp_path,
        _run("base", [_case("one")]),
        _run("head", [_case("one", "pass" if comparable else "skip")], stopped=stopped),
    )
    result = compare_runs(
        _runs(base), _runs(head), CompareOptions(gate_flips="none", gate_rate=False)
    )
    series = result["evals"][0] if comparable else result["notCompared"][0]["comparison"]
    assert series["failure"] is not None
    assert series["failure"]["stoppedEarly"] is True
    assert (
        main(["compare", base, head, "--no-gate-rate", "--gate-flips=none", "--fail-on-regression"])
        == 1
    )
    assert stopped in capsys.readouterr().err


@pytest.mark.parametrize("copy", [False, True])
@pytest.mark.parametrize("gate", [False, True])
def test_same_run_id_is_refused_even_for_a_copy(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], *, copy: bool, gate: bool
) -> None:
    base = _history(tmp_path / "same.jsonl", _run("same", [_case("one")]))
    copy_path = tmp_path / "copy.jsonl"
    copy_path.write_bytes(Path(base).read_bytes())
    head = str(copy_path) if copy else base
    code = main(["compare", base, head, *(["--fail-on-regression"] if gate else [])])
    output = capsys.readouterr()
    assert code == 1
    assert "base and head chose the same run id same" in output.err
    assert "No regression" not in output.out


def test_unlabeled_duplicate_runs_need_an_explicit_empty_by(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    records = [_case("one")]
    base = _history(tmp_path / "base.jsonl", *[_run(f"b{i}", records, labels={}) for i in range(7)])
    head = _history(tmp_path / "head.jsonl", *[_run(f"h{i}", records, labels={}) for i in range(2)])
    assert main(["compare", base, head]) == 1
    error = capsys.readouterr().err
    assert "Give each run a label" in error
    assert "--by=" in error
    assert "more" in error
    assert main(["compare", base, head, "--by=", "--format=json"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["evals"][0]["base"]["runId"] == "b6"
    assert result["evals"][0]["head"]["runId"] == "h1"


@pytest.mark.parametrize("cost", [0, 1])
@pytest.mark.parametrize("gate", [False, True])
def test_cost_equal_to_limit_passes(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], cost: int, *, gate: bool
) -> None:
    records = [_case("one")]
    base, head = _paired(
        tmp_path, _run("base", records, cost=cost), _run("head", records, cost=cost)
    )
    assert _runs(head)[0]["cost"] == cost
    code = main(
        ["compare", base, head, f"--max-cost={cost}", *(["--fail-on-regression"] if gate else [])]
    )
    assert code == 0, capsys.readouterr().err


@pytest.mark.parametrize("gate", [False, True])
def test_zero_cost_mixed_with_missing_cost_is_unknown(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], *, gate: bool
) -> None:
    before = _case("one")
    after = {
        **before,
        "passes": 2,
        "trialUsage": [
            {"inputTokens": 1, "outputTokens": 1, "cost": 0},
            {"inputTokens": 1, "outputTokens": 1},
        ],
    }
    base, head = _paired(tmp_path, _run("base", [before], cost=0), _run("head", [after]))
    assert _runs(head)[0]["cost"] is None
    result = compare_runs(_runs(base), _runs(head), CompareOptions(max_cost=1))
    failure = result["evals"][0]["failure"]
    assert failure is not None
    assert failure["cost"]["actual"] is None
    code = main(
        ["compare", base, head, "--max-cost=1", *(["--fail-on-regression"] if gate else [])]
    )
    output = capsys.readouterr()
    assert code == 1
    assert "unknown" in output.err


def test_summary_usage_includes_a_skipped_trial_without_inventing_scorer_cost(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    before = [_case("one"), _case("two")]
    after = [
        {**_case("one"), "trialUsage": [{"inputTokens": 10, "outputTokens": 2, "cost": 0.01}]},
        {**_case("two", "skip"), "startedWithoutCompletion": True},
    ]
    summary = {
        "usage": {"inputTokens": 20, "outputTokens": 4, "cost": 0.02},
        "usageBy": {"scorers": {"inputTokens": 3, "outputTokens": 1}},
    }
    base, head = _paired(
        tmp_path, _run("base", before, cost=0), _run("head", after, summary=summary)
    )
    run = _runs(head)[0]
    assert run["tokens"] == {"input": 20, "output": 4}
    assert run["cost"] == 0.02
    assert run["scorerTokens"] == 4
    assert run["scorerCost"] is None
    assert main(["report", head, "--format=json"]) == 0
    reported = json.loads(capsys.readouterr().out)["evals"][0]["series"][0]["runs"][0]
    assert reported["tokens"] == {"input": 20, "output": 4}
    assert reported["cost"] == 0.02
    assert reported["scorerTokens"] == 4
    assert reported["scorerCost"] is None
    assert main(["compare", base, head, "--max-cost=1", "--format=json"]) == 0
    assert json.loads(capsys.readouterr().out)["evals"][0]["usage"]["cost USD"]["head"] == 0.02


def test_cost_ties_choose_run_id_within_each_eval_even_for_a_head_only_series(
    tmp_path: Path,
) -> None:
    records = [_case("one")]
    base = _history(tmp_path / "base.jsonl", _run("base", records))
    head = _history(
        tmp_path / "head.jsonl",
        _run("h10", records, cost=2),
        _run("h2", records, cost=7),
        _run("new10", records, eval="new", cost=3),
        _run("new2", records, eval="new", cost=8),
    )
    result = compare_runs(_runs(base), list(reversed(_runs(head))), CompareOptions(max_cost=1))
    paired = result["evals"][0]
    assert paired["head"]["runId"] == "h10"
    assert paired["failure"] is not None
    assert paired["failure"]["cost"]["actual"] == 2
    unmatched = result["notCompared"][0]
    assert unmatched["cost"]["runId"] == "new10"
    assert unmatched["cost"]["actual"] == 3
    assert result["failed"] is True
