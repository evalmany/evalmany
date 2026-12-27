"""Cited classification, no match and exact sets with scripted replies."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import (
    EvalCase,
    InfrastructureError,
    ScoreValue,
    TokenUsage,
    TrialContext,
    scorer,
)
from evalmany.judge import (
    LabeledOutput,
    ModelClient,
    ModelReply,
    ModelRequest,
    calibrate,
    classifier_judge,
    classifier_v1,
    from_function,
)
from python.judge.tests.support import score_judge

SHARED = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/classifier-matches.json").read_text(
        encoding="utf-8"
    )
)
CHOICES = SHARED["choices"]
INPUT, OUTPUT = SHARED["input"], SHARED["output"]
RUBRIC = "Find supported labels."


def _model(matches: Any) -> tuple[ModelClient, list[ModelRequest]]:
    requests: list[ModelRequest] = []
    payload = {"reason": "See the exchange.", "matches": matches}

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(
            text=json.dumps(payload),
            json=payload,
            model="fake",
            usage=TokenUsage(input_tokens=15, output_tokens=8),
        )

    return from_function("fake:judge", reply), requests


@pytest.mark.parametrize("row", SHARED["scores"], ids=lambda row: row["id"])
def test_shared_matches(row: dict[str, Any]) -> None:
    model, requests = _model(row["matches"])
    judge = classifier_judge(
        model=model,
        choices=CHOICES,
        rubric=row.get("rubric", RUBRIC),
        match=row["match"],
        context=(lambda _case, _output: SHARED["context"]) if row.get("context") else None,
        expected=SHARED["reference"] if row.get("reference") else None,
        expected_labels=(lambda value: value) if "selected" in row else None,
    )
    score = score_judge(judge, input=INPUT, output=OUTPUT, expected=row.get("expected"))
    template = "classifier-match" if row["match"] == "one" else "classifier-matches"
    assert judge.version == f"{template}@1:reply"
    (request,) = requests
    assert request.json_schema is not None
    assert request.json_schema["name"] == template
    user = request.messages[1].content
    reference = SHARED["reference"] if row.get("reference") else "(none)"
    context = SHARED["context"] if row.get("context") else "(none)"
    assert f"<expected>\n{reference}\n</expected>" in user
    assert f"<context>\n{context}\n</context>" in user
    assert (score.value, score.passed, score.reason) == (
        row["value"],
        row["pass"],
        "See the exchange.",
    )
    ordered = sorted(row["matches"], key=lambda item: list(CHOICES).index(item["label"]))
    assert score.data["matches"] == [
        dict(item, found=found) for item, found in zip(ordered, row["found"], strict=True)
    ]
    assert score.data["judge"]["template"] == f"{template}@1"
    assert (
        score.data["judge"]["settingsHash"]
        == SHARED["expectedHash" if "selected" in row else "settingsHash"]
    )
    assert ("label" in score.data) == ("label" in row)
    assert score.data.get("label") == row.get("label")
    assert score.data.get("expectedLabels") == row.get("selected")


@pytest.mark.parametrize("row", SHARED["invalid"], ids=lambda row: row["id"])
def test_malformed_matches_are_infrastructure_errors_after_usage(row: dict[str, Any]) -> None:
    model, _ = _model(row["matches"])
    judge = classifier_judge(
        model=model,
        choices=CHOICES,
        rubric=RUBRIC,
        match=row.get("match", "all"),
        expected_labels=lambda value: value,
    )
    ctx = TrialContext("c", 1, lambda *_: None)
    with pytest.raises(InfrastructureError, match=row["error"]):
        score_judge(
            judge, input=INPUT, output=row.get("output", OUTPUT), expected="refund", ctx=ctx
        )
    assert ctx._usage.snapshot().input_tokens == 15


def test_quote_checks_use_only_selected_text_without_tags() -> None:
    model, requests = _model(
        [
            {"label": "billing", "field": "input", "quote": "private"},
            {"label": "refund", "field": "output", "quote": "<output>"},
            {"label": "cancel", "field": "expected", "quote": "(none)"},
        ]
    )
    picked: list[str] = []

    def pick(value: dict[str, str]) -> str:
        picked.append(value["text"])
        return value["text"]

    judge = classifier_judge(
        model=model,
        choices=CHOICES,
        rubric=RUBRIC,
        match="all",
        input=pick,
        pass_label=lambda label: label != "billing",
    )
    score = score_judge(
        judge, input={"text": INPUT, "note": "private"}, output=OUTPUT, expected="(none)"
    )
    assert picked == [INPUT]
    assert "private" not in requests[0].messages[1].content
    assert not score.passed
    assert [item["found"] for item in score.data["matches"]] == [False, True, False]


def test_custom_pass_rule_replaces_threshold() -> None:
    model, _ = _model([{"label": "refund", "field": "output", "quote": "refunded"}])
    judge = classifier_judge(
        model=model,
        choices=CHOICES,
        rubric=RUBRIC,
        match="one",
        pass_label=lambda label: label == "refund",
    )
    assert score_judge(judge, input=INPUT, output=OUTPUT).passed


def test_rejects_bad_options_and_expectations_without_a_call() -> None:
    model, requests = _model([])
    options: dict[str, Any] = {"model": model, "choices": CHOICES, "rubric": RUBRIC}
    bad: Any = "many"
    with pytest.raises(TypeError, match=r"match.*many"):
        classifier_judge(**options, match=bad)
    with pytest.raises(TypeError, match=r"match.*template"):
        classifier_judge(**options, match="one", template=classifier_v1)
    with pytest.raises(TypeError, match=r"pass_label.*expected_labels"):
        classifier_judge(
            **options, match="one", pass_label=lambda _: True, expected_labels=lambda _: []
        )
    judge = classifier_judge(**options, match="all", expected_labels=lambda value: value["labels"])
    for expected in (None, {"labels": None}, {"labels": ["other"]}):
        with pytest.raises(TypeError, match="expected_labels"):
            score_judge(judge, expected=expected)
    assert not requests


def test_calibration_counts_quotes_only_on_first_call_with_verdict() -> None:
    model, _ = _model(SHARED["calibration"]["matches"])
    judge = classifier_judge(model=model, choices=CHOICES, rubric=RUBRIC, match="all")
    case: EvalCase[str, str] = EvalCase("c", INPUT)
    report = asyncio.run(calibrate(judge, [LabeledOutput(case, OUTPUT, label=False)], repeats=2))
    assert report.n == report.agreement == 1
    assert report.stability is not None
    assert report.stability.stable == 1
    assert report.unfound_quotes == SHARED["calibration"]["unfoundQuotes"]
    no_label = asyncio.run(calibrate(judge, [LabeledOutput(case, OUTPUT, "billing")]))
    assert no_label.n == 0
    assert no_label.unfound_quotes is None
    assert "data.label" in no_label.errors[0].message


@pytest.mark.parametrize("row", SHARED["calibration"]["unrelated"], ids=lambda row: row["id"])
def test_unrelated_matches_do_not_count_as_quotes(row: dict[str, Any]) -> None:
    @scorer(name="keywords", version="1")
    def keywords(case: EvalCase[Any, Any], output: str, ctx: TrialContext) -> ScoreValue:
        return ScoreValue(1, passed=True, data=row["data"])

    labeled = [LabeledOutput(EvalCase("c", INPUT), OUTPUT, label=True)]
    report = asyncio.run(calibrate(keywords, labeled))
    assert report.n == report.agreement == 1
    if "judge" in row["data"]:
        assert report.judge is not None
        assert report.judge.template == row["data"]["judge"]["template"]
    else:
        assert report.judge is None
    assert report.unfound_quotes is None


def test_clean_matches_differ_from_a_judge_without_quotes() -> None:
    ordinary = SHARED["calibration"]["ordinary"]
    clean = SHARED["calibration"]["clean"]
    model = from_function(
        "fake:judge", lambda _: ModelReply(text="", model="fake", json=ordinary["reply"])
    )
    labeled = [LabeledOutput(EvalCase("c", INPUT), OUTPUT, label=True)]
    report = asyncio.run(
        calibrate(classifier_judge(model=model, choices=CHOICES, rubric=RUBRIC), labeled)
    )
    assert report.n == 1
    assert report.unfound_quotes is None
    judge = classifier_judge(
        model=_model(clean["matches"])[0], choices=CHOICES, rubric=RUBRIC, match="one"
    )
    assert asyncio.run(calibrate(judge, labeled)).unfound_quotes == clean["unfoundQuotes"]
