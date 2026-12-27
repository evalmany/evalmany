"""Offline judge and model-port contract tests."""

from __future__ import annotations

import asyncio
import contextlib
import copy
import hashlib
import importlib
import json
from collections import UserDict
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    TokenUsage,
    TrialContext,
    run_eval,
)
from evalmany.judge import (
    ModelReply,
    ModelRequest,
    anthropic_model,
    dag_judge,
    from_function,
    openai_model,
    rubric_judge,
    rubric_v1,
)
from evalmany.judge.http import HttpRequest, HttpResponse
from python.judge.tests.support import score_judge


def api() -> Any:
    return importlib.import_module("evalmany.judge")


def ctx() -> TrialContext:
    return TrialContext("case-1", 1, lambda *_: None)


def test_rubric_judge_reads_reply_and_usage() -> None:
    j = api()
    requests = []

    async def reply(request: Any) -> Any:
        requests.append(request)
        return j.ModelReply(
            text='{"reason":"good","pass":true}',
            model="fake-1",
            usage=TokenUsage(input_tokens=12, output_tokens=3),
        )

    judge = j.rubric_judge(model=j.from_function("fake:judge", reply), rubric="Be correct.")
    trial = ctx()
    result = asyncio.run(judge.score(EvalCase("case-1", "question"), "answer", trial))
    assert judge.name == "rubric"
    assert judge.version == "rubric@1:reply"
    assert result.passed
    assert result.value == 1
    assert result.reason == "good"
    assert result.data["judge"]["model"] == "fake:judge"
    assert requests[0].temperature is None
    assert trial._usage.snapshot().input_tokens == 12


def test_classifier_judge_and_context() -> None:
    j = api()
    requests = []

    async def reply(request: Any) -> Any:
        requests.append(request)
        return j.ModelReply(text='{"reason":"r","label":"neutral"}', model="fake")

    judge = j.classifier_judge(
        model=j.from_function("fake:judge", reply),
        rubric="Rate tone.",
        choices={"polite": 1, "neutral": 0.5, "rude": 0},
        context=lambda _case, _output: "source",
    )
    result = asyncio.run(judge.score(EvalCase("case-1", "q"), "a", ctx()))
    assert judge.version == "classifier-context@1:reply"
    assert result.passed
    assert result.value == 0.5
    assert result.data["label"] == "neutral"
    assert "<context>\nsource\n</context>" in requests[0].messages[1].content


@pytest.mark.parametrize(
    "text",
    [
        "",
        "not JSON",
        'Here is JSON: {"reason":"r","pass":true}',
        '{"reason":"r"}',
        '{"reason":"r","pass":"true"}',
        '{"reason":1,"pass":true}',
        '{"reason":"r","pass":true,"extra":1}',
        '{"reason":"r","pass":true,}',
        "[]",
        "null",
        '```js\n{"reason":"r","pass":true}\n```',
        '```json\n{"reason":"r","pass":true}\n```\nextra',
    ],
)
def test_unreadable_replies_are_infrastructure_errors(text: str) -> None:
    j = api()
    model = j.from_function("fake:judge", lambda _request: j.ModelReply(text=text, model="fake"))
    judge = j.rubric_judge(model=model, rubric="Be correct.")
    with pytest.raises(InfrastructureError, match="judge reply unreadable"):
        asyncio.run(judge.score(EvalCase("case-1", "q"), "a", ctx()))


@pytest.mark.parametrize("label", ["unknown", "Good", "constructor", ""])
def test_classifier_rejects_unlisted_labels(label: str) -> None:
    j = api()
    model = j.from_function(
        "fake:judge",
        lambda _request: j.ModelReply(json={"reason": "r", "label": label}, text="", model="fake"),
    )
    judge = j.classifier_judge(model=model, rubric="r", choices={"good": 1})
    with pytest.raises(InfrastructureError, match="label"):
        asyncio.run(judge.score(EvalCase("case-1", "q"), "a", ctx()))


@pytest.mark.parametrize("cause", [ValueError("model failed"), BaseException("model failed")])
def test_every_model_call_exception_is_wrapped(cause: BaseException) -> None:
    j = api()

    def fail(_request: Any) -> Any:
        raise cause

    judge = j.rubric_judge(model=j.from_function("fake:judge", fail), rubric="Be correct.")
    with pytest.raises(InfrastructureError, match="judge model call failed") as caught:
        asyncio.run(judge.score(EvalCase("case-1", "q"), "a", ctx()))
    assert caught.value.__cause__ is cause


def test_openai_model_keeps_secret_out_of_repr() -> None:
    j = api()
    model = j.openai_model(
        base_url="https://api.openai.com/v1", api_key="fake-secret", model="test"
    )
    assert model.id == "openai:test"
    assert "fake-secret" not in repr(model)


def test_calibration_report() -> None:
    j = api()
    model = j.from_function(
        "fake:judge", lambda _request: j.ModelReply(text='{"reason":"r","pass":true}', model="fake")
    )
    judge = j.rubric_judge(model=model, rubric="Be correct.")
    items = [
        j.LabeledOutput(eval_case=EvalCase("a", "q"), output="a", label=True),
        j.LabeledOutput(eval_case=EvalCase("b", "q"), output="b", label=False),
    ]
    report = asyncio.run(j.calibrate(judge, items))
    assert report.n == 2
    assert report.agreement == 0.5
    assert report.kappa == 0
    assert report.confusion["false"]["true"] == 1
    assert report.disagreements[0].case_id == "b"


def test_prompt_hash_follows_the_system_prompt_of_each_case() -> None:
    j = api()
    systems: list[str] = []

    async def reply(request: Any) -> Any:
        systems.append(request.messages[0].content)
        return j.ModelReply(text='{"reason":"r","pass":true}', model="fake")

    template = replace(j.rubric_v1, system=j.rubric_v1.system + "\nThe output: {{output}}")
    judge = j.rubric_judge(
        model=j.from_function("fake:judge", reply), rubric="Be correct.", template=template
    )
    results = [
        asyncio.run(judge.score(EvalCase("case-1", "q"), output, ctx()))
        for output in ("A", "B", "A")
    ]
    hashes = [result.data["judge"]["promptHash"] for result in results]
    expected = [
        "sha256:" + hashlib.sha256(system.encode("utf-8")).hexdigest() for system in systems
    ]
    assert systems[0] != systems[1]
    assert systems[0] == systems[2]
    assert hashes == expected


ROOT = Path(__file__).resolve().parents[3]
REFUSALS = json.loads((ROOT / "spec/fixtures/text-refusals.json").read_text(encoding="utf-8"))
BINARY: Any = [
    {
        "id": "q",
        "kind": "judgment",
        "question": "Correct?",
        "edges": {"true": "yes", "false": "no"},
    },
    {"id": "yes", "kind": "verdict", "score": 1},
    {"id": "no", "kind": "verdict", "score": 0},
]


@pytest.mark.parametrize("row", REFUSALS, ids=lambda row: row["api"])
@pytest.mark.parametrize("kind", ["rubric", "dag"])
@pytest.mark.parametrize("metered", [True, False])
def test_text_refusal_usage_counts_once(row: Any, kind: str, *, metered: bool) -> None:
    body = {**row["body"]}
    if not metered:
        del body["usage"]

    def transport(request: HttpRequest) -> HttpResponse:
        return HttpResponse(200, {}, json.dumps(body).encode())

    options: Any = {"api_key": "fake", "model": "m", "transport": transport}
    model = (
        anthropic_model(**options)
        if row["api"] == "anthropic"
        else openai_model(base_url="https://example.test", api=row["api"], **options)
    )
    judge = (
        dag_judge(model=model, graph=BINARY)
        if kind == "dag"
        else rubric_judge(model=model, rubric="Correct.")
    )
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="text boundary",
                dataset=Dataset(cases=[EvalCase("c", "q")]),
                task=lambda value: "a",
                scorers=[judge],
            )
        )
    )
    trial = result.cases[0].trials[0]
    assert result.cases[0].outcome == "error"
    assert trial.error is not None
    assert trial.error.name == "InfrastructureError"
    assert result.summary.usage.input_tokens == (17 if metered else 0)
    assert result.summary.usage.output_tokens == (3 if metered else 0)
    assert result.summary.usage.cost == (row["usage"].get("cost") if metered else None)
    if metered:
        assert trial.usage_by is not None
        assert trial.usage_by.scorers is not None
        assert trial.usage_by.scorers.input_tokens == 17
        assert trial.usage_by.scorers.output_tokens == 3


@pytest.mark.parametrize("kind", ["rubric", "dag"])
def test_missing_text_envelope_is_infrastructure_not_picker_failure(kind: str) -> None:
    async def generate(request: ModelRequest) -> Any:
        return None

    model = from_function("missing:reply", generate)
    judge = (
        dag_judge(model=model, graph=BINARY)
        if kind == "dag"
        else rubric_judge(model=model, rubric="Correct.")
    )
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="missing envelope",
                dataset=Dataset(cases=[EvalCase("c", "q")]),
                task=lambda value: "a",
                scorers=[judge],
            )
        )
    )
    assert result.cases[0].outcome == "error"
    assert result.cases[0].trials[0].error is not None
    assert result.cases[0].trials[0].error.name == "InfrastructureError"

    def output(value: Any) -> str:
        raise ValueError("ordinary picker failure")

    picked = (
        dag_judge(model=model, graph=BINARY, output=output)
        if kind == "dag"
        else rubric_judge(model=model, rubric="Correct.", output=output)
    )
    control = asyncio.run(
        run_eval(
            EvalDefinition(
                name="picker control",
                dataset=Dataset(cases=[EvalCase("c", "q")]),
                task=lambda value: "a",
                scorers=[picked],
            )
        )
    )
    assert control.cases[0].outcome == "fail"


@pytest.mark.parametrize("mapping_kind", [dict, UserDict])
def test_custom_schema_is_snapshotted_without_freezing_caller_data(mapping_kind: Any) -> None:
    schema: dict[str, Any] = copy.deepcopy(dict(rubric_v1.schema))
    properties = mapping_kind(schema["properties"])
    properties["pass"] = mapping_kind(properties["pass"])
    schema["properties"] = properties
    schemas: list[Any] = []
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(copy.deepcopy(request))
        assert request.json_schema is not None
        supplied = request.json_schema["schema"]
        schemas.append(copy.deepcopy(supplied))
        with contextlib.suppress(TypeError):
            supplied["properties"]["pass"]["type"] = "string"
        return ModelReply(text="", model="snapshot", json={"pass": True, "reason": "yes"})

    judge = rubric_judge(
        model=from_function("fake:judge", generate),
        rubric="Correct.",
        template=replace(rubric_v1, schema=schema),
    )
    first = score_judge(judge)
    schema["properties"]["pass"]["type"] = "string"
    schema["required"].reverse()
    second = score_judge(judge)
    assert schemas[0] == schemas[1]
    assert requests[0] == requests[1]
    assert schemas[0]["properties"]["pass"]["type"] == "boolean"
    assert first.data["judge"] == second.data["judge"]
