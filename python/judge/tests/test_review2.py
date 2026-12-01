"""Judge boundary regressions run against scripted providers, without paid calls."""

from __future__ import annotations

import asyncio
import contextlib
import copy
import json
from collections import UserDict
from pathlib import Path
from typing import Any

import pytest

from python.judge.tests.support import score_judge
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ScoreValue,
    run_eval,
    scorer,
)
from trialkit.judge import (
    LabeledOutput,
    ModelReply,
    ModelRequest,
    anthropic_model,
    calibrate,
    conversation_dag_judge,
    dag_judge,
    from_function,
    openai_model,
    rubric_judge,
    rubric_v1,
)
from trialkit.judge.http import HttpRequest, HttpResponse, HttpTransport
from trialkit.replay import Cassette, replay_http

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


def test_returned_dag_identity_cannot_change_window_or_templates() -> None:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(copy.deepcopy(request))
        return ModelReply(text="", model="snapshot", json={"pass": True, "reason": "yes"})

    conversation = {
        "turns": [
            {"id": "private", "role": "user", "content": "private first turn"},
            {"id": "selected", "role": "assistant", "content": "selected answer"},
        ]
    }
    judge = conversation_dag_judge(
        model=from_function("fake:judge", generate), graph=BINARY, window={"start": 2, "end": 2}
    )
    first = score_judge(judge, output=conversation)
    identity = first.data["judge"]
    before = copy.deepcopy(identity)
    for target, key, value in [
        (identity["window"], "start", 1),
        (identity["templates"][0], "hash", "edited"),
    ]:
        with contextlib.suppress(TypeError):
            target[key] = value
    second = score_judge(judge, output=conversation)
    assert requests[1].messages == requests[0].messages
    assert "private first turn" not in requests[1].messages[1].content
    assert second.data["judge"] == before


CALIBRATION_LABELS = json.loads(
    (ROOT / "spec/fixtures/calibration-labels.json").read_text(encoding="utf-8")
)


def test_validates_every_human_label_before_scoring() -> None:
    calls = 0

    @scorer(name="labels", version="1")
    def judge(case: Any, output: Any, ctx: Any) -> ScoreValue:
        nonlocal calls
        calls += 1
        return ScoreValue(value=1, passed=True, data={"label": "1"})

    for label in CALIBRATION_LABELS["invalid"]:
        with pytest.raises(TypeError, match=r"calibrate:.*bad.*label.*boolean or string"):
            asyncio.run(
                calibrate(
                    judge,
                    [
                        LabeledOutput(EvalCase("valid", "q"), "a", label=True),
                        LabeledOutput(EvalCase("bad", "q"), "a", label),
                    ],
                )
            )
        assert calls == 0


def test_boolean_and_string_calibration_labels_stay_distinct() -> None:
    @scorer(name="labels", version="1")
    def judge(case: Any, output: Any, ctx: Any) -> ScoreValue:
        return ScoreValue(
            value=1, passed=output if isinstance(output, bool) else True, data={"label": output}
        )

    report = asyncio.run(
        calibrate(
            judge,
            [
                LabeledOutput(EvalCase(row["id"], "q"), row["label"], row["label"])
                for row in CALIBRATION_LABELS["mixed"]
            ],
        )
    )
    assert report.n == 4
    assert report.kappa == 1
    for row in CALIBRATION_LABELS["mixed"]:
        assert report.confusion[row["key"]][row["key"]] == 1
    assert report.agreement * report.n + len(report.disagreements) == report.n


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


CONVERSATION_JSON = json.loads(
    (ROOT / "spec/fixtures/conversation-json.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("placement", CONVERSATION_JSON["placements"])
@pytest.mark.parametrize("kind", CONVERSATION_JSON["invalid"])
def test_complete_conversation_json_is_validated_before_call(placement: str, kind: str) -> None:
    value: Any = float("nan") if kind == "nan" else float("inf") if kind == "infinity" else "\ud800"
    if kind == "cycle":
        value = {}
        value["self"] = value
    elif kind == "depth":
        value = None
        for _ in range(501):
            value = [value]
    assistant = {
        "id": "a",
        "role": "assistant",
        "content": "a",
        "availableTools": [
            {
                "name": "f",
                "description": "Read.",
                "inputSchema": {"minimum": value if placement == "hiddenSchema" else 0},
            }
        ],
        "toolCalls": [
            {
                "id": "c",
                "name": "f",
                "arguments": {"minimum": value if placement == "displayedArguments" else 0},
            }
        ],
    }
    calls = 0

    def generate(request: ModelRequest) -> ModelReply:
        nonlocal calls
        calls += 1
        return ModelReply(text="", model="snapshot", json={"pass": True, "reason": "yes"})

    judge = conversation_dag_judge(model=from_function("fake:judge", generate), graph=BINARY)
    with pytest.raises(TypeError):
        score_judge(
            judge, output={"turns": [{"id": "u", "role": "user", "content": "q"}, assistant]}
        )
    assert calls == 0


@pytest.mark.parametrize("mapping_kind", [dict, UserDict])
def test_custom_schema_is_snapshotted_without_freezing_caller_data(mapping_kind: Any) -> None:
    from dataclasses import replace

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


FREE_TEXT = json.loads((ROOT / "spec/fixtures/dag-free-text.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("slot", FREE_TEXT["slots"])
def test_dag_free_text_surrogates_are_escaped(slot: str) -> None:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="snapshot", json={"pass": True, "reason": "yes"})

    options: Any = {}
    if slot.endswith("Picker"):
        options[slot.removesuffix("Picker")] = lambda value: FREE_TEXT["text"]
    judge = dag_judge(model=from_function("fake:judge", generate), graph=BINARY, **options)
    result = score_judge(
        judge,
        input=FREE_TEXT["text"] if slot == "input" else "q",
        output=FREE_TEXT["text"] if slot == "output" else "a",
        expected=FREE_TEXT["text"] if slot == "expected" else "reference",
    )
    assert result.passed
    evidence = json.loads(
        requests[0].messages[1].content.split("<evidence>\n")[1].split("\n</evidence>")[0]
    )
    field = (
        "input"
        if slot.startswith("input")
        else "output"
        if slot.startswith("output")
        else "expected"
    )
    assert evidence[field] == FREE_TEXT["text"]


def test_dag_structured_defaults_remain_strict_json() -> None:
    judge = dag_judge(
        model=from_function("unused:model", lambda request: pytest.fail("model called")),
        graph=BINARY,
    )
    with pytest.raises(TypeError):
        score_judge(judge, output={"invalid": float("nan")})


def test_expected_only_case_edits_replay_the_same_reply_but_changed_requests_miss() -> None:
    cassette: Cassette = [
        {
            "request": {
                "method": "POST",
                "url": "https://model.test/reply",
                "body": {"prompt": "route me"},
            },
            "responses": [{"status": 200, "body": {"answer": "billing"}}],
        }
    ]

    @scorer(name="answer", version="1")
    def exact_answer(case: Any, output: Any, ctx: Any) -> ScoreValue:
        passed = output == case.expected
        return ScoreValue(value=float(passed), passed=passed)

    for expected, prompt, outcome in [
        ("billing", "route me", "pass"),
        ("technical", "route me", "fail"),
        ("billing", "different request", "error"),
    ]:
        replay = replay_http(cassette)

        def task(input: str, *, replay: HttpTransport = replay) -> str:
            response = replay(
                HttpRequest(
                    "POST",
                    "https://model.test/reply",
                    {},
                    json.dumps({"prompt": input}).encode(),
                )
            )
            if response.status != 200:
                raise InfrastructureError(f"HTTP {response.status}")
            body: dict[str, str] = json.loads(response.body)
            return body["answer"]

        result = asyncio.run(
            run_eval(
                EvalDefinition(
                    name="expected-only edit",
                    dataset=Dataset(cases=[EvalCase("ticket", prompt, expected)]),
                    task=task,
                    scorers=[exact_answer],
                )
            )
        )
        assert result.cases[0].outcome == outcome
