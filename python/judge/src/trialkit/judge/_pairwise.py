"""`pairwise_judge`: which of two responses to a request is better, asked in both orders."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, Literal, TypedDict

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer

from ._evidence import EVIDENCE_RULE, read_pair
from ._judge import Setup, ask_judge, read_choice, recorder
from ._judge_options import (
    check_function,
    check_model,
    check_name,
    check_rubric,
    choices_text,
    resolve_pass_by_label,
)
from ._model import ModelClient, ModelReply
from ._reply import check_temperature
from ._templates import preference_v1, render

PairwiseLabel = Literal["candidate", "baseline", "tie"]


class PairwiseEvidence(TypedDict):
    """What `pairwise_judge` reads: a request and two responses to it."""

    request: str
    baseline: str
    candidate: str


_JUDGE = "pairwise_judge"
# The score of each label, in the order in which the pass rule is asked about them.
_SCORES: Mapping[str, float] = {"candidate": 1, "baseline": 0, "tie": 0.5}
# The two calls of a trial: the response that the prompt shows as `A`, and the one it shows as `B`.
_ORDERS = (("baseline", "candidate"), ("candidate", "baseline"))


def _sides(a: str, b: str) -> dict[str, str]:
    """What each label of a reply names, when the prompt shows `a` as response A and `b` as B."""
    return {"A": a, "B": b, "tie": "tie"}


@dataclass(frozen=True, slots=True)
class _Order:
    """One call: the response shown as `A`, the reply (`A`, `B` or `tie`) with its reason, and the
    side that the reply names (`baseline`, `candidate` or `tie`).
    """

    a: str
    label: str
    reason: str
    side: str


def pairwise_judge(  # noqa: PLR0913 - documented options
    *,
    model: ModelClient,
    rubric: str,
    evidence: Callable[[EvalCase[Any, Any], Any], Mapping[str, object]] | None = None,
    name: str = "preference",
    temperature: float | None = None,
    pass_label: Callable[[PairwiseLabel], bool] | None = None,
) -> Scorer[Any, Any, Any]:
    """Decide whether a candidate response is better than a baseline under a rubric.

    The evidence is a mapping with `request` (a nonblank `str`), `baseline` and `candidate` (each a
    `str`): the task output, or what `evidence(case, output)` returns. The judge asks the model
    twice, once with the baseline as response A and once with the candidate as A, so the position
    of a response cannot decide the label. When both orders name the same side, that is the label.
    Otherwise the label is `tie` and `data["orderConsistent"]` is `False`. The score is 1 for
    `candidate`, 0 for `baseline` and 0.5 for `tie`. It passes for `candidate` and `tie`, unless
    `pass_label` says otherwise: it gets each label once, when the judge is made, after every
    other check. A failed call, or a reply that is not readable in either order, ends the trial in
    `error`: there is no verdict, and the usage of every call counts. Bad evidence is misuse,
    before the first call.
    """
    check_name(_JUDGE, name)
    check_model(_JUDGE, model)
    check_function(_JUDGE, "evidence", evidence)
    check_function(_JUDGE, "pass_label", pass_label)
    check_temperature(_JUDGE, temperature)
    check_rubric(_JUDGE, rubric)
    # The pass rule is code of the caller, so it runs after every check that needs none of it.
    pass_by_label = resolve_pass_by_label(_JUDGE, _SCORES, pass_label)
    assert pass_by_label is not None  # `_SCORES` has labels
    template = preference_v1
    version = f"{template.id}@{template.version}"
    setup = Setup(
        name=name,
        model=model,
        template=template,
        prompt_source="built-in",
        temperature=temperature,
        evidence_rule=EVIDENCE_RULE,
        choices=_SCORES,
        pass_by_label=pass_by_label,
    )
    record = recorder(setup)
    fixed = {"rubric": rubric, "choices": choices_text(template.labels)}

    @scorer(name=name, version=f"{version}:reply2")
    async def evaluate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        texts = read_pair(
            f"{_JUDGE}: {version}", output if evidence is None else evidence(case, output), case.id
        )
        replies: list[ModelReply] = []
        orders: list[_Order] = []
        system = ""
        for a, b in _ORDERS:
            system, user = render(
                template,
                {
                    **fixed,
                    "request": texts["request"],
                    "responseA": texts[a],
                    "responseB": texts[b],
                },
            )
            # The reply is read before the next call: after a failure there is no second call.
            reply = await ask_judge(setup, system, user, ctx)
            sides = _sides(a, b)
            label, reason = read_choice(reply, sides)
            replies.append(reply)
            orders.append(_Order(a, label, reason, sides[label]))
        first, second = orders
        consistent = first.side == second.side
        verdict = first.side if consistent else "tie"
        summary = f"{verdict} in both orders." if consistent else "tie: the orders disagree."
        data: dict[str, Any] = {
            "label": verdict,
            "orderConsistent": consistent,
            "orderFlipRate": int(not consistent),
            "orders": [
                {"a": item.a, "label": item.label, "reason": item.reason} for item in orders
            ],
            "judge": record(replies[0].model, system),
        }
        reason = (
            f"{summary} A = baseline: {first.label}. {first.reason} "
            f"A = candidate: {second.label}. {second.reason}"
        )
        return ScoreValue(_SCORES[verdict], pass_by_label[verdict], reason, data)

    return evaluate
