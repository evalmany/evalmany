"""Stagnant model outputs and span names that repeat along an ancestor chain."""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from typing import Any, NoReturn

from trialkit.core import EvalCase, Scorer, ScoreValue, Span, TrialContext, model_calls_of, scorer
from trialkit.core.adapter import misuse
from trialkit.core.util import describe_value, is_plain_object, trim_text

from ._lowercase import lowercase

# ECMAScript whitespace, the set trim_text removes. U+0085 and U+001C-U+001F are not included.
_OUTPUT_SPACE = frozenset(
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
    "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def _integer(name: str, option: str, value: int | float | None, minimum: int) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise TypeError(f"{name}: {option} must be a finite number, got {describe_value(value)}")
    try:
        valid = math.isfinite(value)
    except OverflowError:
        valid = False
    if not valid or value < minimum or value != int(value):
        raise ValueError(
            f"{name}: {option} must be a finite integer of {minimum} or more, "
            f"got {describe_value(value)}"
        )
    return int(value)


def _normalized(text: str) -> str:
    trimmed = lowercase(trim_text(text))
    parts: list[str] = []
    current: list[str] = []
    for character in trimmed:
        if character in _OUTPUT_SPACE:
            if current:
                parts.append("".join(current))
                current = []
        else:
            current.append(character)
    if current:
        parts.append("".join(current))
    return " ".join(parts)


def _bad(name: str, span_id: str, rule: str, value: object) -> NoReturn:
    raise misuse(
        TypeError(f"{name}: span {describe_value(span_id)} {rule}, got {describe_value(value)}")
    )


def _message_text(name: str, span_id: str, message: object) -> str | None:
    """Recorded text, including an empty string, or None when the message has none."""
    if not is_plain_object(message):
        _bad(name, span_id, "output message must be an object", message)
    if "parts" in message:
        parts = message["parts"]
        if not isinstance(parts, list):
            _bad(name, span_id, "output message parts must be an array", parts)
        bits: list[str] = []
        for part in parts:
            if not is_plain_object(part):
                _bad(name, span_id, "output part must be an object", part)
            if not isinstance(part.get("type"), str) or not part["type"]:
                _bad(name, span_id, "output part type must be a non-empty string", part.get("type"))
            if part.get("type") != "text":
                continue
            content = part.get("content")
            if not isinstance(content, str):
                _bad(name, span_id, "text part content must be a string", content)
            bits.append(content)
        if bits:
            return "".join(bits)
    if "content" in message:
        content = message["content"]
        if not isinstance(content, str):
            _bad(name, span_id, "output message content must be a string", content)
        return content
    return None


def _output_text(name: str, span: Span) -> str | None:
    """Text of one model call, or None when it has no textual output.

    Text parts of one message are concatenated. A message with no text part uses a string
    `content`, including "". Messages are joined with newlines. An absent attribute, or messages
    with no text, is not empty text: that call ends the stagnant run.
    """
    attributes = span["attributes"]
    if "gen_ai.output.messages" not in attributes:
        return None
    messages = attributes["gen_ai.output.messages"]
    if not isinstance(messages, list):
        _bad(name, span["spanId"], "attribute gen_ai.output.messages must be an array", messages)
    lines: list[str] = []
    textual = False
    for message in messages:
        text = _message_text(name, span["spanId"], message)
        if text is not None:
            textual = True
            lines.append(text)
        else:
            lines.append("")
    return "\n".join(lines) if textual else None


def _listed(ids: Sequence[str]) -> str:
    return ", ".join(describe_value(span_id) for span_id in ids)


def _stagnant(
    name: str, spans: Sequence[Span], limit: int
) -> tuple[dict[str, Any], str | None, int]:
    model_calls = list(model_calls_of(spans))
    calls: list[dict[str, Any] | None] = []
    for call in model_calls:
        raw = _output_text(name, spans[call["index"]])
        if raw is None:
            calls.append(None)
        else:
            calls.append({"spanId": call["spanId"], "raw": raw, "norm": _normalized(raw)})
    longest: dict[str, Any] | None = None
    reported: dict[str, Any] | None = None
    index = 0
    while index < len(calls):
        while index < len(calls) and calls[index] is None:
            index += 1
        start = index
        head = calls[start] if start < len(calls) else None
        if head is None:
            break
        index += 1
        while index < len(calls):
            nxt = calls[index]
            if nxt is None or nxt["norm"] != head["norm"]:
                break
            index += 1
        length = index - start
        identical = all(
            call is not None and call["raw"] == head["raw"] for call in calls[start:index]
        )
        run = {"start": start, "length": length, "identical": identical}
        if longest is None or length > longest["length"]:
            longest = run
        if length > limit and reported is None:
            reported = run
    run = reported or longest or {"start": 0, "length": 0, "identical": True}
    span_ids = [
        call["spanId"]
        for call in calls[run["start"] : run["start"] + run["length"]]
        if call is not None
    ]
    finding = {
        "pass": run["length"] <= limit,
        "limit": limit,
        "count": run["length"],
        "identical": run["identical"],
        "spanIds": span_ids,
    }
    if finding["pass"]:
        return finding, None, len(model_calls)
    kind = "identical" if run["identical"] else "normalized-identical"
    first = run["start"] + 1
    last = run["start"] + run["length"]
    reason = (
        f"model calls {first}-{last} repeat {kind} output {run['length']} times in a row "
        f"(maximum {limit}), at span ids {_listed(span_ids)}"
    )
    return finding, reason, len(model_calls)


def _ancestor_counts(name: str, spans: Sequence[Span], by_id: Mapping[str, Span]) -> dict[str, int]:
    children: dict[str, list[Span]] = {}
    roots: list[Span] = []
    for span in spans:
        parent = span.get("parentSpanId")
        if parent is None:
            roots.append(span)
        else:
            if parent not in by_id:
                raise misuse(
                    TypeError(
                        f"{name}: span {describe_value(span['spanId'])} parentSpanId "
                        f"{describe_value(parent)} does not name a recorded span"
                    )
                )
            siblings = children.get(parent)
            if siblings is None:
                children[parent] = [span]
            else:
                siblings.append(span)
    counts: dict[str, int] = {}
    names: dict[str, int] = {}
    pending = [(span, False) for span in reversed(roots)]
    while pending:
        span, leave = pending.pop()
        count = names.get(span["name"], 0)
        if leave:
            names[span["name"]] = count - 1
            continue
        names[span["name"]] = count + 1
        counts[span["spanId"]] = count + 1
        pending.append((span, True))
        pending.extend((child, False) for child in reversed(children.get(span["spanId"], ())))
    cycle = next((span for span in spans if span["spanId"] not in counts), None)
    if cycle is not None:
        raise misuse(
            TypeError(f"{name}: span {describe_value(cycle['spanId'])} is in a parent cycle")
        )
    return counts


def _chain(name: str, span: Span, by_id: Mapping[str, Span]) -> dict[str, Any]:
    span_ids = [span["spanId"]]
    seen = set(span_ids)
    count = 1
    parent_id = span.get("parentSpanId")
    while parent_id is not None:
        parent = by_id.get(parent_id)
        if parent is None:
            raise misuse(
                TypeError(
                    f"{name}: span {describe_value(span['spanId'])} parentSpanId "
                    f"{describe_value(parent_id)} does not name a recorded span"
                )
            )
        if parent["spanId"] in seen:
            raise misuse(
                TypeError(f"{name}: span {describe_value(span['spanId'])} is in a parent cycle")
            )
        seen.add(parent["spanId"])
        span_ids.append(parent["spanId"])
        if parent["name"] == span["name"]:
            count += 1
        parent_id = parent.get("parentSpanId")
    return {"name": span["name"], "spanId": span["spanId"], "count": count, "spanIds": span_ids}


def _recursion(name: str, spans: Sequence[Span], limit: int) -> tuple[dict[str, Any], str | None]:
    by_id: dict[str, Span] = {}
    for span in spans:
        span_id = span["spanId"]
        if span_id in by_id:
            raise misuse(TypeError(f"{name}: spanId {describe_value(span_id)} is not unique"))
        by_id[span_id] = span
    counts = _ancestor_counts(name, spans, by_id)
    longest: Span | None = None
    reported: Span | None = None
    for span in spans:
        count = counts[span["spanId"]]
        if count > limit and reported is None:
            reported = span
        if longest is None or count > counts[longest["spanId"]]:
            longest = span
    selected = reported if reported is not None else longest
    chosen = None if selected is None else _chain(name, selected, by_id)
    if chosen is None:
        raise misuse(TypeError(f"{name}: recorded spans are required"))
    finding = {
        "pass": reported is None,
        "limit": limit,
        "count": chosen["count"],
        "name": chosen["name"],
        "spanId": chosen["spanId"],
        "spanIds": chosen["spanIds"],
    }
    if finding["pass"]:
        return finding, None
    reason = (
        f"span {describe_value(chosen['spanId'])} repeats name {describe_value(chosen['name'])} "
        f"{chosen['count']} times along its ancestor chain (maximum {limit}), "
        f"at span ids {_listed(chosen['spanIds'])}"
    )
    return finding, reason


def _plural(count: int, noun: str) -> str:
    return f"{count} {noun}" if count == 1 else f"{count} {noun}s"


def loop_check(
    *,
    name: str = "loop-check",
    max_stagnant: int | float | None = None,
    max_recursion: int | float | None = None,
) -> Scorer[Any, Any, Any]:
    """Fail stagnant consecutive model outputs, a repeated ancestor name, or both.

    At least one limit is required. The score is pass or fail. Repeated tool calls stay on
    `tool_policy`.
    """
    if not isinstance(name, str) or name == "":
        raise TypeError(f"loop_check: name must be a non-empty string, got {describe_value(name)}")
    stagnant_limit = _integer(name, "max_stagnant", max_stagnant, 1)
    recursion_limit = _integer(name, "max_recursion", max_recursion, 1)
    if stagnant_limit is None and recursion_limit is None:
        raise TypeError(f"{name}: set at least one check")

    @scorer(name=name, version="3")
    def evaluate(_case: EvalCase[Any, Any], _output: Any, ctx: TrialContext) -> ScoreValue:
        spans = ctx.spans
        if not spans:
            raise misuse(TypeError(f"{name}: recorded spans are required"))
        data: dict[str, Any] = {}
        stagnant_reason = None
        recursion_reason = None
        calls = 0
        if stagnant_limit is not None:
            finding, stagnant_reason, calls = _stagnant(name, spans, stagnant_limit)
            data["stagnant"] = finding
        if recursion_limit is not None:
            finding, recursion_reason = _recursion(name, spans, recursion_limit)
            data["recursion"] = finding
        passed = stagnant_reason is None and recursion_reason is None
        if stagnant_reason is not None:
            reason = stagnant_reason
        elif recursion_reason is not None:
            reason = recursion_reason
        elif stagnant_limit is not None and recursion_limit is not None:
            reason = "no stagnant model output or recursive span name in " + _plural(
                len(spans), "span"
            )
        elif stagnant_limit is not None:
            reason = "no stagnant model output in " + _plural(calls, "model call")
        else:
            reason = "no recursive span name in " + _plural(len(spans), "span")
        return ScoreValue(int(passed), passed, reason, data)

    return evaluate
