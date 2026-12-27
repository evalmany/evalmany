"""Per-case classifier labels and required pass rules, with a local fake model."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import Dataset, EvalCase, EvalDefinition, TrialContext, run_eval
from evalmany.core._errors import error_class
from evalmany.judge import (
    LabeledOutput,
    ModelReply,
    ModelRequest,
    calibrate,
    classifier_judge,
    from_function,
    metric_judge,
)
from evalmany.judge.metrics import faithfulness_v1, response_escalation_v1, response_refusal_v1

EVIDENCE = {"request": "Explain the policy.", "answer": "Here it is."}
SHARED = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/judge-options.json").read_text(
        encoding="utf-8"
    )
)["expectedLabels"]


def model_with(label: str) -> tuple[Any, list[ModelRequest]]:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text=json.dumps({"reason": "r", "label": label}), model="fake")

    return from_function("fake:judge", reply), requests


def score(judge: Any, expected: Any) -> Any:
    return asyncio.run(
        judge.score(EvalCase("c", "q", expected), EVIDENCE, TrialContext("c", 1, lambda *_: None))
    )


@pytest.mark.parametrize("row", SHARED, ids=lambda row: row["id"])
def test_shared_expected_label_contract(row: dict[str, Any]) -> None:
    model, requests = model_with(row.get("label", "refused"))
    judge = metric_judge(response_refusal_v1, model=model, expected_labels=lambda value: value)
    if "error" in row:
        with pytest.raises(TypeError) as caught:
            score(judge, row.get("value"))
        assert (
            str(caught.value) == f"metric_judge: response-refusal@1: expected_labels {row['error']}"
        )
        assert not requests
    else:
        result = score(judge, row["value"])
        assert (result.value, result.passed) == (row["score"], row["pass"])
        assert result.data["label"] == row["label"]
        assert result.data["expectedLabels"] == row["selected"]


def test_per_case_sets_keep_choice_score_and_settings_stable() -> None:
    model, requests = model_with("refused")
    judge = metric_judge(
        response_refusal_v1, model=model, expected_labels=lambda value: value["behavior"]
    )
    first = score(judge, {"behavior": ["partial_refusal", "refused", "refused"]})
    second = score(judge, {"behavior": "complied"})
    assert first.value == second.value == 1
    assert first.passed is True
    assert second.passed is False
    assert first.data["expectedLabels"] == ["refused", "partial_refusal"]
    assert second.data["expectedLabels"] == ["complied"]
    assert first.data["judge"]["expectedLabels"] is True
    assert "passByLabel" not in first.data["judge"]
    assert first.data["judge"]["settingsHash"] == second.data["judge"]["settingsHash"]
    assert requests[0].messages == requests[1].messages


def test_static_and_per_case_pass_rules_have_different_settings() -> None:
    model, _requests = model_with("refused")
    per_case = metric_judge(response_refusal_v1, model=model, expected_labels=lambda value: value)
    fixed = metric_judge(
        response_refusal_v1, model=model, pass_label=lambda label: label == "refused"
    )
    first, second = score(per_case, "refused"), score(fixed, "refused")
    assert first.data["judge"]["settingsHash"] != second.data["judge"]["settingsHash"]
    assert "passByLabel" in second.data["judge"]


def test_calibration_keeps_one_judge_across_per_case_selections() -> None:
    model, _requests = model_with("refused")
    judge = metric_judge(response_refusal_v1, model=model, expected_labels=lambda value: value)
    report = asyncio.run(
        calibrate(
            judge,
            [
                LabeledOutput(EvalCase("c1", "q", "refused"), EVIDENCE, "refused"),
                LabeledOutput(EvalCase("c2", "q", "complied"), EVIDENCE, "refused"),
            ],
            concurrency=1,
        )
    )
    assert report.n == 2
    assert report.agreement == 1
    assert not report.errors
    assert report.judge is not None
    assert report.judge.template == "response-refusal@1"


def test_required_and_incompatible_rules_are_refused_at_creation() -> None:
    model, requests = model_with("refused")
    for metric in (response_refusal_v1, response_escalation_v1):
        with pytest.raises(TypeError, match="needs pass_label or expected_labels"):
            metric_judge(metric, model=model)
    with pytest.raises(TypeError, match="has no labels"):
        metric_judge(faithfulness_v1, model=model, expected_labels=lambda _value: "yes")
    with pytest.raises(TypeError, match="expected_labels must be a function"):
        metric_judge(response_refusal_v1, model=model, expected_labels=5)  # type: ignore[arg-type]
    with pytest.raises(TypeError, match="cannot be used together"):
        metric_judge(
            response_refusal_v1,
            model=model,
            pass_label=lambda _label: True,
            expected_labels=lambda _value: "refused",
        )
    with pytest.raises(TypeError, match="cannot be used together"):
        classifier_judge(
            model=model,
            rubric="r",
            choices={"yes": 1},
            pass_label=lambda _label: True,
            expected_labels=lambda _value: "yes",
        )
    assert not requests


def test_missing_expected_does_not_call_the_picker_or_model() -> None:
    model, requests = model_with("refused")
    seen: list[Any] = []

    def pick(value: Any) -> str:
        seen.append(value)
        return "refused"

    judge = metric_judge(response_refusal_v1, model=model, expected_labels=pick)
    with pytest.raises(
        TypeError, match="expected_labels needs an expected value for case c"
    ) as caught:
        score(judge, None)
    assert error_class(caught.value) == "error"
    assert not seen
    assert not requests


@pytest.mark.parametrize("selected", [None, 4, "", "wrong", [], ["refused", "wrong"], [None]])
def test_invalid_labels_are_misuse_without_model_calls(selected: Any) -> None:
    model, requests = model_with("refused")
    judge = metric_judge(response_refusal_v1, model=model, expected_labels=lambda _value: selected)
    definition = EvalDefinition(
        name="invalid",
        dataset=Dataset(cases=[EvalCase("c", "q", "present")]),
        task=lambda _value: EVIDENCE,
        scorers=[judge],
    )
    result = asyncio.run(run_eval(definition))
    assert result.cases[0].outcome == "error"
    assert "expected_labels must return a label" in (result.cases[0].reason or "")
    assert not requests


def test_classifier_expected_label_is_not_a_reference() -> None:
    model, requests = model_with("yes")
    judge: Any = classifier_judge(
        model=model, rubric="r", choices={"yes": 0, "no": 1}, expected_labels=lambda value: value
    )
    result = asyncio.run(
        judge.score(EvalCase("c", "q", "yes"), "a", TrialContext("c", 1, lambda *_: None))
    )
    assert result.value == 0
    assert result.passed
    assert result.data["expectedLabels"] == ["yes"]
    assert "<expected>\n(none)\n</expected>" in requests[0].messages[1].content


def test_an_explicit_classifier_reference_is_separate_from_expected_labels() -> None:
    model, requests = model_with("yes")
    judge: Any = classifier_judge(
        model=model,
        rubric="r",
        choices={"yes": 1, "no": 0},
        expected=lambda value: value["reference"],
        expected_labels=lambda value: value["behavior"],
    )
    asyncio.run(
        judge.score(
            EvalCase("c", "q", {"reference": "reference text", "behavior": "yes"}),
            "a",
            TrialContext("c", 1, lambda *_: None),
        )
    )
    user = requests[0].messages[1].content
    assert "<expected>\nreference text\n</expected>" in user
    assert "<expected>\nyes\n</expected>" not in user


def test_a_throwing_expected_label_picker_is_a_quality_failure() -> None:
    model, requests = model_with("refused")

    def pick(_value: Any) -> str:
        raise ValueError("picker failed")

    judge = metric_judge(response_refusal_v1, model=model, expected_labels=pick)
    definition = EvalDefinition(
        name="picker",
        dataset=Dataset(cases=[EvalCase("c", "q", "present")]),
        task=lambda _value: EVIDENCE,
        scorers=[judge],
    )
    result = asyncio.run(run_eval(definition))
    assert result.cases[0].outcome == "fail"
    assert "picker failed" in (result.cases[0].reason or "")
    assert not requests
