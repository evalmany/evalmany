"""Select and check the same metric evidence for text and decision clients."""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Mapping, Sequence
from typing import Any, NamedTuple

from trialkit.core import EvalCase, Span
from trialkit.core.adapter import misuse
from trialkit.core.util import canonical_json, describe_value, is_plain_object, trim_text

from ._conversation import (
    NO_CONVERSATION_SNAPSHOT,
    ConversationProblem,
    checked_conversation_turns,
    conversation_value,
)
from ._mcp import McpProblem, read_mcp
from ._trajectory import trajectory_text

# The name of these rules. A metric judge records it as `evidence` in its settings, so that a
# change of a rule shows in `settingsHash`. Change it with the rules, in both languages.
EVIDENCE_RULE = "fields@1"

_JUDGE = "metric_judge"
# What a mapping gives for a field that is not there; a message shows it as `undefined`, as in
# TypeScript.
_MISSING: Any = object()
# Canonical JSON cannot write a lone surrogate. Python holds a valid pair as one code point, so a
# surrogate in a `str` is always a lone one.
_LONE_SURROGATE = re.compile(r"[\ud800-\udfff]")

_Refuse = Callable[[str, str, object], TypeError]


class _JsonPart(NamedTuple):
    """Structured evidence, with the canonical text when validation already produced it."""

    value: object
    text: str | None = None


class _CheckedJson(str):
    """A framed tool or span check already encoded this snapshot."""


_Part = str | _JsonPart
_ReadText = Callable[[str, object, _Refuse], str]
EvidenceSelector = Callable[[EvalCase[Any, Any], Any, Sequence[Span]], dict[str, _Part]]


def _nonblank(place: str, value: object, refuse: _Refuse) -> str:
    if not isinstance(value, str) or not trim_text(value):
        raise refuse(place, "a nonblank string", value)
    return value


def _string(place: str, value: object, refuse: _Refuse) -> str:
    if not isinstance(value, str):
        raise refuse(place, "a string", value)
    return value


def _check_well_formed(place: str, text: str, refuse: _Refuse) -> None:
    """Refuse a text that canonical JSON cannot write."""
    if _LONE_SURROGATE.search(text):
        raise refuse(place, "a string without a lone surrogate", text)


def _sources(place: str, value: object, refuse: _Refuse) -> _JsonPart:
    if not isinstance(value, list | tuple):
        raise refuse(place, "an array of strings", value)
    sources = []
    for index, item in enumerate(value):
        if not isinstance(item, str):
            raise refuse(f"{place}[{index}]", "a string", item)
        _check_well_formed(f"{place}[{index}]", item, refuse)
        sources.append({"id": index + 1, "text": item})
    return _JsonPart(sources)


def _success_criteria(place: str, value: object, refuse: _Refuse) -> str:
    if not isinstance(value, list | tuple) or not value:
        raise refuse(place, "a nonempty array of strings", value)
    lines = []
    for index, item in enumerate(value):
        text = _nonblank(f"{place}[{index}]", item, refuse)
        lines.append(f"{index + 1}. {text}")
    return "\n".join(lines)


def _tools(place: str, value: object, refuse: _Refuse) -> _CheckedJson:
    if not isinstance(value, list | tuple):
        raise refuse(place, "an array of { name, description, inputSchema }", value)
    texts = [_tool(f"{place}[{index}]", item, refuse) for index, item in enumerate(value)]
    return _CheckedJson(f"[{','.join(texts)}]")


def _tool(place: str, item: object, refuse: _Refuse) -> str:
    if not isinstance(item, Mapping):
        raise refuse(place, "an object", item)
    name = _text_member(_nonblank, place, item, "name", refuse)
    description = _text_member(_string, place, item, "description", refuse)
    schema = item.get("inputSchema", _MISSING)
    if not is_plain_object(schema):
        raise refuse(f"{place}.inputSchema", "a JSON object", schema)
    # A tool has its three members and no other key. The depth limit of canonical JSON counts inside
    # the tool, as in TypeScript: the tool is the first level, and the array of tools is not.
    try:
        return canonical_json({"name": name, "description": description, "inputSchema": schema})
    except TypeError as error:
        raise refuse(f"{place}.inputSchema", _schema_rule(str(error)), schema) from None


def _schema_rule(reason: str) -> str:
    """The rule that a schema breaks, from the reason that `canonical_json` gives.

    The words are the same in TypeScript. Any other reason, such as a cycle, is `a JSON object`.
    """
    if reason.endswith("is not valid JSON"):
        return "a JSON object with finite numbers"
    if reason.endswith("a string has a lone surrogate"):
        return "a JSON object without a lone surrogate"
    # The tool is the first level, so the schema has the other 499 that the writer allows.
    if "nested deeper than" in reason:
        return "a JSON object of at most 499 levels"
    return "a JSON object"


def _text_member(
    read: _ReadText, place: str, item: Mapping[Any, Any], key: str, refuse: _Refuse
) -> str:
    """A text member of a tool that canonical JSON can write."""
    member = f"{place}.{key}"
    text = read(member, item.get(key, _MISSING), refuse)
    _check_well_formed(member, text, refuse)
    return text


# How each field of a metric template that the caller gives is read (spec/judge-templates/
# README.md), except `conversation` and `target`, which `_dialogue` reads together. The keys are in
# the order of the specification. `responseA` and `responseB` are the two responses of a pairwise
# template, which has no metric judge: `pairwise_judge` reads `baseline` and `candidate` with
# `read_pair`.
_READERS: Mapping[str, Callable[[str, object, _Refuse], _Part]] = {
    "request": _nonblank,
    "answer": _string,
    "responseA": _string,
    "responseB": _string,
    "sources": _sources,
    "reference": _nonblank,
    "tools": _tools,
    "successCriteria": _success_criteria,
    "plan": _string,
    "planSpanId": _nonblank,
}
# The evidence fields that a template can name. `spans` is the one that the caller does not give:
# a metric that names it grades the spans that the trial recorded.
EVIDENCE_FIELDS: tuple[str, ...] = (*_READERS, "conversation", "target", "mcp", "spans")


def _dialogue(
    evidence: Mapping[Any, Any], refuse: _Refuse, *, with_target: bool
) -> tuple[dict[str, _Part], list[dict[str, Any]], str | None]:
    """Check every turn before selecting the visible prefix and optional target."""
    value = evidence.get("conversation", _MISSING)
    try:
        turns = checked_conversation_turns(value)
    except ConversationProblem as problem:
        received = _MISSING if value is _MISSING else problem.snapshot
        rule = f"a valid conversation: {problem}"
        raise refuse("evidence.conversation", rule, received) from None
    target = evidence.get("target") if with_target else None
    shown = turns
    if target is not None:
        index = next((i for i, turn in enumerate(turns) if turn["id"] == target), None)
        if index is None or turns[index]["role"] != "assistant":
            rule = "the ID of an assistant turn of evidence.conversation"
            raise refuse("evidence.target", rule, target)
        shown = turns[: index + 1]
    parts: dict[str, _Part] = {"conversation": _JsonPart(conversation_value(shown))}
    if with_target:
        parts["target"] = _JsonPart(target)
    return parts, turns, target


def _refusal(prefix: str, case_id: str) -> _Refuse:
    """Makes the misuse error of one case: `<prefix>: <place> must be <rule> for case <id>, got
    <value>`. The trial ends in `error` before the model call.
    """

    def refuse(place: str, rule: str, value: object) -> TypeError:
        message = f"{prefix}: {place} must be {rule} for case {case_id}"
        if value is not NO_CONVERSATION_SNAPSHOT:
            shown = "undefined" if value is _MISSING else describe_value(value)
            message += f", got {shown}"
        return misuse(TypeError(message))

    return refuse


def prepare_evidence(
    version: str,
    fields: tuple[str, ...],
    pick: Callable[[EvalCase[Any, Any], Any], Mapping[str, object]] | None,
) -> EvidenceSelector:
    """Share selection and reference preflight between both metric clients."""
    needs_reference = "reference" in fields

    def select(case: EvalCase[Any, Any], output: Any, spans: Sequence[Span]) -> dict[str, _Part]:
        if pick is not None and needs_reference and case.expected is None:
            raise misuse(
                TypeError(
                    f"{_JUDGE}: {version}: evidence.reference needs an expected value for case "
                    f"{case.id}, got undefined"
                )
            )
        return _read_evidence(
            version, fields, output if pick is None else pick(case, output), case.id, spans
        )

    return select


def render_evidence(evidence: Mapping[str, _Part]) -> dict[str, str]:
    parts: dict[str, str] = {}
    for field, part in evidence.items():
        if isinstance(part, str):
            parts[field] = part
        else:
            parts[field] = part.text if part.text is not None else canonical_json(part.value)
    return parts


def decision_state(evidence: Mapping[str, _Part], rubric: str) -> dict[str, object]:
    state: dict[str, object] = {"rubric": rubric}
    for field, part in evidence.items():
        if isinstance(part, _CheckedJson):
            state[field] = json.loads(part)
        else:
            state[field] = part if isinstance(part, str) else part.value
    return state


def _read_evidence(
    version: str, fields: Sequence[str], evidence: object, case_id: str, spans: Sequence[Span]
) -> dict[str, _Part]:
    """Check fields in template order, reporting the first problem before the call."""
    refuse = _refusal(f"{_JUDGE}: {version}", case_id)
    if not isinstance(evidence, Mapping):
        raise refuse("the evidence", "an object", evidence)
    turns: list[dict[str, Any]] | None = None
    target: str | None = None
    parts: dict[str, _Part] = {}
    for field in fields:
        if field == "spans":
            parts[field] = _CheckedJson(trajectory_text(f"{_JUDGE}: {version}", spans))
        elif field == "conversation":
            dialogue, turns, target = _dialogue(evidence, refuse, with_target="target" in fields)
            parts.update(dialogue)
        elif field == "mcp":
            value = evidence.get(field, _MISSING)
            try:
                selected, text = read_mcp(value, turns, target)
                parts[field] = _JsonPart(selected, text)
            except McpProblem as problem:
                raise refuse("evidence.mcp", f"valid MCP evidence: {problem}", value) from None
        elif field != "target":
            parts[field] = _READERS[field](
                f"evidence.{field}", evidence.get(field, _MISSING), refuse
            )
    return parts


# What `pairwise_judge` reads: the request and the two responses, in the order of its checks.
_PAIR: Mapping[str, _ReadText] = {"request": _nonblank, "baseline": _string, "candidate": _string}


def read_pair(prefix: str, evidence: object, case_id: str) -> dict[str, str]:
    """The `request`, `baseline` and `candidate` of the evidence of a pairwise judge.

    `evidence` must be a mapping, and another key is ignored. A response may be empty or blank,
    and the two may be equal. The first problem raises a misuse error that begins with `prefix`
    (the judge and the template) and names the place, the case and the value.
    """
    refuse = _refusal(prefix, case_id)
    if not isinstance(evidence, Mapping):
        raise refuse("the evidence", "an object", evidence)
    return {
        field: read(f"evidence.{field}", evidence.get(field, _MISSING), refuse)
        for field, read in _PAIR.items()
    }
