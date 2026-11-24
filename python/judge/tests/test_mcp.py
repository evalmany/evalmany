"""Both languages read MCP fixtures. All model calls are local fakes."""

from __future__ import annotations

import asyncio
import copy
import json
from collections import UserDict
from pathlib import Path
from typing import Any, assert_type, cast

import pytest

from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    Span,
    TrialContext,
    run_eval,
)
from trialkit.core._errors import error_class
from trialkit.core.util import canonical_json
from trialkit.judge import (
    McpCall,
    McpEvidence,
    McpSpanValues,
    Metric,
    ModelReply,
    ModelRequest,
    from_function,
    mcp_evidence,
    mcp_evidence_of,
    metric_judge,
)
from trialkit.judge.metrics import (
    _ConversationMcp,
    _ConversationTargetMcp,
    _RequestAnswerMcp,
    mcp_task_completion_v1,
    mcp_turn_use_v1,
    mcp_use_v1,
)

ROOT = Path(__file__).resolve().parents[3]
FIXTURE: dict[str, Any] = json.loads((ROOT / "spec/fixtures/mcp.json").read_text("utf-8"))
METRICS: dict[str, Metric[Any]] = {
    "mcp-use": mcp_use_v1,
    "mcp-turn-use": mcp_turn_use_v1,
    "mcp-task-completion": mcp_task_completion_v1,
}


def _base() -> dict[str, Any]:
    return copy.deepcopy({key: FIXTURE[key] for key in ("servers", "calls")})


def _score(
    evidence: object, metric: Metric[Any] = mcp_use_v1
) -> tuple[ScoreValue, list[ModelRequest]]:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "r", "pass": True})

    judge: Any = metric_judge(metric, model=from_function("fake:judge", reply))
    result = asyncio.run(
        judge.score(EvalCase("c", "input"), evidence, TrialContext("c", 1, lambda *_: None))
    )
    return cast(ScoreValue, result), requests


def _nested(levels: int) -> dict[str, Any]:
    value: dict[str, Any] = {}
    for _ in range(levels - 1):
        value = {"k": value}
    return value


def test_projection_and_app_evidence_are_detached_without_private_or_discovery_data() -> None:
    inputs = copy.deepcopy(FIXTURE)
    assert (
        mcp_evidence_of(inputs["spans"], inputs["servers"], inputs["values"]) == inputs["projected"]
    )
    assert inputs == FIXTURE
    detached = mcp_evidence(inputs["servers"], inputs["calls"])
    cast(dict[str, Any], detached["servers"][0]["tools"][0]["inputSchema"])["private"] = True
    assert inputs == FIXTURE
    assert mcp_evidence([], []) == {"servers": [], "calls": []}
    assert mcp_evidence_of([], []) == {"servers": [], "calls": []}
    assert mcp_evidence_of(inputs["spans"][-2:], inputs["servers"])["calls"] == []
    assert mcp_evidence(tuple(inputs["servers"]), tuple(inputs["calls"])) == inputs["projected"]
    assert (
        mcp_evidence_of(tuple(inputs["spans"]), inputs["servers"], inputs["values"])
        == inputs["projected"]
    )


@pytest.mark.parametrize("row", FIXTURE["argumentOverrides"], ids=lambda row: row["why"])
def test_argument_text_overrides_of_each_primitive_kind(row: dict[str, Any]) -> None:
    values = {
        **FIXTURE["values"],
        row["spanId"]: {**FIXTURE["values"][row["spanId"]], "arguments": row["arguments"]},
    }
    if "error" in row:
        with pytest.raises(TypeError) as caught:
            mcp_evidence_of(FIXTURE["spans"], FIXTURE["servers"], values)
        assert row["error"] in str(caught.value)
        assert error_class(caught.value) == "error"
        return
    calls = [
        {**call, "arguments": row["expectedArguments"]} if call["id"] == row["spanId"] else call
        for call in FIXTURE["projected"]["calls"]
    ]
    assert mcp_evidence_of(FIXTURE["spans"], FIXTURE["servers"], values) == {
        "servers": FIXTURE["servers"],
        "calls": calls,
    }


def test_genai_requires_an_mcp_identity_and_supplied_values_replace_capture() -> None:
    span: Span = {
        "name": "not a capability",
        "spanId": "x",
        "status": "ok",
        "attributes": {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": "reserve",
            "gen_ai.tool.call.arguments": {"id": "P7", "quantity": 1},
            "gen_ai.tool.call.result": "a string result is not parsed",
        },
    }
    assert mcp_evidence_of([span], FIXTURE["servers"])["calls"] == []
    evidence = mcp_evidence_of(
        [span],
        FIXTURE["servers"],
        {"x": {"server": "catalog", "result": None, "error": True, "turnId": "a1"}},
    )
    assert evidence["calls"] == [
        {
            "id": "x",
            "kind": "tool",
            "server": "catalog",
            "name": "reserve",
            "arguments": {"id": "P7", "quantity": 1},
            "result": None,
            "error": True,
            "turnId": "a1",
        }
    ]
    captured: Any = {**span, "attributes": {**span["attributes"], "server.address": "catalog"}}
    assert (
        mcp_evidence_of([captured], FIXTURE["servers"])["calls"][0]["result"]
        == "a string result is not parsed"
    )
    for status in ("ok", "error"):
        errored: Any = {
            **captured,
            "status": status,
            "attributes": {
                **captured["attributes"],
                "gen_ai.tool.call.result": {"isError": status == "ok"},
            },
        }
        assert mcp_evidence_of([errored], FIXTURE["servers"])["calls"][0]["error"] is True
        assert (
            mcp_evidence_of([errored], FIXTURE["servers"], {"x": {"error": False}})["calls"][0][
                "error"
            ]
            is False
        )


@pytest.mark.parametrize("row", FIXTURE["invalid"], ids=lambda row: row["why"])
def test_invalid_evidence_is_misuse_before_a_model_call(row: dict[str, Any]) -> None:
    value = _base()
    parent = value
    for key in row["path"][:-1]:
        parent = parent[key]
    if row.get("remove"):
        del parent[row["path"][-1]]
    else:
        parent[row["path"][-1]] = row["value"]
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "r", "pass": True})

    judge: Any = metric_judge(mcp_use_v1, model=from_function("fake:judge", reply))
    with pytest.raises(TypeError) as caught:
        asyncio.run(
            judge.score(
                EvalCase("c", "input"),
                {"request": "Task", "answer": "Reply", "mcp": value},
                TrialContext("c", 1, lambda *_: None),
            )
        )
    assert f"evidence.mcp must be valid MCP evidence: {row['reason']} for case c" in str(
        caught.value
    )
    assert error_class(caught.value) == "error"
    assert requests == []


def test_missing_capture_and_invalid_mappings_are_not_invented_results() -> None:
    for recorded in FIXTURE["spans"][:3]:
        missing = copy.deepcopy(recorded)
        missing["attributes"].pop("gen_ai.tool.call.result", None)
        with pytest.raises(TypeError):
            mcp_evidence_of([missing], FIXTURE["servers"])
    span: Span = {
        "name": "x",
        "spanId": "x",
        "status": "ok",
        "attributes": {
            "mcp.method.name": "tools/call",
            "server.address": "catalog",
            "gen_ai.tool.name": "reserve",
            "gen_ai.tool.call.arguments": "NaN",
            "gen_ai.tool.call.result": None,
        },
    }
    with pytest.raises(TypeError, match="call arguments must be JSON text of an object"):
        mcp_evidence_of([span], FIXTURE["servers"])
    pairs: list[tuple[list[Span], dict[str, McpSpanValues]]] = [
        ([], {"unknown": {}}),
        (FIXTURE["spans"][-2:], {"list": {}}),
    ]
    for spans, values in pairs:
        with pytest.raises(TypeError, match="values keys must name selected span IDs"):
            mcp_evidence_of(spans, FIXTURE["servers"], values)
    for bad in [[], {"x": None}, {"x": {"extra": True}}]:
        with pytest.raises(TypeError):
            mcp_evidence_of([span], FIXTURE["servers"], cast(Any, bad))


def test_utf8_boundary_and_depth_are_exact() -> None:
    call: McpCall = copy.deepcopy(FIXTURE["calls"][0])
    call["result"] = ""
    size = len(canonical_json({"servers": FIXTURE["servers"], "calls": [call]}).encode("utf-8"))
    result = "é" * ((65_536 - size) // 2) + "x" * ((65_536 - size) % 2)
    assert (
        mcp_evidence(FIXTURE["servers"], [{**call, "result": result}])["calls"][0]["result"]
        == result
    )
    with pytest.raises(TypeError, match="at most 65536 UTF-8 bytes"):
        mcp_evidence(FIXTURE["servers"], [{**call, "result": result + "x"}])
    assert len(mcp_evidence(FIXTURE["servers"], [{**call, "result": _nested(61)}])["calls"]) == 1
    with pytest.raises(TypeError, match="at most 64 container levels"):
        mcp_evidence(FIXTURE["servers"], [{**call, "result": _nested(62)}])
    cycle: dict[str, Any] = {}
    cycle["self"] = cycle
    for invalid in [float("nan"), float("inf"), "\ud800", cycle, object(), (1, 2)]:
        with pytest.raises(TypeError):
            mcp_evidence(FIXTURE["servers"], [{**call, "result": invalid}])


@pytest.mark.parametrize(
    "row", FIXTURE["recipes"], ids=lambda row: f"{row['metric']}: {row['why']}"
)
def test_metric_verdicts_and_selected_prompt_evidence(row: dict[str, Any]) -> None:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(
            text="", model="fake", json={"reason": row["rationale"], "pass": row["label"]}
        )

    judge: Any = metric_judge(METRICS[row["metric"]], model=from_function("fake:judge", reply))
    result = cast(
        ScoreValue,
        asyncio.run(
            judge.score(
                EvalCase("c", "input"), row["evidence"], TrialContext("c", 1, lambda *_: None)
            )
        ),
    )
    assert result.value == int(row["label"])
    assert result.passed is row["label"]
    assert result.reason == row["rationale"]
    assert judge.version == row["metric"] + "@1"
    assert len(requests) == 1
    prompt = requests[0].messages[1].content
    assert "NOT_SENT" not in prompt
    evidence = row["evidence"]
    positions = {turn["id"]: index for index, turn in enumerate(FIXTURE["conversation"]["turns"])}
    calls = [
        call
        for call in evidence["mcp"]["calls"]
        if "target" not in evidence or positions[call["turnId"]] <= positions[evidence["target"]]
    ]
    assert (
        "<mcp>\n" + canonical_json({"servers": FIXTURE["servers"], "calls": calls}) + "\n</mcp>"
        in prompt
    )
    assert requests[0].json_schema is not None
    assert requests[0].json_schema["name"] == row["metric"]
    if "target" in evidence:
        assert "FUTURE_USER_ONLY" not in prompt
        assert "FUTURE_ANSWER_ONLY" not in prompt


def test_target_orders_calls_and_removes_future_evidence_and_null_means_all() -> None:
    evidence = {
        "conversation": FIXTURE["conversation"],
        "target": "a1",
        "mcp": {"servers": FIXTURE["servers"], "calls": list(reversed(FIXTURE["calls"]))},
    }
    _, requests = _score(evidence, mcp_turn_use_v1)
    prompt = requests[0].messages[1].content
    assert canonical_json({"servers": FIXTURE["servers"], "calls": FIXTURE["calls"][:1]}) in prompt
    assert '"reservation":"R7"' not in prompt
    for target in [None, "absent"]:
        all_evidence = {**evidence, "target": target}
        if target == "absent":
            del all_evidence["target"]
        _, requests = _score(all_evidence, mcp_turn_use_v1)
        assert canonical_json(_base()) in requests[0].messages[1].content


def test_stateful_target_is_read_once_for_conversation_and_mcp_selection() -> None:
    class StatefulEvidence(UserDict[str, object]):
        target_reads = 0

        def __getitem__(self, key: str) -> object:
            if key == "target":
                self.target_reads += 1
                return "a1" if self.target_reads == 1 else "a2"
            return super().__getitem__(key)

    evidence = StatefulEvidence(conversation=FIXTURE["conversation"], target="a1", mcp=_base())
    _, requests = _score(evidence, mcp_turn_use_v1)
    prompt = requests[0].messages[1].content
    assert "I will check stock." in prompt
    assert "I will reserve one P7." not in prompt
    expected_mcp = canonical_json({"servers": FIXTURE["servers"], "calls": FIXTURE["calls"][:1]})
    assert f"<mcp>\n{expected_mcp}\n</mcp>" in prompt
    assert '"reservation":"R7"' not in prompt
    assert evidence.target_reads == 1


def test_future_placement_and_the_whole_conversation_are_validated() -> None:
    for turn_id in ["missing", "u1", None]:
        calls = copy.deepcopy(FIXTURE["calls"])
        calls[2]["turnId"] = turn_id
        if turn_id is None:
            del calls[2]["turnId"]
        with pytest.raises(TypeError, match="each call turnId must name an assistant turn"):
            _score(
                {
                    "conversation": FIXTURE["conversation"],
                    "target": "a1",
                    "mcp": {"servers": FIXTURE["servers"], "calls": calls},
                },
                mcp_turn_use_v1,
            )
    with pytest.raises(TypeError, match=r"evidence\.target"):
        _score(
            {"conversation": FIXTURE["conversation"], "target": "u1", "mcp": _base()},
            mcp_turn_use_v1,
        )
    conversation = copy.deepcopy(FIXTURE["conversation"])
    conversation["turns"][-1]["content"] = 3
    with pytest.raises(TypeError, match=r"evidence\.conversation"):
        _score({"conversation": conversation, "target": "a1", "mcp": _base()}, mcp_turn_use_v1)


@pytest.mark.parametrize("kind", ["misuse", "unreadable", "network"])
def test_misuse_and_failed_or_unreadable_model_calls_are_errors(kind: str) -> None:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        if kind == "network":
            raise RuntimeError("offline")
        return ModelReply(text='{"reason":"r","pass":"true"}', model="fake")

    def task(_: str) -> dict[str, object]:
        return {"request": "Task", "answer": "Reply", "mcp": None if kind == "misuse" else _base()}

    judge = metric_judge(mcp_use_v1, model=from_function("fake:judge", reply))
    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="mcp",
                dataset=Dataset(cases=[EvalCase("c", "input")]),
                task=task,
                scorers=[judge],
            )
        )
    )
    assert run.cases[0].outcome == "error"
    assert len(requests) == (0 if kind == "misuse" else 1)


def test_public_types_and_metric_shapes() -> None:
    evidence = mcp_evidence(FIXTURE["servers"], FIXTURE["calls"])
    assert_type(evidence, McpEvidence)
    assert_type(mcp_use_v1, Metric[_RequestAnswerMcp])
    assert_type(mcp_turn_use_v1, Metric[_ConversationTargetMcp])
    assert_type(mcp_task_completion_v1, Metric[_ConversationMcp])
    assert list(_RequestAnswerMcp.__annotations__) == ["request", "answer", "mcp"]
    assert list(_ConversationTargetMcp.__annotations__) == ["conversation", "target", "mcp"]
    assert list(_ConversationMcp.__annotations__) == ["conversation", "mcp"]
