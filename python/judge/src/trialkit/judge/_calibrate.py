"""Compare a judge's verdicts with labels from people."""

from __future__ import annotations

import inspect
import math
from collections.abc import Awaitable, Sequence
from dataclasses import astuple, dataclass
from typing import Any

from trialkit.core import (
    CaseResult,
    Dataset,
    EvalCase,
    EvalDefinition,
    Interval,
    Score,
    Scorer,
    ScoreValue,
    Span,
    TokenUsage,
    TrialContext,
    run_eval,
    scorer,
    wilson,
)
from trialkit.core.jsontext import utf16_order
from trialkit.core.util import call_in_thread, describe_value

from ._judge import PromptSource, is_prompt_source

Label = bool | str


@dataclass(frozen=True, slots=True)
class LabeledOutput:
    eval_case: EvalCase[Any, Any]
    output: Any
    label: Label
    spans: Sequence[Span] | None = None


@dataclass(frozen=True, slots=True)
class CalibrationResult:
    """A case that the judge scored: the human label and the label of the judge."""

    case_id: str
    human: Label
    judge: Label


@dataclass(frozen=True, slots=True)
class Disagreement(CalibrationResult):
    """A scored case where the labels differ, with the reason of the judge when it has one."""

    reason: str | None = None


@dataclass(frozen=True, slots=True)
class CalibrationError:
    case_id: str
    message: str


@dataclass(frozen=True, slots=True)
class JudgeIdentity:
    """The judge that gave the verdicts, as each score records it in `data["judge"]`.

    `template` is `<id>@<version>`, `model` is the id of the model client, `prompt_hash` is the
    hash of the system prompt (it holds the rubric and the labels) and `settings_hash` is the hash
    of the settings. `prompt_source` is `override` when the caller replaced the text of the
    template (the `prompt` option of `metric_judge`), else `built-in`; a score that records none has
    `built-in`. The model that replied is not part of it: a provider may answer with a dated
    snapshot of the model that you asked for.
    """

    template: str
    model: str
    prompt_hash: str
    settings_hash: str
    prompt_source: PromptSource


@dataclass(frozen=True, slots=True)
class _Scored:
    """A case that the judge scored: the labels, and the judge that its verdict score records."""

    pair: Disagreement
    identity: JudgeIdentity | None


@dataclass(frozen=True, slots=True)
class CalibrationReport:
    """How well a judge agrees with people.

    `judge` is the judge that gave the `n` verdicts: compare it with `data["judge"]` of the scores
    of an eval to check that they come from the calibrated configuration. It is `None` when `n` is
    0, or when the scorer records no judge. (The `judge` of a result is a label, not this.)
    `agreement_interval` is the 95% Wilson interval of `agreement` over the `n` cases, so 6 of 6
    gives about 0.61 to 1. It is 0 to 1 when `n` is 0: no case was scored, so any rate is possible.
    """

    judge: JudgeIdentity | None
    n: int
    agreement: float
    agreement_interval: Interval
    kappa: float
    confusion: dict[str, dict[str, int]]
    results: list[CalibrationResult]
    disagreements: list[Disagreement]
    errors: list[CalibrationError]
    usage: TokenUsage


def _key(label: Label) -> str:
    return str(label).lower() if isinstance(label, bool) else label


async def calibrate(
    judge: Scorer[Any, Any, Any],
    labeled: Sequence[LabeledOutput],
    *,
    concurrency: int | float = 4,
    trial_timeout_ms: int = 120_000,
) -> CalibrationReport:
    outputs = {item.eval_case.id: item for item in labeled}
    threw: set[str] = set()

    @scorer(name=judge.name, version=judge.version)
    async def watched(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        try:
            result: ScoreValue | Awaitable[ScoreValue]
            if inspect.iscoroutinefunction(judge.score):
                result = judge.score(case, output, ctx)
            else:
                result = await call_in_thread(lambda: judge.score(case, output, ctx))
            return await result if inspect.isawaitable(result) else result
        except BaseException:
            threw.add(case.id)
            raise

    async def task(_input: Any, ctx: TrialContext) -> Any:
        item = outputs[ctx.case_id]
        if item.spans is not None:
            for span in item.spans:
                ctx.span(span)
        return item.output

    definition = EvalDefinition(
        name="calibration",
        dataset=Dataset(id="calibration", cases=[item.eval_case for item in labeled]),
        task=task,
        scorers=[watched],
    )
    run = await run_eval(definition, concurrency=concurrency, trial_timeout_ms=trial_timeout_ms)
    results = {result.case_id: result for result in run.cases}
    scored: list[_Scored] = []
    errors: list[CalibrationError] = []
    for item in labeled:
        compared = _compare(item, results.get(item.eval_case.id), threw=item.eval_case.id in threw)
        if isinstance(compared, CalibrationError):
            errors.append(compared)
        else:
            scored.append(compared)
    pairs = [entry.pair for entry in scored]
    n, agreement, interval, kappa, confusion = _agreement_stats(pairs)
    return CalibrationReport(
        judge=_shared_judge(scored),
        n=n,
        agreement=agreement,
        agreement_interval=interval,
        kappa=kappa,
        confusion=confusion,
        results=[CalibrationResult(pair.case_id, pair.human, pair.judge) for pair in pairs],
        disagreements=[pair for pair in pairs if pair.human != pair.judge],
        errors=errors,
        usage=run.summary.usage,
    )


def _compare(
    item: LabeledOutput, result: CaseResult | None, *, threw: bool
) -> _Scored | CalibrationError:
    """Puts the score of the judge next to the human label, with the judge that the score records.

    The verdict of a case is the first score of its first trial, and this is the one place that
    says so. A case where the judge gave no score, or threw, is an error.
    """
    trial = result.trials[0] if result and result.trials else None
    score = trial.scores[0] if trial and trial.scores else None
    if score is None or threw:
        message = (
            (score.reason if score and threw else None)
            or (trial.error.message if trial and trial.error else None)
            or (result.reason if result else None)
            or "the judge gave no score"
        )
        return CalibrationError(item.eval_case.id, message)
    label = _judge_label(score, item.label)
    if label is None:
        return CalibrationError(
            item.eval_case.id,
            "the score has no data.label, but the human label is a string: "
            f"{describe_value(item.label)}. Use a classifier judge for string labels",
        )
    pair = Disagreement(item.eval_case.id, item.label, label, score.reason)
    return _Scored(pair, _recorded_judge(score))


def _judge_label(score: Score, human: Label) -> Label | None:
    if isinstance(human, bool):
        return score.passed
    label = score.data.get("label") if isinstance(score.data, dict) else None
    return label if isinstance(label, str) else None


_JUDGE_KEYS = ("template", "model", "promptHash", "settingsHash", "promptSource")


def _recorded_judge(score: Score) -> JudgeIdentity | None:
    """What a score records about its judge in `data["judge"]`, or None."""
    data = score.data
    record = data.get("judge") if isinstance(data, dict) else None
    if not isinstance(record, dict):
        return None
    template, model, prompt_hash, settings_hash = (record.get(key) for key in _JUDGE_KEYS[:4])
    # A record without a source is one of a judge that has no override: `None` is not given too.
    prompt_source = record.get("promptSource")
    if prompt_source is None:
        prompt_source = "built-in"
    if (
        isinstance(template, str)
        and isinstance(model, str)
        and isinstance(prompt_hash, str)
        and isinstance(settings_hash, str)
        and is_prompt_source(prompt_source)
    ):
        return JudgeIdentity(template, model, prompt_hash, settings_hash, prompt_source)
    return None


def _shared_judge(verdicts: Sequence[_Scored]) -> JudgeIdentity | None:
    """The judge that gave all the verdicts, or None when no score records one.

    Raises `TypeError` when two verdicts come from different judges, or when only some of their
    scores record one: the calibration of a mix of judges is the calibration of none of them. The
    message names the first verdict that differs from the first one.
    """
    if not verdicts:
        return None
    first = verdicts[0]
    for other in verdicts[1:]:
        change = _first_change(first, other)
        if change is not None:
            raise TypeError(f"calibrate: the judge changed between cases: {change}")
    return first.identity


def _first_change(a: _Scored, b: _Scored) -> str | None:
    """The first difference between the judges of two verdicts, or None when there is none."""
    left, right = a.identity, b.identity

    def show(field: str, first: str, second: str) -> str:
        return (
            f"{field} is {first} for case {describe_value(a.pair.case_id)} "
            f"and {second} for case {describe_value(b.pair.case_id)}"
        )

    if left is None or right is None:
        if left is right:
            return None
        states = ("missing", "recorded") if left is None else ("recorded", "missing")
        return show("data.judge", *states)
    for key, left_value, right_value in zip(
        _JUDGE_KEYS, astuple(left), astuple(right), strict=True
    ):
        if left_value != right_value:
            return show(key, describe_value(left_value), describe_value(right_value))
    return None


def _agreement_stats(
    pairs: Sequence[Disagreement],
) -> tuple[int, float, Interval, float, dict[str, dict[str, int]]]:
    labels = sorted(
        {_key(pair.human) for pair in pairs} | {_key(pair.judge) for pair in pairs},
        key=utf16_order,
    )
    confusion = {row: dict.fromkeys(labels, 0) for row in labels}
    for pair in pairs:
        confusion[_key(pair.human)][_key(pair.judge)] += 1
    n = len(pairs)
    agreed = sum(_key(pair.human) == _key(pair.judge) for pair in pairs)
    chance = sum(
        sum(confusion[label].values()) * sum(confusion[row][label] for row in labels)
        for label in labels
    )
    denominator = n * n - chance
    return (
        n,
        agreed / n if n else math.nan,
        wilson(agreed, n),
        (n * agreed - chance) / denominator if denominator else math.nan,
        confusion,
    )
