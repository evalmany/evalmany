"""A scorer for provider-neutral bounded decision questions."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import Any, Literal, NamedTuple, NotRequired, TypedDict, cast

from trialkit.core import (
    DecisionAnswer,
    DecisionClient,
    DecisionQuestion,
    EvalCase,
    Scorer,
    ScoreValue,
    Span,
    TrialContext,
    scorer,
)
from trialkit.core.adapter import misuse
from trialkit.core.internal import finite_number, utf16_order
from trialkit.core.util import canonical_json, describe_value, sha256_hex, trim_text

from ._decision_run import _probability, ask_decisions, confidence_of, decision_client_of
from ._text import check_well_formed


class YesNoDecision(TypedDict):
    """A yes/no requirement. `weight` is positive and finite; default: 1."""

    kind: Literal["yesNo"]
    text: str
    weight: NotRequired[float]


class ScoreDecision(TypedDict):
    """Score levels run from worst to best. `weight` is positive and finite; default: 1."""

    kind: Literal["score"]
    text: str
    levels: Sequence[str]
    weight: NotRequired[float]


class ChoiceDecision(TypedDict):
    """Map labels to credits in [0, 1]; `None` excludes a label from scoring.

    `weight` is positive and finite; default: 1.
    """

    kind: Literal["choice"]
    text: str
    options: Mapping[str, float | None]
    weight: NotRequired[float]


DecisionJudgeQuestion = YesNoDecision | ScoreDecision | ChoiceDecision


def _nonblank(value: object, option: str) -> None:
    if not isinstance(value, str) or not trim_text(value):
        raise TypeError(
            f"decision_judge: {option} must be a nonblank string, got {describe_value(value)}"
        )
    check_well_formed(f"decision_judge: {option}", value)


def _choice_options(options: object, where: str) -> dict[str, float | None]:
    entries = (
        [(label, credit) for label, credit in options.items()]
        if isinstance(options, Mapping)
        else None
    )
    if entries is not None and len(entries) >= 2:
        checked: dict[str, float | None] = {}
        for label, credit in entries:
            if (
                not isinstance(label, str)
                or not trim_text(label)
                or (credit is not None and not _probability(credit))
                or label in checked
            ):
                break
            checked[label] = credit
        else:
            for label in checked:
                check_well_formed(f"decision_judge: {where}.options", label)
            return {label: checked[label] for label in sorted(checked, key=utf16_order)}
    shown = describe_value(entries if entries is not None else options)
    raise TypeError(
        f"decision_judge: {where}.options must map at least 2 distinct nonblank labels "
        f"to credits in [0, 1] or null, got {shown}"
    )


def _questions(raw: Sequence[DecisionJudgeQuestion]) -> list[dict[str, Any]]:
    questions: Sequence[DecisionJudgeQuestion] = ()
    if isinstance(raw, list):
        questions = list.copy(raw)
    elif isinstance(raw, tuple):
        questions = tuple.__getitem__(raw, slice(None))
    if not questions:
        raise TypeError(
            f"decision_judge: questions must be a nonempty array, got {describe_value(raw)}"
        )
    result: list[dict[str, Any]] = []
    for index, question in enumerate(questions):
        where = f"questions[{index}]"
        if not isinstance(question, dict):
            raise TypeError(
                f"decision_judge: {where} must be an object, got {describe_value(question)}"
            )
        kind = question.get("kind")
        allowed = {
            "yesNo": {"kind", "text", "weight"},
            "score": {"kind", "text", "weight", "levels"},
            "choice": {"kind", "text", "weight", "options"},
        }
        if not isinstance(kind, str) or kind not in allowed:
            raise TypeError(
                f"decision_judge: {where}.kind must be yesNo, score or choice, got "
                f"{describe_value(kind)}"
            )
        unknown = next((key for key in question if key not in allowed[kind]), None)
        if unknown is not None:
            raise TypeError(f"decision_judge: {where}: {describe_value(unknown)} is not an option")
        text = question.get("text")
        _nonblank(text, f"{where}.text")
        weight = question.get("weight", 1)
        if not finite_number(weight) or weight <= 0:
            raise TypeError(
                f"decision_judge: {where}.weight must be positive and finite, got "
                f"{describe_value(weight)}"
            )
        item: dict[str, Any] = {
            "kind": kind,
            "text": text,
            "name": f"q{index + 1}",
            "weight": weight,
        }
        if kind == "score":
            levels = question.get("levels")
            if (
                not isinstance(levels, list | tuple)
                or not 2 <= len(levels) <= 10
                or any(not isinstance(x, str) or not trim_text(x) for x in levels)
                or len(set(levels)) != len(levels)
            ):
                raise TypeError(
                    f"decision_judge: {where}.levels must have 2 to 10 distinct nonblank "
                    f"strings, got {describe_value(levels)}"
                )
            for level_index, level in enumerate(levels):
                check_well_formed(f"decision_judge: {where}.levels[{level_index}]", level)
            item["levels"] = list(levels)
        if kind == "choice":
            item["options"] = _choice_options(question.get("options"), where)
        result.append(item)
    return result


def _request_questions(questions: list[dict[str, Any]]) -> list[DecisionQuestion]:
    result: list[DecisionQuestion] = []
    for q in questions:
        item = {"kind": q["kind"], "name": q["name"], "text": q["text"]}
        if q["kind"] == "score":
            item["levels"] = list(q["levels"])
        if q["kind"] == "choice":
            item["options"] = list(q["options"])
        result.append(cast(DecisionQuestion, item))
    return result


def _breakdown(q: dict[str, Any], answer: DecisionAnswer, *, strict: bool) -> dict[str, Any]:
    kind = answer["kind"]
    confidence = confidence_of(answer)
    if answer["kind"] == "yesNo":
        p = answer["probability"]
        value: float | None = p
        probabilities: Any = {"yes": p, "no": 1 - p}
        # Strict mode accepts yes at probability 0.5, including a tie.
        passed: bool | None = p >= 0.5
    elif answer["kind"] == "score":
        ps = answer["probabilities"]
        probabilities = ps
        total = 0.0
        for index, p in enumerate(ps):
            total += index * p
        value = min(1.0, total / (len(ps) - 1))
        top = max(ps)
        # Strict mode uses the modal level; ties keep the first (lowest-index) level.
        passed = ps.index(top) == len(ps) - 1
    else:
        probabilities = answer["probabilities"]
        excluded = mass = credited = 0.0
        best = -1.0
        best_credit = 0.0
        for label, credit in q["options"].items():
            p = probabilities[label]
            if credit is None:
                excluded += p
            else:
                mass += p
                credited += p * credit
                # Strict mode uses the modal applicable label.
                # Ties keep the first UTF-16-sorted label.
                if p > best:
                    best, best_credit = p, credit
        # At least half the mass on excluded labels makes the question not applicable.
        # Otherwise renormalize over applicable labels.
        value = None if excluded >= 0.5 else credited / mass
        passed = None if value is None else best_credit == 1
    result = {
        "name": q["name"],
        "text": q["text"],
        "kind": kind,
        "weight": q["weight"],
        "value": value,
        "applicable": value is not None,
        "probabilities": probabilities,
        "confidence": confidence,
    }
    if strict:
        result["passed"] = passed
    return result


class _CheckedRows(NamedTuple):
    rows: list[dict[str, Any]]
    confidence: float
    model: str
    reply_model: str
    questions_hash: str


RunDecision = Callable[[EvalCase[Any, Any], Any, TrialContext], Awaitable[_CheckedRows]]


def prepare_decision(  # noqa: PLR0913 - the checked judge options
    *,
    decisions: DecisionClient,
    questions: Sequence[DecisionJudgeQuestion],
    name: str,
    version: str,
    state: Callable[[EvalCase[Any, Any], Any, Sequence[Span]], Any] | None,
    threshold: float,
    strict: bool,
    preserve_mcp: bool = False,
) -> RunDecision:
    """Prepare one checked decision runner for the generic or metric judge."""
    client = decision_client_of(decisions, "decision_judge: decisions")
    _nonblank(name, "name")
    _nonblank(version, "version")
    if state is not None and not callable(state):
        raise TypeError(f"decision_judge: state must be a function, got {describe_value(state)}")
    if not _probability(threshold):
        raise TypeError(
            "decision_judge: threshold must be a finite number from 0 to 1, "
            f"got {describe_value(threshold)}"
        )
    if not isinstance(strict, bool):
        raise TypeError(f"decision_judge: strict must be a boolean, got {describe_value(strict)}")
    normalized = _questions(questions)
    request = _request_questions(normalized)
    questions_hash = "sha256:" + sha256_hex(canonical_json(normalized))

    async def run(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> _CheckedRows:
        selected = (
            state(case, output, ctx.spans)
            if state is not None
            else {"input": case.input, "output": output}
        )
        try:
            # The metric already checked and copied MCP. Parsing its JSON can change integers.
            mcp = selected.pop("mcp") if preserve_mcp else None
            selected = json.loads(canonical_json(selected))
            if preserve_mcp:
                selected["mcp"] = mcp
        except (TypeError, ValueError, RecursionError) as error:
            raise misuse(
                TypeError(f"decision_judge: state must be JSON for case {case.id}")
            ) from error
        answers, reply_model = await ask_decisions(
            client=client, state=selected, questions=request, ctx=ctx
        )
        rows = [_breakdown(q, answers[q["name"]], strict=strict) for q in normalized]
        return _CheckedRows(
            rows, min(row["confidence"] for row in rows), client.id, reply_model, questions_hash
        )

    return run


def grade_decision_rows(
    rows: Sequence[dict[str, Any]], *, strict: bool, threshold: float
) -> tuple[float, bool]:
    if strict:
        passed = all(not row["applicable"] or row["passed"] for row in rows)
        return float(passed), passed
    total = weights = 0.0
    scale = max((row["weight"] for row in rows if row["applicable"]), default=1.0)
    for row in rows:
        if row["value"] is None:
            continue
        weight = row["weight"] / scale
        total += row["value"] * weight
        weights += weight
    # No applicable question has no failed requirement, so its score is 1.
    value = min(1.0, total / weights) if weights else 1.0
    return value, value >= threshold


def decision_reason(
    rows: Sequence[dict[str, Any]], verdict: Literal["score", "label"], *, passed: bool
) -> str:
    applicability = " ".join(
        f"{row['name']}: {'applicable' if row['applicable'] else 'not applicable'}." for row in rows
    )
    return f"{applicability} Decision {verdict}: {'pass' if passed else 'fail'}."


def decision_judge(  # noqa: PLR0913 - public keyword options
    *,
    decisions: DecisionClient,
    questions: Sequence[DecisionJudgeQuestion],
    name: str = "decision",
    version: str = "1",
    state: Callable[[EvalCase[Any, Any], Any, Sequence[Span]], Any] | None = None,
    threshold: float = 0.5,
    strict: bool = False,
) -> Scorer[Any, Any, Any]:
    """Score one bounded decision request per trial, then apply the local question weights.

    Default state: `{"input": case.input, "output": output}`; expected data is not sent by default.
    Questions are nonempty, with positive finite weights (default 1) that stay local.
    Score levels run from worst to best. Choice credits are in [0, 1]; `None` excludes a label.
    Threshold is from 0 to 1 (default 0.5). Strict mode (default `False`) ignores the threshold,
    requires the best modal answer for every applicable question, and returns 0 or 1.
    Default name/version: `decision`/`1`. Change version when the state picker changes.
    See `spec/decisions.md` for the full policy.
    """
    run = prepare_decision(
        decisions=decisions,
        questions=questions,
        name=name,
        version=version,
        state=state,
        threshold=threshold,
        strict=strict,
    )
    settings_hash = "sha256:" + sha256_hex(
        canonical_json({"threshold": threshold, "strict": strict})
    )

    @scorer(name=name, version=version)
    async def score(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        rows, confidence, model, reply_model, questions_hash = await run(case, output, ctx)
        value, passed = grade_decision_rows(rows, strict=strict, threshold=threshold)
        judge = {
            "template": f"decision@{version}",
            "model": model,
            "replyModel": reply_model,
            "promptHash": questions_hash,
            "questionsHash": questions_hash,
            "settingsHash": settings_hash,
            "promptSource": "built-in",
        }
        return ScoreValue(
            value,
            passed,
            decision_reason(rows, "score", passed=passed),
            {
                "questions": rows,
                "confidence": confidence,
                **({} if strict else {"threshold": threshold}),
                "judge": judge,
            },
        )

    return score
