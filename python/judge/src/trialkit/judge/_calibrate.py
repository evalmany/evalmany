"""Compare a judge's verdicts with labels from people."""

from __future__ import annotations

import inspect
import math
from collections.abc import Awaitable, Sequence
from dataclasses import dataclass
from typing import Any

from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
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
class Disagreement:
    case_id: str
    human: Label
    judge: Label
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
        case_result = results.get(item.eval_case.id)
        trial = case_result.trials[0] if case_result and case_result.trials else None
        score = trial.scores[0] if trial and trial.scores else None
        if score is None or item.eval_case.id in threw:
            message = (
                (score.reason if score and item.eval_case.id in threw else None)
                or (trial.error.message if trial and trial.error else None)
                or (case_result.reason if case_result else None)
                or "the judge gave no score"
            )
            errors.append(CalibrationError(item.eval_case.id, message))
            continue
        label: Any = score.passed
        if not isinstance(item.label, bool):
            label = score.data.get("label") if isinstance(score.data, dict) else None
        if not isinstance(item.label, bool) and not isinstance(label, str):
            errors.append(
                CalibrationError(
                    item.eval_case.id,
                    "the score has no data.label, but the human label is a string: "
                    f"{describe_value(item.label)}. Use a classifier judge for string labels",
                )
            )
            continue
        pairs.append(Disagreement(item.eval_case.id, item.label, label, score.reason))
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
    return CalibrationReport(
        n,
        agreed / n if n else math.nan,
        (n * agreed - chance) / denominator if denominator else math.nan,
        confusion,
        [pair for pair in pairs if pair.human != pair.judge],
        errors,
        run.summary.usage,
    )
