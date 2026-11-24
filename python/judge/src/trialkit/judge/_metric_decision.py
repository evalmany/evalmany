"""Adapt metric evidence and label rules to the shared decision scorer."""

from __future__ import annotations

import inspect
import json
from collections.abc import Callable, Mapping, Sequence
from typing import Any, cast

from trialkit.core import DecisionClient, EvalCase, Scorer, ScoreValue, Span, TrialContext, scorer
from trialkit.core.internal import utf16_order
from trialkit.core.util import canonical_json, sha256_hex

from ._decision import DecisionJudgeQuestion, decision_judge
from ._evidence import EVIDENCE_RULE, read_evidence, reference_needed
from ._judge import _expected_labels
from ._metric_decisions import SETS
from ._templates import JudgeTemplate, _as_data

_JSON_FIELDS = frozenset(("sources", "tools", "conversation", "target", "mcp", "spans"))


def metric_decision(  # noqa: PLR0913 - the checked metric options
    *,
    template: JudgeTemplate,
    fields: tuple[str, ...],
    name: str,
    client: DecisionClient,
    rubric: str,
    evidence: Callable[[EvalCase[Any, Any], Any], Mapping[str, object]] | None,
    pass_by_label: Mapping[str, bool] | None,
    expected_labels: Callable[[Any], str | Sequence[str]] | None,
) -> Scorer[Any, Any, Any]:
    version = f"{template.id}@{template.version}"
    prefix = f"metric_judge: {version}"
    question_set = SETS.get(version)
    if question_set is None:
        raise TypeError(f"{prefix}: no built-in decision question set")
    if "sha256:" + sha256_hex(canonical_json(_as_data(template))) != question_set["templateHash"]:
        raise TypeError(f"{prefix}: decision questions require the unchanged built-in template")

    def state(case: EvalCase[Any, Any], output: Any, spans: Sequence[Span]) -> dict[str, Any]:
        source: object = output
        if evidence is not None:
            if "reference" in fields and case.expected is None:
                raise reference_needed(version, case.id)
            source = evidence(case, output)
        values = read_evidence(version, fields, source, case.id, spans)
        return {
            **{
                key: json.loads(value) if key in _JSON_FIELDS else value
                for key, value in values.items()
            },
            "rubric": rubric,
        }

    decision = decision_judge(
        client=client,
        questions=cast(Sequence[DecisionJudgeQuestion], question_set["questions"]),
        name=name,
        version=version,
        threshold=question_set["threshold"],
        state=state,
    )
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
        pending = decision.score(case, output, ctx)
        result = await pending if inspect.isawaitable(pending) else pending
        data = dict(result.data)
        data["judge"] = {
            **data["judge"],
            "template": version,
            "evidence": EVIDENCE_RULE,
            "decisionSetVersion": question_set["version"],
            "decisionSetHash": question_set["hash"],
            "settingsHash": settings_hash,
        }
        if template.choices is None:
            return ScoreValue(result.value, result.passed, result.reason, data)
        probabilities: dict[str, float] = data["questions"][0]["probabilities"]
        label = max(sorted(probabilities, key=utf16_order), key=lambda key: probabilities[key])
        passed = (
            label in expected
            if expected is not None
            else cast(Mapping[str, bool], pass_by_label)[label]
        )
        data["label"] = label
        if expected is not None:
            data["expectedLabels"] = expected
        reason = (result.reason or "").rsplit("Decision score:", 1)[0]
        reason += f"Decision label: {'pass' if passed else 'fail'}."
        return ScoreValue(template.choices[label], passed, reason, data)

    return score
