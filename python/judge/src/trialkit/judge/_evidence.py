"""The evidence of the judges that read fields: what each field must be, and the text it becomes."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from trialkit.core import Span
from trialkit.core.adapter import misuse
from trialkit.core.util import canonical_json, describe_value, is_plain_object, trim_text

from ._conversation import ConversationProblem, conversation_text, read_conversation
from ._mcp import McpProblem, mcp_text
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
# Reads the value at a place, such as `evidence.request` or `evidence.tools[0].name`.
_Read = Callable[[str, object, _Refuse], str]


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


def _sources(place: str, value: object, refuse: _Refuse) -> str:
    if not isinstance(value, list | tuple):
        raise refuse(place, "an array of strings", value)
    for index, item in enumerate(value):
        if not isinstance(item, str):
            raise refuse(f"{place}[{index}]", "a string", item)
        _check_well_formed(f"{place}[{index}]", item, refuse)
    return canonical_json([{"id": number, "text": text} for number, text in enumerate(value, 1)])


def _success_criteria(place: str, value: object, refuse: _Refuse) -> str:
    if not isinstance(value, list | tuple) or not value:
        raise refuse(place, "a nonempty array of strings", value)
    for index, item in enumerate(value):
        _nonblank(f"{place}[{index}]", item, refuse)
    return "\n".join(f"{number}. {item}" for number, item in enumerate(value, 1))


def _tools(place: str, value: object, refuse: _Refuse) -> str:
    if not isinstance(value, list | tuple):
        raise refuse(place, "an array of { name, description, inputSchema }", value)
    texts = [_tool(f"{place}[{index}]", item, refuse) for index, item in enumerate(value)]
    return f"[{','.join(texts)}]"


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
    read: _Read, place: str, item: Mapping[Any, Any], key: str, refuse: _Refuse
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
_READERS: Mapping[str, _Read] = {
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
) -> tuple[dict[str, str], list[dict[str, Any]], str | None]:
    """The text of `conversation` and, when the metric reads a `target`, of `target`.

    The conversation ends at the target turn; without a target it has every turn. The target is a
    JSON string, or `null` when it is not given (`None` and an absent key both mean that). The
    first problem is the conversation's.
    """
    value = evidence.get("conversation", _MISSING)
    try:
        read = read_conversation(value)
    except ConversationProblem as problem:
        raise refuse("evidence.conversation", f"a valid conversation: {problem}", value) from None
    if not with_target:
        return {"conversation": read.text}, read.turns, None
    target = evidence.get("target")
    if target is None:
        return {"conversation": read.text, "target": "null"}, read.turns, None
    index = next((i for i, turn in enumerate(read.turns) if turn["id"] == target), None)
    if index is None or read.turns[index]["role"] != "assistant":
        rule = "the ID of an assistant turn of evidence.conversation"
        raise refuse("evidence.target", rule, target)
    return (
        {
            "conversation": conversation_text(read.turns[: index + 1]),
            "target": canonical_json(target),
        },
        read.turns,
        target,
    )


def _refusal(prefix: str, case_id: str) -> _Refuse:
    """Makes the misuse error of one case: `<prefix>: <place> must be <rule> for case <id>, got
    <value>`. The trial ends in `error` before the model call.
    """

    def refuse(place: str, rule: str, value: object) -> TypeError:
        shown = "undefined" if value is _MISSING else describe_value(value)
        return misuse(
            TypeError(f"{prefix}: {place} must be {rule} for case {case_id}, got {shown}")
        )

    return refuse


def read_evidence(
    version: str, fields: Sequence[str], evidence: object, case_id: str, spans: Sequence[Span]
) -> dict[str, str]:
    """The text of each field of a metric template, in the order of `fields`.

    `evidence` must be a mapping. A key that is not in `fields` is ignored, and so is a `spans` key:
    that field is the `spans` that the trial recorded. A `target` is read with the `conversation`
    that the template names right before it. The first problem raises a misuse error that names the
    metric `version`, the place, the case and the value, so that the trial ends in `error` before
    the model call.
    """
    refuse = _refusal(f"{_JUDGE}: {version}", case_id)
    if not isinstance(evidence, Mapping):
        raise refuse("the evidence", "an object", evidence)
    turns: list[dict[str, Any]] | None = None
    target: str | None = None
    texts: dict[str, str] = {}
    for field in fields:
        if field == "spans":
            texts[field] = trajectory_text(f"{_JUDGE}: {version}", spans)
        elif field == "conversation":
            dialogue, turns, target = _dialogue(evidence, refuse, with_target="target" in fields)
            texts.update(dialogue)
        elif field == "mcp":
            value = evidence.get(field, _MISSING)
            try:
                texts[field] = mcp_text(value, turns, target)
            except McpProblem as problem:
                raise refuse("evidence.mcp", f"valid MCP evidence: {problem}", value) from None
        elif field != "target":
            texts[field] = _READERS[field](
                f"evidence.{field}", evidence.get(field, _MISSING), refuse
            )
    return texts


# What `pairwise_judge` reads: the request and the two responses, in the order of its checks.
_PAIR: Mapping[str, _Read] = {"request": _nonblank, "baseline": _string, "candidate": _string}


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


def reference_needed(version: str, case_id: str) -> TypeError:
    """The misuse error for a case without `expected`, when the metric takes a `reference`.

    `None` is `expected` not given: a case with `expected=None` is the same as a case without it.
    """
    return misuse(
        TypeError(
            f"{_JUDGE}: {version}: evidence.reference needs an expected value for case "
            f"{case_id}, got undefined"
        )
    )
