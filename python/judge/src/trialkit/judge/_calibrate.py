"""Compare a judge's verdicts with labels from people."""

from __future__ import annotations

import inspect
import math
from collections.abc import Awaitable, Sequence
from dataclasses import dataclass
from typing import Any

from trialkit.core import (
    CaseResult,
    Dataset,
    EvalCase,
    EvalDefinition,
    Score,
    Scorer,
    ScoreValue,
    Span,
    TokenUsage,
    TrialContext,
    run_eval,
    scorer,
)
from trialkit.core.jsontext import utf16_order
from trialkit.core.util import call_in_thread, describe_value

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
class CalibrationReport:
    n: int
    agreement: float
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
    pairs: list[Disagreement] = []
    errors: list[CalibrationError] = []
    for item in labeled:
        compared = _compare(item, results.get(item.eval_case.id), threw=item.eval_case.id in threw)
        if isinstance(compared, CalibrationError):
            errors.append(compared)
        else:
            pairs.append(compared)
    n, agreement, kappa, confusion = _agreement_stats(pairs)
    return CalibrationReport(
        n=n,
        agreement=agreement,
        kappa=kappa,
        confusion=confusion,
        results=[CalibrationResult(pair.case_id, pair.human, pair.judge) for pair in pairs],
        disagreements=[pair for pair in pairs if pair.human != pair.judge],
        errors=errors,
        usage=run.summary.usage,
    )


def _compare(
    item: LabeledOutput, result: CaseResult | None, *, threw: bool
) -> Disagreement | CalibrationError:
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
    return Disagreement(item.eval_case.id, item.label, label, score.reason)


def _judge_label(score: Score, human: Label) -> Label | None:
    if isinstance(human, bool):
        return score.passed
    label = score.data.get("label") if isinstance(score.data, dict) else None
    return label if isinstance(label, str) else None


def _agreement_stats(
    pairs: Sequence[Disagreement],
) -> tuple[int, float, float, dict[str, dict[str, int]]]:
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
        (n * agreed - chance) / denominator if denominator else math.nan,
        confusion,
    )
