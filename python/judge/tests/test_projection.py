"""retrieval_turns and tool_decisions: the shared fixture, and evidence that a metric reads."""

from __future__ import annotations

import asyncio
import copy
import json
from collections.abc import Callable
from pathlib import Path
from types import MappingProxyType
from typing import Any, cast

import pytest

from trialkit.core import EvalCase, Span
from trialkit.core._errors import error_class
from trialkit.judge import (
    Conversation,
    LabeledOutput,
    ModelReply,
    ModelRequest,
    calibrate,
    from_function,
    metric_judge,
    retrieval_turns,
    tool_decisions,
)
from trialkit.judge.metrics import context_ranking_v1, faithfulness_v1, tool_appropriateness_v1

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = json.loads((ROOT / "spec/fixtures/conversation-projection.json").read_text("utf-8"))
BASE: dict[str, Any] = {key: FIXTURE[key] for key in ("conversation", "spans", "references")}
# The name that the messages of a function show where the fixture has `{fn}`.
NAMES = {"retrievalTurns": "retrieval_turns", "toolDecisions": "tool_decisions"}


def _run(fn: str, inputs: dict[str, Any], *, references: bool) -> Any:
    """Calls the function of a row. `retrieval_turns` gets `references` only when asked."""
    if fn == "toolDecisions":
        return tool_decisions(inputs["conversation"], inputs["spans"])
    if references:
        return retrieval_turns(inputs["conversation"], inputs["references"])
    return retrieval_turns(inputs["conversation"])


def _edit(value: Any, edit: dict[str, Any]) -> None:
    """Applies an edit of a row: a `set`, or a `delete` of a key or of an array element."""
    *parents, last = edit["path"]
    for key in parents:
        value = value[key]
    if "set" in edit:
        value[last] = edit["set"]
    else:
        del value[last]


def test_the_base_input_gives_the_evidence_that_the_fixture_pins() -> None:
    assert retrieval_turns(BASE["conversation"]) == FIXTURE["retrievalTurns"]
    with_references = retrieval_turns(BASE["conversation"], BASE["references"])
    assert with_references == FIXTURE["referencedRetrievalTurns"]
    assert tool_decisions(BASE["conversation"], BASE["spans"]) == FIXTURE["toolDecisions"]


@pytest.mark.parametrize("row", FIXTURE["variants"], ids=lambda row: row["why"])
def test_valid_variants(row: dict[str, Any]) -> None:
    inputs = {**BASE, **{key: row[key] for key in BASE if key in row}}
    if row["fn"] == "retrievalTurns" and "references" in row:
        # A row with `references` passes it as the second argument, also when it is `null`.
        result = retrieval_turns(inputs["conversation"], row["references"])
    else:
        result = _run(row["fn"], inputs, references=False)
    assert result == row["expected"]


@pytest.mark.parametrize("row", FIXTURE["invalid"], ids=lambda row: row["why"])
def test_invalid_input_is_misuse_with_the_pinned_message(row: dict[str, Any]) -> None:
    inputs = copy.deepcopy(BASE)
    for edit in row["edits"]:
        _edit(inputs, edit)
    with pytest.raises(TypeError) as caught:
        _run(row["fn"], inputs, references=row.get("references", False))
    assert str(caught.value) == row["error"].replace("{fn}", NAMES[row["fn"]])
    assert error_class(caught.value) == "error"


def test_the_inputs_are_not_changed() -> None:
    conversation = copy.deepcopy(BASE["conversation"])
    spans = copy.deepcopy(BASE["spans"])
    retrieval_turns(conversation, BASE["references"])
    tool_decisions(conversation, spans)
    assert conversation == BASE["conversation"]
    assert spans == BASE["spans"]


def _aliased_conversation() -> Conversation:
    row = FIXTURE["sharedSnapshots"]
    conversation: Conversation = copy.deepcopy(BASE["conversation"])
    source = conversation["turns"][row["sourceTurn"]]
    target = conversation["turns"][row["targetTurn"]]
    source["availableTools"][0]["inputSchema"] = copy.deepcopy(row["schema"])
    target["availableTools"] = source["availableTools"]
    target["retrievedContexts"] = source["retrievedContexts"]
    return conversation


def test_shared_source_snapshots_are_independent_in_each_result() -> None:
    conversation = _aliased_conversation()
    first, second = retrieval_turns(conversation)
    initial = first["sources"][0]
    first["sources"][0] = "edited"
    assert second["sources"][0] == initial
    source = conversation["turns"][FIXTURE["sharedSnapshots"]["sourceTurn"]]
    assert source["retrievedContexts"][0] == initial


def test_shared_tool_snapshots_are_independent_in_each_result() -> None:
    conversation = _aliased_conversation()
    first, second, _ = tool_decisions(conversation, BASE["spans"])
    first["tools"][0]["inputSchema"]["properties"]["id"]["type"] = "number"
    row = FIXTURE["sharedSnapshots"]
    source = conversation["turns"][row["sourceTurn"]]
    assert second["tools"][0]["inputSchema"] == row["schema"]
    assert source["availableTools"][0]["inputSchema"] == row["schema"]


def test_a_tuple_of_spans_and_any_mapping_of_references_are_valid() -> None:
    references = MappingProxyType(BASE["references"])
    assert retrieval_turns(BASE["conversation"], references) == FIXTURE["referencedRetrievalTurns"]
    assert tool_decisions(BASE["conversation"], tuple(BASE["spans"])) == FIXTURE["toolDecisions"]


@pytest.mark.parametrize("optional", ["absent", "null"])
def test_tool_decisions_counts_only_recorded_span_fields(optional: str) -> None:
    dialogue: Conversation = {
        "turns": [
            {"id": "u", "role": "user", "content": "q"},
            {
                "id": "a",
                "role": "assistant",
                "content": "a",
                "availableTools": [],
                "spanIds": ["s"],
            },
        ]
    }
    attributes = {"fill": ""}
    span: dict[str, Any] = {"name": "step", "spanId": "s", "status": "ok", "attributes": attributes}
    limit = 1_048_576
    attributes["fill"] = "x" * (limit - len(json.dumps([span], separators=(",", ":"))))
    if optional == "null":
        span.update(parentSpanId=None, start=None, end=None)
    recorded = tool_decisions(dialogue, [cast(Span, span)])[0]["spans"]
    assert set(recorded[0]) == {"attributes", "name", "spanId", "status"}
    assert len(json.dumps(recorded, separators=(",", ":"))) == limit
    attributes["fill"] += "x"
    with pytest.raises(TypeError, match="spans must not exceed 1048576 UTF-8 bytes"):
        tool_decisions(dialogue, [cast(Span, span)])


def test_projection_and_calibration_read_stored_span_containers() -> None:
    class StoredSpan(dict[str, Any]):
        def get(self, key: str, default: Any = None) -> Any:
            pytest.fail("must not call get on the span")

    class StoredSpans(list[Any]):
        def __iter__(self) -> Any:
            pytest.fail("must not call the span iterator")

    spans = StoredSpans([StoredSpan(span) for span in BASE["spans"]])
    assert tool_decisions(BASE["conversation"], spans) == FIXTURE["toolDecisions"]
    requests: list[ModelRequest] = []
    judge = metric_judge(tool_appropriateness_v1, model=from_function("fake", _model(requests)))
    decision = FIXTURE["toolDecisions"][0]
    labeled = LabeledOutput(
        EvalCase("span", "input"),
        {"request": decision["request"], "tools": decision["tools"]},
        label=True,
        spans=StoredSpans([StoredSpan(span) for span in decision["spans"]]),
    )
    report = asyncio.run(calibrate(judge, [labeled]))
    assert report.n == len(requests) == 1


def _model(requests: list[ModelRequest]) -> Callable[[ModelRequest], ModelReply]:
    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "r", "pass": True})

    return generate


def test_each_retrieval_turn_is_the_evidence_of_a_grounding_metric() -> None:
    requests: list[ModelRequest] = []
    model = from_function("fake:judge", _model(requests))
    turns = retrieval_turns(BASE["conversation"], BASE["references"])
    for metric in (faithfulness_v1, context_ranking_v1):
        labeled = [
            LabeledOutput(EvalCase(turn["turnId"], "input"), turn, label=True) for turn in turns
        ]
        report = asyncio.run(calibrate(metric_judge(metric, model=model), labeled, concurrency=1))
        assert (report.n, report.errors) == (2, [])
    first, second, third, fourth = (request.messages[1].content for request in requests)
    # Each prompt holds the snapshot of its turn alone and the dialogue before it. `turnId` is not a
    # field that a metric reads, and `reference` is read only by the metric that declares it.
    assert '<sources>\n[{"id":1,"text":"EARLIER_ONLY"}]\n</sources>' in first
    assert "<answer>\nCURRENT_ANSWER\n</answer>" in second
    assert "EARLIER_ONLY" not in second
    assert "<reference>\nFirst reference.\n</reference>" in third
    assert "<reference>\nSecond reference.\n</reference>" in fourth
    for prompt in (first, second, third, fourth):
        assert "FUTURE_PRIVATE" not in prompt
        assert "turnId" not in prompt
    assert "<reference>" not in first
    assert "<answer>" not in third


def test_each_tool_decision_is_the_evidence_and_the_spans_of_a_calibration_item() -> None:
    requests: list[ModelRequest] = []
    judge = metric_judge(
        tool_appropriateness_v1, model=from_function("fake:judge", _model(requests))
    )
    labeled = [
        LabeledOutput(
            EvalCase(decision["turnId"], "input"), decision, label=True, spans=decision["spans"]
        )
        for decision in tool_decisions(BASE["conversation"], BASE["spans"])
    ]
    report = asyncio.run(calibrate(judge, labeled, concurrency=1))
    assert (report.n, report.errors) == (3, [])
    first, second, third = (request.messages[1].content for request in requests)
    # A decision grades its own spans: its call and result, never another decision's, and a parent
    # that it does not map is gone. The `spans` key of the evidence is not read.
    assert '"spanId":"dec1"' in first
    assert '"spanId":"call1"' in first
    assert '"spanId":"dec2"' in second
    assert '"spanId":"call1"' not in second
    assert "outside" not in second
    assert '"spanId":"dec3"' in third
    assert "<tools>\n[]\n</tools>" in second
