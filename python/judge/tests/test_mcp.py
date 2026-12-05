"""Both languages read MCP fixtures. All model calls are local fakes."""

from __future__ import annotations

import asyncio
import copy
import inspect
import json
import sys
from collections import OrderedDict, UserDict
from collections.abc import Iterator
from pathlib import Path
from types import FrameType
from typing import Any, assert_type, cast, get_type_hints

import pytest

from python.core.tests.support import read_spec, revive
from python.judge.tests.support import score_judge
from trialkit.core import (
    Dataset,
    DecisionReply,
    DecisionRequest,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ScoreValue,
    Span,
    TrialContext,
    from_decision_function,
    run_eval,
)
from trialkit.core._errors import error_class, is_misuse, to_error_info
from trialkit.core.internal import validate_spans
from trialkit.core.util import canonical_json
from trialkit.judge import (
    McpCall,
    McpEvidence,
    McpServer,
    McpSpanValues,
    Metric,
    ModelReply,
    ModelRequest,
    from_function,
    mcp_evidence,
    mcp_evidence_of,
    metric_judge,
)
from trialkit.judge._mcp import read_mcp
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
VALID_SPANS = cast("list[Span]", read_spec("fixtures/spans/valid.json"))
INVALID_SPANS = cast("list[dict[str, Any]]", read_spec("fixtures/spans/invalid.json"))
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


def _tool_span(span_id: str, result: Any) -> Span:
    return {
        "name": "call",
        "spanId": span_id,
        "status": "ok",
        "attributes": {
            "mcp.method.name": "tools/call",
            "server.address": "catalog",
            "gen_ai.tool.name": "find",
            "gen_ai.tool.call.arguments": {},
            "gen_ai.tool.call.result": result,
        },
    }


def test_projection_and_app_evidence_are_detached_without_private_or_discovery_data() -> None:
    inputs = copy.deepcopy(FIXTURE)
    assert (
        mcp_evidence_of(inputs["spans"], inputs["servers"], inputs["values"]) == inputs["projected"]
    )
    assert inputs == FIXTURE
    detached = mcp_evidence(inputs["servers"], inputs["calls"])
    detached["servers"][0]["tools"][0]["inputSchema"]["private"] = True
    assert inputs == FIXTURE
    assert mcp_evidence([], []) == {"servers": [], "calls": []}
    assert mcp_evidence_of([], []) == {"servers": [], "calls": []}
    assert mcp_evidence_of(inputs["spans"][-2:], inputs["servers"])["calls"] == []
    assert mcp_evidence(tuple(inputs["servers"]), tuple(inputs["calls"])) == inputs["projected"]
    assert (
        mcp_evidence_of(tuple(inputs["spans"]), inputs["servers"], inputs["values"])
        == inputs["projected"]
    )


@pytest.mark.parametrize("order", ["record first", "result first"])
def test_mcp_keeps_null_span_fields_in_a_shared_result(order: str) -> None:
    first = _tool_span("a", None)
    cast(dict[str, Any], first)["end"] = None
    second = _tool_span("b", first)
    attributes = {"fill": ""}
    pad: Span = {"name": "ignored", "spanId": "pad", "status": "ok", "attributes": attributes}
    spans = [first, second, pad] if order == "record first" else [second, first, pad]
    attributes["fill"] = "x" * (1_048_576 - len(canonical_json(validate_spans(spans))))
    calls = mcp_evidence_of(spans, [])["calls"]
    assert next(call["result"] for call in calls if call["id"] == "b") == first
    attributes["fill"] += "x"
    with pytest.raises(TypeError, match="spans must not exceed 1048576 UTF-8 bytes"):
        mcp_evidence_of(spans, [])


def test_mcp_uses_the_same_valid_span_fixture_as_core() -> None:
    values: dict[str, McpSpanValues] = {"tool-1": {"server": "catalog"}}
    projected = mcp_evidence_of(VALID_SPANS, [], values)
    assert projected == mcp_evidence_of(validate_spans(VALID_SPANS), [], values)
    assert [call["id"] for call in projected["calls"]] == ["tool-1"]


@pytest.mark.parametrize("row", INVALID_SPANS, ids=lambda row: row["problem"])
def test_mcp_refuses_the_invalid_span_fixture(row: dict[str, Any]) -> None:
    core_problem = row["problem"].removeprefix("ctx.span: ")
    with pytest.raises(TypeError) as core:
        validate_spans(revive(row["value"]), "mcp_evidence_of")
    with pytest.raises(TypeError) as projection:
        mcp_evidence_of(revive(row["value"]), [])
    assert str(core.value) == f"mcp_evidence_of: {core_problem}"
    expected = row.get("projectionProblem", core_problem)
    assert str(projection.value) == f"mcp_evidence_of: {expected}"


def test_mcp_uses_stored_dict_list_and_tuple_values() -> None:
    class StoredDict(dict[str, Any]):
        def __getitem__(self, key: str) -> Any:
            raise AssertionError("must not look up a stored key")

    class StoredList(list[Span]):
        def __iter__(self) -> Iterator[Span]:
            raise AssertionError("must not call a list subclass iterator")

    class StoredTuple(tuple[int, ...]):
        def __iter__(self) -> Iterator[int]:
            raise AssertionError("must not call a tuple subclass iterator")

    result = StoredDict(counts=StoredTuple((1, 2)))
    spans = StoredList([cast(Span, StoredDict(_tool_span("a", result)))])
    projected = mcp_evidence_of(spans, [], {"a": {"arguments": result}})
    call = projected["calls"][0]
    assert call["arguments"] == call["result"] == {"counts": [1, 2]}
    assert call["arguments"] is not call["result"]


def test_mcp_names_the_path_of_a_non_dict_mapping() -> None:
    source = _base()
    source["calls"][0]["result"] = {"outer": UserDict(value=1)}
    with pytest.raises(TypeError, match=r"mcp\.calls\[0\]\.result\.outer") as caught:
        mcp_evidence(source["servers"], source["calls"])
    assert error_class(caught.value) == "error"


def test_mcp_refuses_an_overlong_span_list_before_its_records() -> None:
    spans = [cast(Span, object())] * 1_001
    with pytest.raises(TypeError, match="spans length must be at most 1000, got 1001"):
        mcp_evidence_of(spans, [])


@pytest.mark.parametrize("source", ["evidence", "spans"])
def test_mcp_helpers_return_independent_arguments(source: str) -> None:
    shared = {"limit": 5}
    inputs = _base()
    calls = inputs["calls"][:2]
    for call in calls:
        call["arguments"] = shared
    spans: list[Span] = FIXTURE["spans"][:2]
    values: dict[str, McpSpanValues] = {}
    for span in spans:
        span_id = span["spanId"]
        value: McpSpanValues = FIXTURE["values"][span_id].copy()
        value["arguments"] = shared
        values[span_id] = value

    def make() -> McpEvidence:
        if source == "evidence":
            return mcp_evidence(inputs["servers"], calls)
        return mcp_evidence_of(spans, inputs["servers"], values)

    first = make()
    second = make()
    assert len(first["calls"]) == 2
    first["calls"][0]["arguments"]["limit"] = 1
    assert first["calls"][1]["arguments"] == {"limit": 5}
    assert second["calls"][0]["arguments"] == {"limit": 5}
    assert shared == {"limit": 5}


def test_mcp_detaches_a_container_shared_by_overrides_servers_and_spans() -> None:
    shared: dict[str, Any] = {"label": "original"}
    servers = _base()["servers"]
    servers[0]["tools"][0]["inputSchema"] = shared
    projected = mcp_evidence_of([_tool_span("s", shared)], servers, {"s": {"arguments": shared}})
    call = projected["calls"][0]
    schema = projected["servers"][0]["tools"][0]["inputSchema"]
    assert [schema, call["arguments"], call["result"]] == [shared] * 3
    call["arguments"]["label"] = "changed"
    assert [shared, schema, call["result"]] == [{"label": "original"}] * 3


@pytest.mark.parametrize("shared", ["result", "record"])
def test_mcp_span_reuses_a_mapping_already_captured_by_an_override(shared: str) -> None:
    result: OrderedDict[str, int] = OrderedDict(label=1)
    span = _tool_span("s", result)
    arguments = result if shared == "result" else cast(dict[str, Any], span)
    call = mcp_evidence_of([span], [], {"s": {"arguments": arguments}})["calls"][0]
    captured = (
        call["arguments"]
        if shared == "result"
        else call["arguments"]["attributes"]["gen_ai.tool.call.result"]
    )
    assert call["result"] == captured == {"label": 1}
    assert type(call["result"]) is dict
    assert call["result"] is not captured


def test_mcp_selects_calls_using_the_owned_method_string() -> None:
    class Method(str):
        def __eq__(self, other: object) -> bool:
            return type(other) is type(self) and str.__eq__(self, other) is True

        __hash__ = str.__hash__

    span = _tool_span("s", None)
    cast(dict[str, Any], span["attributes"])["mcp.method.name"] = Method("tools/call")
    assert [call["id"] for call in mcp_evidence_of([span], [])["calls"]] == ["s"]


def test_mcp_does_not_call_span_id_subclass_hooks() -> None:
    class Id(str):
        def __len__(self) -> int:
            raise RuntimeError("private length callback")

    assert mcp_evidence_of([_tool_span(Id("s"), None)], [])["calls"][0]["id"] == "s"


def test_mcp_uses_a_stored_key_without_hashing_it_again() -> None:
    armed = False

    class Key(str):
        def __hash__(self) -> int:
            if armed:
                pytest.fail("must not hash a stored key")
            return str.__hash__(self)

    span = dict(_tool_span("s", None))
    span[Key("status")] = span.pop("status")
    armed = True
    assert mcp_evidence_of([cast(Span, span)], [])["calls"][0]["id"] == "s"


def test_mcp_refuses_a_non_dict_override_without_the_callers_exception() -> None:
    try:
        raise RuntimeError("unrelated caller exception")
    except RuntimeError:
        with pytest.raises(TypeError, match="values must be plain JSON data") as caught:
            mcp_evidence_of([], [], cast("dict[str, McpSpanValues]", UserDict({"span": {}})))
    assert caught.value.__context__ is None
    assert caught.value.__cause__ is None
    assert to_error_info(caught.value).cause is None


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
    prefix = '😀\n\u0000"\\'
    call["result"] = prefix
    size = len(canonical_json({"servers": FIXTURE["servers"], "calls": [call]}).encode("utf-8"))
    left = 65_536 - size
    result = prefix + "é" * (left // 2) + "x" * (left % 2)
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
    for invalid in [float("nan"), float("inf"), 10**400, "\ud800", cycle, object()]:
        with pytest.raises(TypeError):
            mcp_evidence(FIXTURE["servers"], [{**call, "result": invalid}])


@pytest.mark.parametrize("kind", ["single", "shared"])
def test_mcp_stops_reading_after_the_byte_limit(kind: str) -> None:
    first_call, last_call = cast(list[McpCall], _base()["calls"])[:2]
    first = {"text": "x" * 65_536 if kind == "single" else "😀" * 8_250}
    result = {"first": first} if kind == "single" else {"first": first, "second": first}
    first_call["result"] = result
    last_call["result"] = object()
    with pytest.raises(TypeError, match="at most 65536 UTF-8 bytes"):
        mcp_evidence([], [first_call, last_call])


def test_projected_mcp_counts_all_calls_before_reading_the_next_span() -> None:
    servers = FIXTURE["servers"]
    empty = mcp_evidence_of([_tool_span("a", ""), _tool_span("b", "")], servers)
    overhead = len(canonical_json(empty).encode("utf-8"))
    first = "é" * 10_000
    second = "x" * (65_536 - overhead - 20_000)
    spans = [_tool_span("a", first), _tool_span("b", second)]
    assert mcp_evidence_of(spans, servers)["calls"][1]["result"] == second
    spans[1] = _tool_span("b", second + "x")
    spans.append(cast(Span, object()))
    with pytest.raises(TypeError, match="at most 65536 UTF-8 bytes"):
        mcp_evidence_of(spans, servers)


def test_mcp_decision_client_gets_independent_arguments() -> None:
    source = _base()
    shared = {"limit": 5}
    for call in source["calls"]:
        call["arguments"] = shared

    def decide(request: DecisionRequest) -> DecisionReply:
        calls = cast(dict[str, Any], request.state)["mcp"]["calls"]
        assert len(calls) >= 2
        calls[0]["arguments"]["limit"] = 1
        assert calls[1]["arguments"]["limit"] == 5
        return DecisionReply(
            "fake",
            [{"kind": "yesNo", "name": q["name"], "probability": 1.0} for q in request.questions],
        )

    judge = metric_judge(mcp_use_v1, decisions=from_decision_function("fake", decide))
    output = {"request": "Task", "answer": "Reply", "mcp": source}
    assert score_judge(judge, output=output).passed
    assert score_judge(judge, output=output).passed
    assert shared == {"limit": 5}


@pytest.mark.parametrize("target", [None, "a1"])
def test_mcp_state_is_detached_from_the_measured_input(target: str | None) -> None:
    value = _base()
    expected = copy.deepcopy(value)
    turns = None if target is None else FIXTURE["conversation"]["turns"]
    if turns is not None:
        expected["calls"] = expected["calls"][:1]
    snapshot, text = read_mcp(value, turns, target)

    value["servers"][0]["name"] = "x" * 70_000
    value["calls"][0]["result"] = "private later value"
    assert len(canonical_json(snapshot).encode("utf-8")) <= 65_536
    assert snapshot == expected
    assert text == (canonical_json(expected) if target is None else None)


def test_mcp_and_conversation_include_the_same_shared_plain_data() -> None:
    shared = {"label": "shared"}
    mcp = _base()
    mcp["calls"][0]["result"] = shared
    conversation = copy.deepcopy(FIXTURE["conversation"])
    conversation["turns"][1]["toolCalls"] = [{"id": "test", "name": "find", "arguments": shared}]
    result, requests = _score(
        {"conversation": conversation, "target": "a1", "mcp": mcp}, mcp_turn_use_v1
    )
    assert result.passed
    assert requests[0].messages[1].content.count('"label":"shared"') == 2


@pytest.mark.parametrize("mutates", ["key", "value"])
def test_mcp_decision_state_does_not_encode_caller_string_subclasses(mutates: str) -> None:
    mcp = _base()
    call = mcp["calls"][-1]
    initial_result = call["result"]
    arguments: dict[str, Any] = {}
    encodes = 0

    class MutatingText(str):
        def encode(self, encoding: str = "utf-8", errors: str = "strict") -> bytes:
            nonlocal encodes
            encodes += 1
            if mutates == "key":
                arguments["argument"] = _nested(62)
            else:
                call["result"] = _nested(62)
            return super().encode(encoding, errors)

    if mutates == "key":
        arguments[MutatingText("argument")] = None
        call["arguments"] = arguments
    else:
        mcp["calls"][0]["name"] = MutatingText(mcp["calls"][0]["name"])
    requests: list[DecisionRequest] = []

    def decide(request: DecisionRequest) -> DecisionReply:
        requests.append(request)
        return DecisionReply(
            "fake",
            [{"kind": "yesNo", "name": q["name"], "probability": 1.0} for q in request.questions],
        )

    judge = metric_judge(mcp_use_v1, decisions=from_decision_function("fake", decide))
    result = score_judge(judge, output={"request": "Task", "answer": "Reply", "mcp": mcp})
    assert result.passed
    assert len(requests) == 1
    state = cast(dict[str, Any], requests[0].state)
    assert state["mcp"]["calls"][-1]["result"] == initial_result
    if mutates == "key":
        assert state["mcp"]["calls"][-1]["arguments"] == {"argument": None}
    assert encodes == 0


@pytest.mark.parametrize("value", [2**53 + 1, 2**60])
def test_mcp_helper_and_decision_client_preserve_accepted_integers(value: int) -> None:
    mcp = _base()
    mcp["calls"][0]["result"] = value
    owned = mcp_evidence(mcp["servers"], mcp["calls"])
    seen: list[object] = []

    def decide(request: DecisionRequest) -> DecisionReply:
        seen.append(cast(dict[str, Any], request.state)["mcp"])
        return DecisionReply(
            "fake",
            [{"kind": "yesNo", "name": q["name"], "probability": 1.0} for q in request.questions],
        )

    judge = metric_judge(mcp_use_v1, decisions=from_decision_function("fake", decide))
    result = score_judge(judge, output={"request": "Task", "answer": "Reply", "mcp": owned})
    assert result.passed
    assert seen == [owned]
    assert owned["calls"][0]["result"] == value
    assert mcp["calls"][0]["result"] == value


def test_mcp_projection_preserves_nested_captured_integers() -> None:
    result: dict[str, Any] = {"counts": [2**53 + 1, 2**60]}
    span: Span = {
        "name": "reserve",
        "spanId": "reserve",
        "status": "ok",
        "attributes": {
            "server.address": "catalog",
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": "reserve",
            "gen_ai.tool.call.arguments": {},
            "gen_ai.tool.call.result": result,
        },
    }
    assert mcp_evidence_of([span], [])["calls"][0]["result"] == result


def test_mcp_materialization_does_not_spend_the_recursion_budget() -> None:
    mcp = _base()
    result: Any = 1
    for _ in range(61):
        result = [result]
    mcp["calls"][0]["result"] = result
    previous = sys.getrecursionlimit()
    try:
        sys.setrecursionlimit(len(inspect.stack(0)) + 60)
        owned = mcp_evidence(mcp["servers"], mcp["calls"])
    finally:
        sys.setrecursionlimit(previous)
    copied: Any = owned["calls"][0]["result"]
    assert copied is not result
    for _ in range(61):
        (copied,) = copied
    assert copied == 1


@pytest.mark.parametrize("port", ["text", "decisions"])
def test_mcp_counts_bytes_in_calls_excluded_by_target(port: str) -> None:
    mcp = _base()
    for call in mcp["calls"]:
        if call["id"] == "receipt":
            call["result"] = "é" * 32_768

    def generate(_: ModelRequest) -> ModelReply:
        pytest.fail("unreadable MCP must not reach the model")

    def decide(_: DecisionRequest) -> DecisionReply:
        pytest.fail("unreadable MCP must not reach the decision client")

    judge = (
        metric_judge(mcp_turn_use_v1, model=from_function("fake", generate))
        if port == "text"
        else metric_judge(mcp_turn_use_v1, decisions=from_decision_function("fake", decide))
    )
    with pytest.raises(TypeError, match="at most 65536 UTF-8 bytes") as caught:
        score_judge(
            judge, output={"conversation": FIXTURE["conversation"], "target": "a1", "mcp": mcp}
        )
    assert error_class(caught.value) == "error"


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
    assert judge.version == row["metric"] + "@1:reply2"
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


@pytest.mark.parametrize("source", ["field", "picker", "infrastructure", "misuse"])
def test_mcp_rejects_a_non_dict_envelope_and_classifies_picker_throws(source: str) -> None:
    def pick(*_: object) -> Any:
        if source == "picker":
            raise RuntimeError("picker unavailable")
        if source == "infrastructure":
            raise InfrastructureError("picker unavailable")
        if source == "misuse":
            mcp_evidence([], [cast(McpCall, {})])
        return UserDict({"request": "Task", "answer": "Reply"})

    def generate(_: ModelRequest) -> ModelReply:
        pytest.fail("unreadable evidence must not reach the model")

    judge = metric_judge(mcp_use_v1, model=from_function("fake", generate), evidence=pick)
    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="MCP evidence boundary",
                dataset=Dataset(cases=[EvalCase("c", "input")]),
                task=lambda _: "unused",
                scorers=[judge],
            )
        )
    )
    trial = run.cases[0].trials[0]
    if source == "picker":
        assert trial.outcome == "fail"
        assert trial.scores[0].reason == "picker unavailable"
    elif source != "field":
        assert trial.outcome == "error"
        assert trial.error_class == source
        assert not trial.scores
    else:
        assert trial.outcome == "error"
        assert trial.error_class == "misuse"
        assert trial.error is not None
        assert "evidence must be plain JSON data" in trial.error.message
        assert trial.error.cause is None
        assert not trial.scores


@pytest.mark.parametrize("place", ["envelope", "result"])
def test_mcp_refuses_a_dict_changed_during_capture(place: str) -> None:
    result = {"one": 1, "two": 2}
    mcp = _base()
    mcp["calls"][0]["result"] = result
    output: dict[str, Any] = {"request": "Task", "answer": "Reply", "mcp": mcp}
    changed = output if place == "envelope" else result
    previous = sys.getprofile()

    def mutate(frame: FrameType, event: str, function: object) -> None:
        if event != "c_call":
            return
        if function is next:
            visit = frame.f_locals.get("visit")
            ready = visit is not None and visit.source is changed and visit.index > 0
        elif function is issubclass:
            scope = frame.f_locals
            ready = scope.get("evidence") is changed and "key" in scope
        else:
            return
        if ready:
            sys.setprofile(previous)
            changed["later"] = 3

    def generate(_: ModelRequest) -> ModelReply:
        pytest.fail("changed evidence must not reach the model")

    judge = metric_judge(mcp_use_v1, model=from_function("fake", generate))
    path = r"evidence\.mcp.*mcp\.calls\[0\]\.result" if place == "result" else "evidence"

    async def score() -> None:
        ctx = TrialContext("c", 1, lambda *_: None)
        pending = judge.score(EvalCase("c", "input"), output, ctx)
        if inspect.isawaitable(pending):
            await pending

    async def check() -> None:
        try:
            raise RuntimeError("unrelated caller exception")
        except RuntimeError:
            try:
                sys.setprofile(mutate)
                with pytest.raises(TypeError, match=f"{path}.*chang.*snapshot") as caught:
                    await score()
            finally:
                sys.setprofile(previous)
        assert "later" in changed
        assert is_misuse(caught.value)
        assert caught.value.__context__ is None
        assert caught.value.__cause__ is None

    asyncio.run(check())


def test_mcp_helper_types_name_the_accepted_containers() -> None:
    app = get_type_hints(mcp_evidence)
    projection = get_type_hints(mcp_evidence_of)
    assert app["servers"] == projection["servers"] == (list[McpServer] | tuple[McpServer, ...])
    assert app["calls"] == (list[McpCall] | tuple[McpCall, ...])
    assert projection["spans"] == (list[Span] | tuple[Span, ...])
    assert projection["values"] == (dict[str, McpSpanValues] | None)
    assert get_type_hints(McpCall)["arguments"] == dict[str, Any]
    assert get_type_hints(McpSpanValues)["arguments"] == (dict[str, Any] | str)


def test_public_types_and_metric_shapes() -> None:
    evidence = mcp_evidence(FIXTURE["servers"], FIXTURE["calls"])
    assert_type(evidence, McpEvidence)
    assert_type(evidence["servers"][0]["tools"][0]["inputSchema"], dict[str, Any])
    assert_type(mcp_use_v1, Metric[_RequestAnswerMcp])
    assert_type(mcp_turn_use_v1, Metric[_ConversationTargetMcp])
    assert_type(mcp_task_completion_v1, Metric[_ConversationMcp])
    assert list(_RequestAnswerMcp.__annotations__) == ["request", "answer", "mcp"]
    assert list(_ConversationTargetMcp.__annotations__) == ["conversation", "target", "mcp"]
    assert list(_ConversationMcp.__annotations__) == ["conversation", "mcp"]
