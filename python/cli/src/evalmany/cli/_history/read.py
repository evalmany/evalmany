"""Reads the runs of JSON Lines files for the reports, as the TypeScript command line does
(`read/history.ts`): the same runs, the same numbers and the same warnings.

`read_runs` of core finds and reads the files. This module builds one `HistoryRun` for each run
from the projection validated during the read.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, cast

from evalmany.cli._history.case_evidence import InvalidCaseEvidence, validate_case_evidence
from evalmany.cli._history.decode import (
    CHECK_OUTCOMES,
    JUDGE_FIELDS,
    CaseCompletedEvent,
    CaseStartedEvent,
    CheckCompletedEvent,
    CompletedEvent,
    DecodedEvent,
    DecodedUsage,
    StartedEvent,
    TrialEvent,
    TrialScore,
    projected_files,
)
from evalmany.cli._history.types import (
    CASE_OUTCOMES,
    CaseRecord,
    CheckRecord,
    History,
    HistoryFile,
    HistoryRun,
    PairwiseCase,
    RecordedError,
    ScorerRecord,
    Tokens,
)
from evalmany.cli._model._counts import add_counts, in_context, safe_count, sum_counts
from evalmany.cli._model.pairwise import pairwise_summary
from evalmany.cli._rates import estimates, stops_early
from evalmany.cli._util import names_order
from evalmany.core import ReadProblem, ReadRun
from evalmany.core.internal import js_number, json_text, validate_spans

# Per file, the invalid lines that get their own warning; one more warning counts the rest.
_MAX_LINE_WARNINGS = 3


@dataclass(slots=True)
class _Pairwise:
    name: str
    version: str
    cases: dict[str, PairwiseCase] = field(default_factory=dict)


@dataclass(slots=True)
class _Metric:
    """The values of one metric, and the case id of each value."""

    values: list[float] = field(default_factory=list)
    case_ids: list[str] = field(default_factory=list)


@dataclass(slots=True)
class _Builder:
    """What the events of one run add up to, until `RunCompleted`."""

    # The tags from `CaseStarted`, per case id.
    tags: dict[str, list[str]] = field(default_factory=dict)
    cases: list[CaseRecord] = field(default_factory=list)
    checks: list[CheckRecord] = field(default_factory=list)
    completion: CompletedEvent | None = None
    trials: int = 0
    duration_ms: float = 0
    tokens: Tokens | None = None
    started_trials: int = 0
    cost: float = 0
    missing_cost: bool = False
    missing_cached: bool = False
    missing_reasoning: bool = False
    scorer_tokens: int = 0
    scorer_cost: float = 0
    scorer_seen: bool = False
    missing_scorer_cost: bool = False
    missing_scorer: bool = False
    metrics: dict[str, _Metric] = field(default_factory=dict)
    scores: dict[str, dict[str, list[float]]] = field(default_factory=dict)
    scorers: dict[str, ScorerRecord] = field(default_factory=dict)
    pairwise: dict[tuple[str, str], _Pairwise] | None = None
    trial_errors: dict[str, RecordedError] = field(default_factory=dict)


def read_history(paths: Sequence[str]) -> History:
    """Reads the runs from JSON Lines files: each path that is a file, and the `.jsonl` files under
    each directory, recursively. It skips invalid lines and files with a warning. A run that is in
    two files (a copy) is read from the first file only. A path that does not exist raises."""
    return _load_history(paths, "report")


def read_replay_history(path: str) -> History:
    return _load_history([path], "replay")


def read_comparison_history(paths: Sequence[str]) -> History:
    """Read histories for a gate. Malformed sample or case evidence raises `ValueError` instead of
    skipping the run."""
    return _load_history(paths, "compare")


def _load_history(paths: Sequence[str], mode: Literal["report", "replay", "compare"]) -> History:
    warnings: list[str] = []
    runs: list[HistoryRun] = []
    files: list[HistoryFile] = []
    replay = mode == "replay"
    for found, projected in projected_files(list(paths), reject_invalid_sample=mode == "compare"):
        if replay and found.problems:
            raise ValueError("eval recording contains unreadable files or invalid records")
        warnings.extend(_file_warnings(found.file, found.problems))
        before = len(runs)
        for run in found.runs:
            warnings.extend(
                f"{found.file}: run {run.run_id}: {warning}; spans omitted"
                for warning in _evidence_warnings(run)
            )
            with in_context(f"{found.file}: run {run.run_id}"):
                history = _read_run(run, found.file, warnings, projected, mode=mode)
                if history is not None:
                    runs.append(history)
        status = "unusable" if found.runs and len(runs) == before else found.status
        item: HistoryFile = {"file": found.file, "status": status}
        if mode == "compare" and found.unread_tail is not None:
            item["unreadTail"] = found.unread_tail
        files.append(item)
    return {"runs": runs, "warnings": warnings, "files": files}


def _evidence_warnings(run: ReadRun) -> list[str]:
    warnings: list[str] = []
    for event in run.events:
        if event["type"] != "TrialCompleted" or "spans" not in event:
            continue
        case_id, trial = event.get("caseId"), event.get("trial")
        if (
            isinstance(case_id, str)
            and safe_count(trial)
            and valid_spans(event.get("spans")) is None
        ):
            warnings.append(f"invalid spans in case {json_text(case_id)} trial {js_number(trial)}")
    return warnings


def valid_spans(value: object) -> tuple[Any, ...] | None:
    """The spans when they are valid, or `None`."""
    try:
        return validate_spans(value, "spans")
    except Exception:
        return None


def _file_warnings(file: str, problems: Sequence[ReadProblem]) -> list[str]:
    """One warning for each problem of the file. The invalid lines get a warning each, up to a
    limit."""
    warnings: list[str] = []
    lines = 0
    for problem in problems:
        if problem.line is None:
            warnings.append(f"{file}: {problem.reason}; skipped")
            continue
        lines += 1
        if lines <= _MAX_LINE_WARNINGS:
            warnings.append(f"{file}: line {problem.line}: {problem.reason}; skipped")
    if lines > _MAX_LINE_WARNINGS:
        warnings.append(f"{file}: {lines - _MAX_LINE_WARNINGS} more invalid lines; skipped")
    return warnings


def _read_run(
    run: ReadRun,
    file: str,
    warnings: list[str],
    projected: dict[int, DecodedEvent],
    *,
    mode: Literal["report", "replay", "compare"],
) -> HistoryRun | None:
    first = run.events[0]
    builder = _Builder()
    for event in run.events:
        if event is first:
            continue
        if event["type"] == "TrialStarted":
            builder.started_trials += 1
        decoded = projected.get(id(event))
        if decoded is not None:
            _add_event(builder, decoded)
    started = projected[id(first)]
    assert isinstance(started, StartedEvent)
    try:
        validate_case_evidence(run.run_id, builder.cases, started.sample)
    except InvalidCaseEvidence as error:
        if mode != "report":
            raise
        warnings.append(f"{file}: {error}; skipped")
        return None
    checks = {item["name"]: item for item in builder.checks}
    if len(checks) != len(builder.checks):
        if mode == "replay":
            raise ValueError("eval recording contains duplicate set-check results")
        warnings.append(f"{file}: run {run.run_id}: duplicate set check name; last result kept")
        builder.checks = list(checks.values())
    history = _build_run(started, builder, file)
    if mode == "compare" and builder.completion is not None:
        _record_missing_evidence(history, builder.completion.summary)
    return history


def _record_missing_evidence(history: HistoryRun, summary: Mapping[str, object]) -> None:
    if "cases" in summary and not _matching_counts(summary["cases"], history["outcomes"]):
        history["missingEvidence"] = "cases"
    elif "checks" in summary:
        counts = dict.fromkeys(CHECK_OUTCOMES, 0)
        for check in history["checks"]:
            counts[check["outcome"]] += 1
        if not _matching_counts(summary["checks"], counts):
            history["missingEvidence"] = "checks"


def _matching_counts(recorded: object, actual: Mapping[str, int]) -> bool:
    if not isinstance(recorded, dict):
        return False
    for key, value in recorded.items():
        if key not in actual and (isinstance(value, bool) or value != 0):
            return False
    for name, count in actual.items():
        value = recorded.get(name, 0)
        if isinstance(value, bool) or value != count:
            return False
    return True


def _add_event(run: _Builder, event: DecodedEvent) -> None:
    if isinstance(event, CaseStartedEvent):
        run.tags[event.case_id] = event.tags
        run.trial_errors.pop(event.case_id, None)
    elif isinstance(event, CaseCompletedEvent):
        case_id = event.record["caseId"]
        tags = run.tags[case_id] if case_id in run.tags else event.record.get("tags", [])
        record = cast("CaseRecord", {**event.record, "tags": tags})
        error = run.trial_errors.get(record["caseId"])
        if record["outcome"] == "error" and error is not None:
            record["error"] = error
        run.cases.append(record)
    elif isinstance(event, CheckCompletedEvent):
        run.checks.append(cast("CheckRecord", event.record))
    elif isinstance(event, TrialEvent):
        _add_trial(run, event)
    elif isinstance(event, CompletedEvent):
        run.completion = event


def _add_trial(run: _Builder, event: TrialEvent) -> None:
    if event.error_detail is not None:
        run.trial_errors.setdefault(event.case_id, event.error_detail)
    run.trials += 1
    run.duration_ms += event.duration_ms
    _add_trial_usage(run, event.usage, event.scorer_usage)
    for name, value in (event.metrics or {}).items():
        metric = run.metrics.setdefault(name, _Metric())
        metric.values.append(value)
        metric.case_ids.append(event.case_id)
    for score in event.scores:
        run.scores.setdefault(score.name, {}).setdefault(score.version, []).append(score.value)
        _add_pairwise(run, event.case_id, score)
        _add_scorer(run, score)


def _add_pairwise(run: _Builder, case_id: str, score: TrialScore) -> None:
    """Counts only recognized preference verdicts; missing order metadata stays unknown."""
    label = score.label
    if label not in ("candidate", "baseline", "tie"):
        return
    if run.pairwise is None:
        run.pairwise = {}
    scorer = run.pairwise.setdefault(
        (score.name, score.version), _Pairwise(score.name, score.version)
    )
    item = scorer.cases.get(case_id)
    if item is None:
        item = {
            "caseId": case_id,
            "candidate": 0,
            "baseline": 0,
            "tie": 0,
            "orderFlips": 0,
            "orderReported": 0,
            "agreedNotWorse": 0,
        }
        scorer.cases[case_id] = item
    counts = cast("dict[str, Any]", item)
    counts[label] += 1
    if score.order_consistent is not None:
        counts["orderReported"] += 1
        if score.order_consistent and label != "baseline":
            counts["agreedNotWorse"] += 1
        if not score.order_consistent:
            counts["orderFlips"] += 1


def _add_trial_usage(
    run: _Builder, usage: DecodedUsage | None, scorer_usage: DecodedUsage | None
) -> None:
    """Accumulates the values from a trial without treating a missing cost as zero."""
    if usage is not None:
        previous = run.tokens or {"input": 0, "output": 0}
        tokens: Tokens = {
            "input": add_counts("input tokens", previous["input"], usage.input),
            "output": add_counts("output tokens", previous["output"], usage.output),
        }
        if usage.cached is not None:
            tokens["cached"] = add_counts("cached tokens", previous.get("cached", 0), usage.cached)
        if usage.reasoning is not None:
            tokens["reasoning"] = add_counts(
                "reasoning tokens", previous.get("reasoning", 0), usage.reasoning
            )
        run.tokens = tokens
    if usage is None or usage.cached is None:
        run.missing_cached = True
    if usage is None or usage.reasoning is None:
        run.missing_reasoning = True
    if usage is None or usage.cost is None:
        run.missing_cost = True
    else:
        run.cost += usage.cost
    _add_scorer_usage(run, scorer_usage)


def _add_scorer_usage(run: _Builder, usage: DecodedUsage | None) -> None:
    if usage is None:
        run.missing_scorer = True
        return
    run.scorer_seen = True
    run.scorer_tokens = add_counts("scorer tokens", run.scorer_tokens, usage.input, usage.output)
    if usage.cost is None:
        run.missing_scorer_cost = True
    else:
        run.scorer_cost += usage.cost


def _add_scorer(run: _Builder, score: TrialScore) -> None:
    """Remembers the version of the scorer and the judge fields of the score, once each."""
    scorer = run.scorers.get(score.name)
    if scorer is None:
        scorer = {
            "name": score.name,
            "versions": [],
            "judge": {"template": [], "model": [], "promptHash": []},
        }
        run.scorers[score.name] = scorer
    if score.version not in scorer["versions"]:
        scorer["versions"].append(score.version)
    judge = cast("dict[str, list[str]]", scorer["judge"])
    for name in JUDGE_FIELDS:
        value = score.judge.get(name)
        if value is None:
            continue
        values = judge.setdefault(name, [])
        if value not in values:
            values.append(value)


def _build_run(started: StartedEvent, builder: _Builder, file: str) -> HistoryRun:
    cases = builder.cases
    completion = builder.completion
    case_rate, trial_rate = estimates(cases, trial_interval=not stops_early(started.policy))
    run: dict[str, Any] = {
        "runId": started.run_id,
        "evalName": started.eval_name,
        "time": started.time,
        "labels": started.labels,
    }
    if started.config is not None:
        run["config"] = started.config
    if started.config_hash is not None:
        run["configHash"] = started.config_hash
    run["dataset"] = started.dataset
    if started.sample is not None:
        run["sample"] = started.sample
    run["policy"] = started.policy
    run["completed"] = completion is not None
    run["ok"] = completion.ok if completion is not None else None
    if completion is not None and completion.stopped_by is not None:
        run["stoppedBy"] = completion.stopped_by
    if completion is not None and completion.error_class is not None:
        run["errorClass"] = completion.error_class
    run["file"] = file
    run["cases"] = cases
    run["checks"] = builder.checks
    run["outcomes"] = _count_outcomes(cases)
    run["casePassRate"] = case_rate
    run["trialPassRate"] = trial_rate
    run["errors"] = sum_counts("errors", (record["errors"] for record in cases))
    run["trials"] = builder.trials
    run.update(_run_usage(builder))
    run["metrics"] = {name: metric.values for name, metric in builder.metrics.items()}
    if builder.metrics:
        run["metricCaseIds"] = {name: metric.case_ids for name, metric in builder.metrics.items()}
    run["meanTrialMs"] = None if builder.trials == 0 else builder.duration_ms / builder.trials
    run["scores"] = builder.scores
    if builder.pairwise is not None:
        summaries = [
            pairwise_summary(item.name, item.version, list(item.cases.values()))
            for item in builder.pairwise.values()
        ]
        summaries.sort(key=lambda item: (names_order(item["name"]), names_order(item["version"])))
        run["pairwise"] = summaries
    scorers = [_sorted_scorer(scorer) for scorer in builder.scorers.values()]
    scorers.sort(key=lambda scorer: names_order(scorer["name"]))
    run["scorers"] = scorers
    return cast("HistoryRun", run)


def _run_usage(builder: _Builder) -> dict[str, Any]:
    """Usage of a run, including summary usage from trials that skipped."""
    completion = builder.completion
    recorded = completion.usage if completion else None
    scorer = completion.scorer_usage if completion else None
    complete_trials = builder.started_trials <= builder.trials
    complete_cost = builder.trials > 0 and complete_trials and not builder.missing_cost
    scorer_complete = complete_trials and builder.scorer_seen and not builder.missing_scorer
    scorer_tokens: int | None = None
    if scorer is not None:
        scorer_tokens = add_counts("scorer tokens", scorer.input, scorer.output)
    elif scorer_complete:
        scorer_tokens = builder.scorer_tokens
    scorer_cost: float | None = None
    if scorer is not None:
        scorer_cost = scorer.cost
    elif scorer_complete and not builder.missing_scorer_cost:
        scorer_cost = builder.scorer_cost
    cost: float | None = None
    if recorded is not None:
        cost = recorded.cost
    elif complete_cost:
        cost = builder.cost
    return {
        "tokens": _run_tokens(builder, complete_trials=complete_trials),
        "cost": cost,
        "scorerTokens": scorer_tokens,
        "scorerCost": scorer_cost,
    }


def _run_tokens(builder: _Builder, *, complete_trials: bool) -> Tokens | None:
    recorded = builder.completion.usage if builder.completion else None
    has_recorded = recorded is not None and (
        builder.tokens is not None
        or bool(recorded.input)
        or bool(recorded.output)
        or recorded.cached is not None
        or recorded.reasoning is not None
    )
    if has_recorded:
        assert recorded is not None
        raw = (recorded.input, recorded.output, recorded.cached, recorded.reasoning)
    elif builder.tokens is not None:
        tokens = builder.tokens
        raw = (tokens["input"], tokens["output"], tokens.get("cached"), tokens.get("reasoning"))
    else:
        return None
    result: Tokens = {"input": raw[0], "output": raw[1]}
    if (has_recorded or (complete_trials and not builder.missing_cached)) and raw[2] is not None:
        result["cached"] = raw[2]
    if (has_recorded or (complete_trials and not builder.missing_reasoning)) and raw[3] is not None:
        result["reasoning"] = raw[3]
    return result


def _count_outcomes(cases: Sequence[CaseRecord]) -> dict[str, int]:
    outcomes: dict[str, int] = dict.fromkeys(CASE_OUTCOMES, 0)
    for record in cases:
        outcomes[record["outcome"]] += 1
    return outcomes


def _sorted_scorer(scorer: ScorerRecord) -> ScorerRecord:
    judge = scorer["judge"]
    values: dict[str, list[str]] = {
        "template": sorted(judge["template"], key=names_order),
        "model": sorted(judge["model"], key=names_order),
        "promptHash": sorted(judge["promptHash"], key=names_order),
    }
    if "settingsHash" in judge:
        values["settingsHash"] = sorted(judge["settingsHash"], key=names_order)
    for optional in ("promptSource", "replyModel"):
        if optional in judge:
            values[optional] = sorted(judge[optional], key=names_order)
    return cast(
        "ScorerRecord",
        {
            "name": scorer["name"],
            "versions": sorted(scorer["versions"], key=names_order),
            "judge": values,
        },
    )
