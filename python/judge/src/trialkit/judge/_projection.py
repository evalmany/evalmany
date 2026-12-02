"""The evidence of each assistant decision of a conversation, for the metrics that grade one.

`retrieval_turns` gives the evidence of the retrieval metrics, such as `faithfulness_v1`, and
`tool_decisions` gives the evidence of `tool_appropriateness_v1`.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, NamedTuple, NotRequired, TypedDict, cast

from trialkit.core import Span
from trialkit.core.adapter import misuse
from trialkit.core.internal import validate_spans
from trialkit.core.util import canonical_json, describe_value, is_plain_object, trim_text

from ._conversation import (
    _MAX_CONVERSATION_DEPTH,
    Conversation,
    ConversationProblem,
    _Tool,
    checked_conversation_turns,
    conversation_text,
)
from ._snapshot import NO_SNAPSHOT, JsonSnapshot, raise_refusal, snapshot_spans

# What a message shows as `undefined`: a key that is not there, as in TypeScript.
_MISSING: Any = object()


class RetrievalTurn(TypedDict):
    """The evidence of one assistant turn that has a retrieval snapshot.

    `turnId` names the turn, and no metric reads it. `reference` is there only when you gave
    `references`.
    """

    turnId: str
    # The conversation before the turn, as the `conversation` field of a metric shows it.
    request: str
    # What the turn said. It can be empty.
    answer: str
    # The snapshot of the turn alone, as it is: blank and duplicate entries stay.
    sources: list[str]
    reference: NotRequired[str]


class ToolDecision(TypedDict):
    """The evidence of one assistant decision, for `tool_appropriateness_v1`.

    The metric reads `request` and `tools`. It also grades the `spans` of the decision, which a
    judge reads from the trial, not from the evidence: record them with `ctx.span`, or give them to
    `calibrate` as `spans`.
    """

    turnId: str
    # The conversation before the decision, as the `conversation` field of a metric shows it.
    request: str
    # The `availableTools` snapshot of the decision.
    tools: list[_Tool]
    # The spans that the decision and the results of its calls map, in record order.
    spans: list[Span]


def _refuse(fn: str, rule: str, value: object = _MISSING) -> TypeError:
    """The error for an argument that breaks a rule: `<function>: <rule>, got <value>`.

    It is misuse, so a trial that calls the function ends in `error`. Without a `value` the
    message says `undefined`.
    """
    if value is NO_SNAPSHOT:
        return misuse(TypeError(f"{fn}: {rule}"))
    shown = "undefined" if value is _MISSING else describe_value(value)
    return misuse(TypeError(f"{fn}: {rule}, got {shown}"))


def _turns_of(fn: str, conversation: object) -> list[dict[str, Any]]:
    """The turns of a valid conversation."""
    try:
        return checked_conversation_turns(conversation)
    except ConversationProblem as problem:
        rule = f"conversation must be a valid conversation: {problem}"
        refusal = _refuse(fn, rule, problem.snapshot)
    return raise_refusal(refusal)


def retrieval_turns(
    conversation: Conversation, references: Mapping[str, str] | None = None
) -> list[RetrievalTurn]:
    """The evidence of each assistant turn that has a `retrievedContexts` snapshot, in order.

    An empty snapshot counts, and a turn without the field has no retrieval to grade. Each result
    has the full dialogue before the turn as `request`, the snapshot of the turn alone as `sources`
    and its content as `answer`: earlier snapshots are never pooled, and no later turn is shown.
    Give a result to a metric as it is, for example
    `await score(metric_judge(faithfulness_v1, model=model), turn)`, and keep each verdict apart.

    With `references` (the factual reference answer of each turn, by turn ID), each result also has
    `reference`, for `context_ranking_v1` and `reference_coverage_v1`. A turn without a nonblank
    reference is misuse. So is a conversation that is invalid or has no turn with a snapshot.
    """
    fn = "retrieval_turns"
    turns = _turns_of(fn, conversation)
    if references is not None and not is_plain_object(references):
        raise _refuse(fn, "references must be an object of reference texts by turn ID", references)
    found = [
        (index, turn)
        for index, turn in enumerate(turns)
        if turn["role"] == "assistant" and "retrievedContexts" in turn
    ]
    if not found:
        rule = "conversation must have an assistant turn with retrievedContexts"
        raise _refuse(fn, rule, {"turns": turns})
    result: list[RetrievalTurn] = []
    for index, turn in found:
        evidence: RetrievalTurn = {
            "turnId": turn["id"],
            "request": conversation_text(turns[:index]),
            "answer": turn["content"],
            "sources": list(turn["retrievedContexts"]),
        }
        if references is not None:
            evidence["reference"] = _reference_of(fn, references, turn["id"])
        result.append(evidence)
    return result


def _reference_of(fn: str, references: Mapping[str, Any], turn_id: str) -> str:
    """The nonblank reference of a turn."""
    value = references.get(turn_id, _MISSING)
    if not isinstance(value, str) or not trim_text(value):
        raise _refuse(fn, f"references[{describe_value(turn_id)}] must be a nonblank string", value)
    return value


def tool_decisions(conversation: Conversation, spans: Sequence[Span]) -> list[ToolDecision]:
    """The evidence of each assistant decision, also one without a call, in order.

    Each result has the full dialogue before the decision as `request`, the `availableTools` of the
    decision as `tools`, and the spans that the decision and its tool results map through `spanIds`,
    in the order of `spans`. A span whose parent is not among them has no parent. Give the evidence
    to `tool_appropriateness_v1` as it is, in a trial that records the `spans` of its decision. Keep
    each verdict apart.

    `spans` are the recorded spans of the whole conversation, valid as `ctx.span` takes them. The
    mapping of every decision is checked, not only of the one that you use: each decision needs its
    `availableTools` and `spanIds`, each result of its calls needs `spanIds`, no other assistant
    turn maps one of these spans, and every mapped span must be in `spans`. Each call of the
    decision needs a span with its ID (`gen_ai.tool.call.id`) that is an `execute_tool` span of the
    same tool with the same arguments (compared as canonical JSON), and a mapped span that names a
    call must belong to one of the calls of its decision. Any other conversation or spans is
    misuse.
    """
    fn = "tool_decisions"
    turns = _turns_of(fn, conversation)
    if not issubclass(type(spans), list | tuple):
        raise _refuse(fn, "spans must be a nonempty array", spans)
    inputs = snapshot_spans(spans, fn)
    if not inputs:
        raise _refuse(fn, "spans must be a nonempty array", inputs)
    recorded = validate_spans(inputs, fn)
    mappings = _index_mappings(turns)
    decisions: list[ToolDecision] = []
    for index, turn in enumerate(turns):
        if turn["role"] != "assistant":
            continue
        if "availableTools" not in turn:
            label = f"availableTools of assistant turn {describe_value(turn['id'])}"
            raise _refuse(fn, f"{label} must be an array of tools")
        decisions.append(
            {
                "turnId": turn["id"],
                "request": conversation_text(turns[:index]),
                "tools": JsonSnapshot().read(
                    turn["availableTools"], "availableTools", _MAX_CONVERSATION_DEPTH
                ),
                "spans": _mapped_spans(fn, recorded, turn, mappings[turn["id"]]),
            }
        )
    return decisions


class _Owner(NamedTuple):
    order: int
    decision: dict[str, Any]


class _Mapping(TypedDict):
    ids: dict[str, None]
    results: list[dict[str, Any]]
    conflict: NotRequired[tuple[_Owner, str]]


def _index_mappings(turns: Sequence[dict[str, Any]]) -> dict[str, _Mapping]:
    """Collect ownership without reporting later local errors before an earlier decision."""
    mappings: dict[str, _Mapping] = {}
    calls: dict[str, _Mapping] = {}
    for turn in turns:
        if turn["role"] != "assistant":
            continue
        mapping: _Mapping = {"ids": dict.fromkeys(turn.get("spanIds", [])), "results": []}
        mappings[turn["id"]] = mapping
        for call in turn.get("toolCalls", []):
            calls[call["id"]] = mapping
    for turn in turns:
        if turn["role"] != "tool":
            continue
        mapping = calls[turn["callId"]]
        mapping["results"].append(turn)
        mapping["ids"].update(dict.fromkeys(turn.get("spanIds", [])))
    owners = _index_span_owners(turns, mappings)
    for turn_id, mapping in mappings.items():
        conflict = _span_conflict(turn_id, mapping["ids"], owners)
        if conflict is not None:
            mapping["conflict"] = conflict
    return mappings


def _index_span_owners(
    turns: Sequence[dict[str, Any]], mappings: Mapping[str, _Mapping]
) -> dict[str, list[_Owner]]:
    """The first two distinct owners suffice to find the first owner other than oneself."""
    owners: dict[str, list[_Owner]] = {}
    for order, decision in enumerate(turns):
        if decision["role"] != "assistant":
            continue
        owner = _Owner(order, decision)
        for span_id in mappings[decision["id"]]["ids"]:
            entries = owners.get(span_id)
            if entries is None:
                owners[span_id] = [owner]
            elif len(entries) < 2:
                entries.append(owner)
    return owners


def _span_conflict(
    turn_id: str, ids: Mapping[str, None], owners: Mapping[str, list[_Owner]]
) -> tuple[_Owner, str] | None:
    """Preserve the first other decision and, within it, the current decision's ID order."""
    conflict: tuple[_Owner, str] | None = None
    for span_id in ids:
        entries = owners[span_id]
        owner = (
            entries[0]
            if entries[0].decision["id"] != turn_id
            else (entries[1] if len(entries) > 1 else None)
        )
        if owner is not None and (conflict is None or owner.order < conflict[0].order):
            conflict = owner, span_id
    return conflict


def _mapped_spans(
    fn: str, recorded: Sequence[Span], decision: dict[str, Any], mapping: _Mapping
) -> list[Span]:
    """The spans of one decision: its own and those of the results of its calls, in record order."""
    ids, results = _mapping_of(fn, decision, mapping)
    selected = [span for span in recorded if span["spanId"] in ids]
    found = {span["spanId"] for span in selected}
    missing = next((span_id for span_id in ids if span_id not in found), None)
    if missing is not None:
        rule = (
            f"spans must have the span {describe_value(missing)} that "
            f"assistant turn {describe_value(decision['id'])} maps"
        )
        raise _refuse(fn, rule, [span["spanId"] for span in recorded])
    _check_calls(fn, decision, selected)
    _check_mapped_spans(fn, decision, selected)
    _check_results(fn, results, selected)
    return [_without_foreign_parent(span, ids) for span in selected]


def _without_foreign_parent(span: Span, ids: Mapping[str, None]) -> Span:
    """The span, without its parent when the parent is not one of `ids`.

    A span of a trial is immutable, so the span without a parent is a copy.
    """
    if "parentSpanId" not in span or span["parentSpanId"] in ids:
        return span
    return cast("Span", {key: value for key, value in span.items() if key != "parentSpanId"})


def _mapping_of(
    fn: str, decision: dict[str, Any], mapping: _Mapping
) -> tuple[dict[str, None], list[dict[str, Any]]]:
    """What a decision maps, once it has `spanIds`, its results have them, and no other decision
    maps them: the span IDs in order, and the tool results of its calls.
    """
    label = f"assistant turn {describe_value(decision['id'])}"
    if not decision.get("spanIds"):
        raise _refuse(
            fn, f"spanIds of {label} must be a nonempty array", decision.get("spanIds", _MISSING)
        )
    ids, results = mapping["ids"], mapping["results"]
    for result in results:
        if not result.get("spanIds"):
            raise _refuse(
                fn,
                f"spanIds of tool turn {describe_value(result['id'])} must be a nonempty array",
                result.get("spanIds", _MISSING),
            )
    conflict = mapping.get("conflict")
    if conflict is not None:
        owner, shared = conflict
        rule = (
            f"spanIds of assistant turn {describe_value(owner.decision['id'])} "
            f"must not include a span that {label} maps"
        )
        raise _refuse(fn, rule, shared)
    return ids, results


def _check_calls(fn: str, decision: Mapping[str, Any], selected: Sequence[Span]) -> None:
    """Each call of the decision has a span that is its `execute_tool` span: same tool, same
    arguments.
    """
    for call in decision.get("toolCalls", []):
        named = [
            span for span in selected if span["attributes"].get("gen_ai.tool.call.id") == call["id"]
        ]
        wrong = next((span for span in named if not _is_call_span(span["attributes"], call)), None)
        if wrong is not None:
            rule = (
                f"span {describe_value(wrong['spanId'])} must be the execute_tool span of "
                f"tool call {describe_value(call['id'])} of "
                f"assistant turn {describe_value(decision['id'])}, "
                "with the same tool name and arguments"
            )
            raise _refuse(fn, rule, wrong["attributes"])
        if not named:
            rule = (
                f"the mapped spans of assistant turn {describe_value(decision['id'])} "
                f"must have a span for tool call {describe_value(call['id'])}"
            )
            raise _refuse(fn, rule, [span["spanId"] for span in selected])


def _is_call_span(attributes: Mapping[str, Any], call: Mapping[str, Any]) -> bool:
    """The span of a call: an `execute_tool` operation of the same tool, with the same JSON
    arguments. Canonical JSON compares them, so `1` and `true` differ, and `1.0` is `1`. Arguments
    that it cannot write (a lone surrogate in a string) are not the arguments of the call, so such
    a span is refused like any other span that does not match.
    """
    if (
        attributes.get("gen_ai.operation.name") != "execute_tool"
        or attributes.get("gen_ai.tool.name") != call["name"]
        or "gen_ai.tool.call.arguments" not in attributes
    ):
        return False
    try:
        return canonical_json(attributes["gen_ai.tool.call.arguments"]) == canonical_json(
            call["arguments"]
        )
    except TypeError:
        return False


def _check_mapped_spans(fn: str, decision: Mapping[str, Any], selected: Sequence[Span]) -> None:
    """A mapped span that is a tool span, or names a call, belongs to a call of the decision."""
    call_ids = {call["id"] for call in decision.get("toolCalls", [])}
    for span in selected:
        attributes = span["attributes"]
        call_id = attributes.get("gen_ai.tool.call.id", _MISSING)
        is_tool = (
            attributes.get("gen_ai.operation.name") == "execute_tool"
            or "gen_ai.tool.call.id" in attributes
        )
        if is_tool and not (isinstance(call_id, str) and call_id in call_ids):
            rule = (
                f"mapped span {describe_value(span['spanId'])} of "
                f"assistant turn {describe_value(decision['id'])} "
                "must be the span of one of its tool calls"
            )
            raise _refuse(fn, rule, call_id)


def _check_results(fn: str, results: Sequence[Mapping[str, Any]], selected: Sequence[Span]) -> None:
    """Each result of a call names a mapped span of that call."""
    for result in results:
        mapped = any(
            span["spanId"] in result["spanIds"]
            and span["attributes"].get("gen_ai.tool.call.id") == result["callId"]
            for span in selected
        )
        if not mapped:
            rule = (
                f"spanIds of tool turn {describe_value(result['id'])} "
                f"must name the span of its tool call {describe_value(result['callId'])}"
            )
            raise _refuse(fn, rule, result["spanIds"])
