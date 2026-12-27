"""Compare a judge's verdicts with labels from people."""

from __future__ import annotations

import inspect
import math
from collections.abc import Awaitable, Sequence
from dataclasses import astuple, dataclass
from typing import Any, cast

from evalmany.core import (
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
from evalmany.core.internal import call_in_thread, copy_input, utf16_order, whole_number
from evalmany.core.util import describe_value

from ._judge import PromptSource, is_prompt_source
from ._label_file import LabelFile, read_label_file
from ._snapshot import snapshot_spans

Label = bool | str

# The most calls for each output. The interval of `stability` narrows with the number of outputs,
# not with the repeats, so a larger count only multiplies the cost, and a mistyped one must not
# spend it.
MAX_REPEATS = 20


@dataclass(frozen=True, slots=True)
class LabeledOutput:
    """An output that a person labeled: a bool for a rubric, a class string for a classifier.

    `spans` replay through `ctx.span` before scoring; span-based metrics need them.
    """

    eval_case: EvalCase[Any, Any]
    output: Any
    label: Label
    spans: Sequence[Span] | None = None


@dataclass(frozen=True, slots=True)
class CalibrationResult:
    """A case that the judge scored: the human label and the label of the judge."""

    case_id: str
    human: Label
    judge_label: Label


@dataclass(frozen=True, slots=True)
class Disagreement(CalibrationResult):
    """A scored case where the labels differ, with the reason of the judge when it has one."""

    reason: str | None = None


@dataclass(frozen=True, slots=True)
class CalibrationError:
    """A case with no usable verdict: the judge raised, timed out or skipped, or gave no label.

    `message` says why.
    """

    case_id: str
    message: str


@dataclass(frozen=True, slots=True)
class UnstableCase:
    """A case whose judge calls gave more than one label: the labels in call order."""

    case_id: str
    human: Label
    judge_labels: list[Label]


@dataclass(frozen=True, slots=True)
class StabilityError(CalibrationError):
    """A case where a call after the first gave no verdict: it raised, timed out, skipped or gave
    an unusable score. `call` is its number, from 2. The calls before it gave verdicts."""

    call: int


@dataclass(frozen=True, slots=True)
class Stability:
    """How much the judge repeats itself on the same outputs.

    `n` is the number of cases where every one of the `repeats` calls gave a verdict, and `stable`
    the number of those where every call gave the same label. `rate` is `stable / n`, `math.nan`
    when `n` is 0. `interval` is the 95% Wilson interval of `rate` over the `n` cases, the
    statistic of `agreement_interval`: 0 to 1 when `n` is 0. Gate on `interval.low`. `unstable`
    lists the flips, in the order of `labeled`. `errors` lists the cases where a later call gave
    no verdict.
    """

    repeats: int
    n: int
    stable: int
    rate: float
    interval: Interval
    unstable: list[UnstableCase]
    errors: list[StabilityError]


@dataclass(frozen=True, slots=True)
class JudgeIdentity:
    """The judge that gave the verdicts, as each score records it in `data["judge"]`.

    `template` is `<id>@<version>`, `model` is the id of the model client, `prompt_hash` is the
    hash of the system prompt (it holds the rubric and the labels) and `settings_hash` is the hash
    of the settings. `prompt_source` is `override` when the caller replaced the text of the
    template (the `prompt` option of `metric_judge`), else `built-in`; a score that records none has
    `built-in`. Text-model identities use the requested client id, not the returned model snapshot:
    a provider may return a dated snapshot. Decision identities also compare `reply_model` and
    `questions_hash` (`replyModel` and `questionsHash` in `data["judge"]`).
    """

    template: str
    model: str
    prompt_hash: str
    settings_hash: str
    prompt_source: PromptSource
    questions_hash: str | None = None
    reply_model: str | None = None


@dataclass(frozen=True, slots=True)
class _Verdict:
    """One verdict of the judge: its label, and the judge that its score records."""

    label: Label
    identity: JudgeIdentity | None


@dataclass(frozen=True, slots=True)
class _Scored:
    """A case whose first call gave a verdict.

    `calls` holds the verdicts of the calls in order, the first one included, up to the first call
    that gave none. That call is `missing`.
    """

    pair: Disagreement
    calls: tuple[_Verdict, ...]
    missing: StabilityError | None
    flipped: bool
    unfound_quotes: int | None


@dataclass(frozen=True, slots=True)
class CalibrationReport:
    """How well a judge agrees with people.

    `judge` is the judge that gave the `n` verdicts: compare it with `data["judge"]` of the scores
    of an eval to check that they come from the calibrated configuration. It is `None` when `n` is
    0, or when the scorer records no judge. (The `judge` of a result is a label, not this.)
    `agreement_interval` is the 95% Wilson interval of `agreement` over the `n` cases, so 6 of 6
    gives about 0.61 to 1. It is 0 to 1 when `n` is 0: no case was scored, so any rate is possible.
    `kappa_interval` is the 95% interval of `kappa`: `agreement_interval` mapped through
    kappa = (agreement - chance) / (1 - chance), with the chance agreement of the labels that judge
    and human gave, and cut at -1. It takes the share of each label as fixed. A judge that passes
    every output has kappa 0 and an interval around 0, so gate on `kappa_interval.low` next to the
    agreement. It is -1 to 1 when `kappa` is not defined.
    `stability` is set only when `calibrate` ran with `repeats` above 1: the report above comes from
    the first call of each output, and `stability` tells how much the later calls agree with it.
    `order_flips` are the scored cases, in the order of `labeled`, whose first score has
    `data["orderConsistent"]` `False`: the two orders of a pairwise judge disagreed, so its `tie`
    records a disagreement, not equal responses. Position bias or a judge whose replies vary can
    cause it. It is empty for a judge that records no `orderConsistent`.
    `unfound_quotes` counts cited passages not found in their field on those first scores.
    It is `None` unless a match classifier gave a verdict.
    """

    judge: JudgeIdentity | None
    n: int
    agreement: float
    agreement_interval: Interval
    kappa: float
    kappa_interval: Interval
    confusion: dict[str, dict[str, int]]
    results: list[CalibrationResult]
    disagreements: list[Disagreement]
    order_flips: tuple[str, ...]
    errors: list[CalibrationError]
    usage: TokenUsage
    stability: Stability | None = None
    unfound_quotes: int | None = None


def _key(label: Label, *, mixed: bool = False) -> str:
    text = str(label).lower() if isinstance(label, bool) else label
    return f"{'boolean' if isinstance(label, bool) else 'string'}:{text}" if mixed else text


async def calibrate(
    judge: Scorer[Any, Any, Any],
    labeled: Sequence[LabeledOutput] | LabelFile,
    *,
    concurrency: int | float = 4,
    trial_timeout_ms: int = 120_000,
    repeats: int | float = 1,
) -> CalibrationReport:
    """Runs the judge on outputs that people labeled, and tells how well the two agree.

    All verdicts must have the same judge identity, or all omit it. A mix raises `TypeError`.
    Compare `template`, `model`, `promptHash`, `settingsHash`, `promptSource` and, for decisions,
    `replyModel` and `questionsHash` in `data["judge"]`.

    With `repeats` above 1 the judge scores each output that many times, and the report has a
    `stability` block. Everything else in the report comes from the first call, so the agreement
    interval does not count the same output twice. The judge check and `usage` cover every call.
    A call that gives no verdict ends the calls for its case: the judge is not called again for it.
    Raises `ValueError` before any call when `repeats` is not an integer from 1 to `MAX_REPEATS`
    (20); a whole `float` such as `3.0` counts as `3`.
    """
    count = whole_number(repeats)
    if count is None or not 1 <= count <= MAX_REPEATS:
        raise ValueError(
            f"repeats must be an integer from 1 to {MAX_REPEATS}, got {describe_value(repeats)}"
        )
    if isinstance(labeled, LabelFile):
        from_file = True
        labeled = [
            LabeledOutput(
                EvalCase(item.id, item.input),
                item.output,
                item.label,
                cast(Sequence[Span] | None, item.spans),
            )
            for item in read_label_file(labeled)
        ]
    else:
        from_file = False
    for item in labeled:
        if not isinstance(item.label, bool | str):
            raise TypeError(
                f"calibrate: case {describe_value(item.eval_case.id)} label "
                f"{describe_value(item.label)} must be a boolean or string; "
                "pass a human verdict or class label"
            )
    outputs = {item.eval_case.id: item for item in labeled}
    # The trial where the judge threw, by case.
    threw_at: dict[str, int] = {}
    # The cases where a call gave no verdict. A later call would cost tokens for a case that is
    # already an error, so the trial skips it before it calls the judge.
    halted: set[str] = set()

    @scorer(name=judge.name, version=judge.version)
    async def watched(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        if case.id in halted:
            ctx.skip("an earlier call of the judge gave no verdict")
        try:
            result: ScoreValue | Awaitable[ScoreValue]
            if inspect.iscoroutinefunction(judge.score):
                result = judge.score(case, output, ctx)
            else:
                result = await call_in_thread(lambda: judge.score(case, output, ctx))
            score = await result if inspect.isawaitable(result) else result
            if (
                isinstance(score, ScoreValue)
                and _judge_label(score, outputs[case.id].label) is None
            ):
                halted.add(case.id)
            return score
        except BaseException:
            threw_at[case.id] = ctx.trial
            halted.add(case.id)
            raise

    async def task(_input: Any, ctx: TrialContext) -> Any:
        item = outputs[ctx.case_id]
        if item.spans is not None:
            for span in snapshot_spans(item.spans, "calibrate"):
                ctx.span(span)
        return copy_input(item.output) if from_file else item.output

    definition = EvalDefinition(
        name="calibration",
        dataset=Dataset(id="calibration", cases=[item.eval_case for item in labeled]),
        task=task,
        scorers=[watched],
        # Every call runs: an early stop would end the repeats of a case whose verdict is decided.
        # An error ends the calls of its case (`error_retries` is 0).
        trials=count,
        early_stop=False,
    )
    run = await run_eval(definition, concurrency=concurrency, trial_timeout_ms=trial_timeout_ms)
    results = {result.case_id: result for result in run.cases}
    scored: list[_Scored] = []
    errors: list[CalibrationError] = []
    unfound_quotes: int | None = None
    for item in labeled:
        case_id = item.eval_case.id
        compared = _compare(item, results.get(case_id), threw_at.get(case_id), count)
        if isinstance(compared, CalibrationError):
            errors.append(compared)
        else:
            scored.append(compared)
            if compared.unfound_quotes is not None:
                unfound_quotes = (unfound_quotes or 0) + compared.unfound_quotes
    pairs = [entry.pair for entry in scored]
    n, agreement, interval, kappa, kappa_interval, confusion = _agreement_stats(pairs)
    return CalibrationReport(
        judge=_shared_judge(scored),
        n=n,
        agreement=agreement,
        agreement_interval=interval,
        kappa=kappa,
        kappa_interval=kappa_interval,
        confusion=confusion,
        results=[CalibrationResult(pair.case_id, pair.human, pair.judge_label) for pair in pairs],
        disagreements=[pair for pair in pairs if pair.human != pair.judge_label],
        order_flips=tuple(entry.pair.case_id for entry in scored if entry.flipped),
        unfound_quotes=unfound_quotes,
        errors=errors,
        usage=run.summary.usage,
        stability=_stability(scored, count) if count > 1 else None,
    )


def _compare(
    item: LabeledOutput, result: CaseResult | None, threw_at: int | None, repeats: int
) -> _Scored | CalibrationError:
    """Puts the scores of the judge next to the human label, with the judge that each records.

    The verdict of a case is the first score of its first trial, and this is the one place that
    says so. A case where the first call gave no score, or threw, is an error. A later call that
    gave none ends the verdicts of the case, and is its `missing` call.
    """
    case_id = item.eval_case.id
    first = _call(item, result, 1, threw_at)
    if isinstance(first, str):
        return CalibrationError(case_id, first)
    score, label = first
    calls = [_Verdict(label, _recorded_judge(score))]
    missing: StabilityError | None = None
    for call in range(2, repeats + 1):
        later = _call(item, result, call, threw_at)
        if isinstance(later, str):
            missing = StabilityError(case_id, later, call)
            break
        calls.append(_Verdict(later[1], _recorded_judge(later[0])))
    pair = Disagreement(case_id, item.label, label, score.reason)
    return _Scored(
        pair,
        tuple(calls),
        missing,
        _order_flipped(score),
        _unfound_quotes(score, calls[0].identity),
    )


def _unfound_quotes(score: Score, judge: JudgeIdentity | None) -> int | None:
    if judge is None or judge.template not in ("classifier-match@1", "classifier-matches@1"):
        return None
    matches = score.data.get("matches") if isinstance(score.data, dict) else None
    if not isinstance(matches, list):
        return None
    return sum(isinstance(match, dict) and match.get("found") is False for match in matches)


def _order_flipped(score: Score) -> bool:
    """Whether the score says that the two orders of a pairwise judge disagreed."""
    data = score.data
    return isinstance(data, dict) and data.get("orderConsistent") is False


def _call(
    item: LabeledOutput, result: CaseResult | None, call: int, threw_at: int | None
) -> tuple[Score, Label] | str:
    """The score and label of one call (the trial with that number), or why it gave no verdict."""
    trial = result.trials[call - 1] if result and len(result.trials) >= call else None
    score = trial.scores[0] if trial and trial.scores else None
    threw = threw_at == call
    if score is None or threw:
        return (
            (score.reason if score and threw else None)
            or (trial.error.message if trial and trial.error else None)
            or (result.reason if result else None)
            or "the judge gave no score"
        )
    label = _judge_label(score, item.label)
    if label is None:
        return (
            "the score has no data.label, but the human label is a string: "
            f"{describe_value(item.label)}. Use a classifier judge for string labels"
        )
    return score, label


def _stability(scored: Sequence[_Scored], repeats: int) -> Stability:
    """Of the cases where every call gave a verdict, the share where every call gave one label.

    The statistic of `agreement_interval`: `wilson` of core.
    """
    complete = [entry for entry in scored if entry.missing is None]
    unstable = [
        UnstableCase(entry.pair.case_id, entry.pair.human, [call.label for call in entry.calls])
        for entry in complete
        if any(call.label != entry.calls[0].label for call in entry.calls)
    ]
    n = len(complete)
    stable = n - len(unstable)
    return Stability(
        repeats=repeats,
        n=n,
        stable=stable,
        rate=stable / n if n else math.nan,
        interval=wilson(stable, n),
        unstable=unstable,
        errors=[entry.missing for entry in scored if entry.missing is not None],
    )


def _judge_label(score: Score | ScoreValue, human: Label) -> Label | None:
    if isinstance(human, bool):
        return score.passed
    label = score.data.get("label") if isinstance(score.data, dict) else None
    return label if isinstance(label, str) else None


_JUDGE_KEYS = (
    "template",
    "model",
    "promptHash",
    "settingsHash",
    "promptSource",
    "questionsHash",
    "replyModel",
)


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
        questions_hash = record.get("questionsHash")
        reply_model = record.get("replyModel") if "questionsHash" in record else None
        if "questionsHash" in record and (
            not isinstance(questions_hash, str) or not isinstance(reply_model, str)
        ):
            return None
        return JudgeIdentity(
            template, model, prompt_hash, settings_hash, prompt_source, questions_hash, reply_model
        )
    return None


@dataclass(frozen=True, slots=True)
class _Located:
    """A verdict with the case and the call that gave it."""

    case_id: str
    call: int
    identity: JudgeIdentity | None


def _shared_judge(scored: Sequence[_Scored]) -> JudgeIdentity | None:
    """The judge that gave all the verdicts, or None when no score records one.

    Raises `TypeError` when two verdicts come from different judges, or when only some of their
    scores record one: the calibration of a mix of judges is the calibration of none of them. The
    verdicts run in the order of `labeled`, and the calls of a case in call order. The message
    names the first verdict that differs from the first one.
    """
    first: _Located | None = None
    for entry in scored:
        for index, verdict in enumerate(entry.calls, start=1):
            other = _Located(entry.pair.case_id, index, verdict.identity)
            if first is None:
                first = other
                continue
            change = _first_change(first, other)
            if change is not None:
                between = "cases" if other.call == 1 else "calls"
                raise TypeError(f"calibrate: the judge changed between {between}: {change}")
    return None if first is None else first.identity


def _first_change(a: _Located, b: _Located) -> str | None:
    """The first difference between the judges of two verdicts, or None when there is none."""
    left, right = a.identity, b.identity

    def where(verdict: _Located) -> str:
        # A first call is named by its case, a later call also by its number.
        call = f" call {verdict.call}" if verdict.call > 1 else ""
        return f"case {describe_value(verdict.case_id)}{call}"

    def show(field: str, first: str, second: str) -> str:
        return f"{field} is {first} for {where(a)} and {second} for {where(b)}"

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
) -> tuple[int, float, Interval, float, Interval, dict[str, dict[str, int]]]:
    """Agreement, its interval, Cohen's kappa, its interval and the confusion matrix.

    With `chance` the sum over the labels of (cases the human gave it) x (cases the judge gave it),
    kappa is (n x agreed - chance) / (n^2 - chance), and each end of the Wilson interval of the
    agreement goes through the same map, (n^2 x end - chance) / (n^2 - chance), cut at -1.
    """
    mixed = any(isinstance(pair.human, bool) for pair in pairs) and any(
        isinstance(pair.human, str) for pair in pairs
    )
    labels = sorted(
        {_key(pair.human, mixed=mixed) for pair in pairs}
        | {_key(pair.judge_label, mixed=mixed) for pair in pairs},
        key=utf16_order,
    )
    confusion = {row: dict.fromkeys(labels, 0) for row in labels}
    for pair in pairs:
        confusion[_key(pair.human, mixed=mixed)][_key(pair.judge_label, mixed=mixed)] += 1
    n = len(pairs)
    agreed = sum(pair.human == pair.judge_label for pair in pairs)
    chance = sum(
        sum(confusion[label].values()) * sum(confusion[row][label] for row in labels)
        for label in labels
    )
    denominator = n * n - chance
    interval = wilson(agreed, n)
    if denominator:
        kappa = (n * agreed - chance) / denominator
        kappa_interval = Interval(
            max(-1.0, (n * n * interval.low - chance) / denominator),
            (n * n * interval.high - chance) / denominator,
        )
    else:
        kappa, kappa_interval = math.nan, Interval(-1.0, 1.0)
    return (n, agreed / n if n else math.nan, interval, kappa, kappa_interval, confusion)
