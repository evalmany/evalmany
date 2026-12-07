"""Assemble metric scores directly from checked decision rows."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Any, cast

from trialkit.core import DecisionClient, EvalCase, Scorer, ScoreValue, Span, TrialContext, scorer
from trialkit.core.internal import utf16_order
from trialkit.core.util import canonical_json, sha256_hex

from ._decision import (
    DecisionJudgeQuestion,
    RunDecision,
    decision_reason,
    grade_decision_rows,
    prepare_decision,
)
from ._evidence import EVIDENCE_RULE, EvidenceSelector, decision_state
from ._judge import _expected_labels
from ._metric_decisions import SETS
from ._templates import JudgeTemplate, _as_data

_PreparedDecision = tuple[str, RunDecision, Mapping[str, Any]]


def prepare_metric_decision(
    *,
    template: JudgeTemplate,
    name: str,
    client: DecisionClient,
    rubric: str,
    select: EvidenceSelector,
) -> _PreparedDecision:
    """Check the built-in set and shared options before the pass rule runs."""
    version = f"{template.id}@{template.version}"
    prefix = f"metric_judge: {version}"
    question_set: Mapping[str, Any] | None = SETS.get(version)
    if question_set is None:
        raise TypeError(f"{prefix}: no built-in decision question set")
    if "sha256:" + sha256_hex(canonical_json(_as_data(template))) != question_set["templateHash"]:
        raise TypeError(f"{prefix}: decision questions require the unchanged built-in template")

    def state(case: EvalCase[Any, Any], output: Any, spans: Sequence[Span]) -> dict[str, object]:
        return decision_state(select(case, output, spans), rubric)

    run = prepare_decision(
        client=client,
        questions=cast(Sequence[DecisionJudgeQuestion], question_set["questions"]),
        name=name,
        version=version,
        threshold=question_set["threshold"],
        state=state,
        strict=False,
        preserve_mcp="mcp" in (template.evidence or ()),
    )
    return name, run, question_set


def metric_decision(
    prepared: _PreparedDecision,
    *,
    template: JudgeTemplate,
    rubric: str,
    pass_by_label: Mapping[str, bool] | None,
    expected_labels: Callable[[Any], str | Sequence[str]] | None,
) -> Scorer[Any, Any, Any]:
    name, run, question_set = prepared
    version = f"{template.id}@{template.version}"
    prefix = f"metric_judge: {version}"
    settings: dict[str, Any] = {
        "evidence": EVIDENCE_RULE,
        "rubric": rubric,
        "threshold": question_set["threshold"],
        "strict": False,
        "decisionSetVersion": question_set["version"],
        "decisionSetHash": question_set["hash"],
        "templateHash": question_set["templateHash"],
    }
    if template.choices is not None:
        settings["choices"] = dict(template.choices)
        if expected_labels is None:
            settings["passByLabel"] = pass_by_label
        else:
            settings["expectedLabels"] = True
    settings_hash = "sha256:" + sha256_hex(canonical_json(settings))

    @scorer(name=name, version=version)
    async def score(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        expected = _expected_labels(prefix, template.choices, expected_labels, case)
        rows, confidence, model, reply_model, questions_hash = await run(case, output, ctx)
        data: dict[str, Any] = {
            "questions": rows,
            "confidence": confidence,
            "judge": {
                "template": version,
                "model": model,
                "replyModel": reply_model,
                "promptHash": questions_hash,
                "questionsHash": questions_hash,
                "settingsHash": settings_hash,
                "promptSource": "built-in",
                "evidence": EVIDENCE_RULE,
                "decisionSetVersion": question_set["version"],
                "decisionSetHash": question_set["hash"],
            },
        }
        if template.choices is None:
            value, passed = grade_decision_rows(
                rows, strict=False, threshold=question_set["threshold"]
            )
            data["threshold"] = question_set["threshold"]
            return ScoreValue(value, passed, decision_reason(rows, "score", passed=passed), data)
        probabilities: dict[str, float] = rows[0]["probabilities"]
        label = max(sorted(probabilities, key=utf16_order), key=lambda key: probabilities[key])
        passed = (
            label in expected
            if expected is not None
            else cast(Mapping[str, bool], pass_by_label)[label]
        )
        data["label"] = label
        if expected is not None:
            data["expectedLabels"] = expected
        return ScoreValue(
            template.choices[label], passed, decision_reason(rows, "label", passed=passed), data
        )

    return score
