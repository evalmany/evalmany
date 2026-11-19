"""Recorded agent spans: validation, immutable snapshots and projections."""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from typing import (
    Any,
    Literal,
    NamedTuple,
    NoReturn,
    NotRequired,
    TypeAlias,
    TypedDict,
    TypeGuard,
    cast,
)

from trialkit.core._errors import misuse
from trialkit.core._jsontext import (
    MAX_DEPTH,
    describe_value,
    exceeds_doubles,
    json_text,
    utf16_order,
)

Json: TypeAlias = bool | int | float | str | list["Json"] | dict[str, "Json"] | None
SpanAttributes: TypeAlias = Mapping[str, Json]


class Span(TypedDict):
    """One finished operation that a task recorded in a trial."""

    name: str
    spanId: str
    parentSpanId: NotRequired[str]
    start: NotRequired[int | float]
    end: NotRequired[int | float]
    attributes: SpanAttributes
    status: Literal["ok", "error"]


class ToolCall(TypedDict):
    """A projected tool operation, with its index in the original span list.

    An absent attribute and a JSON `null` both give `None` in `arguments` and `result`, so
    `hasArguments` and `hasResult` say whether the span has the attribute.
    """

    name: str | None
    arguments: Json
    hasArguments: bool
    result: Json
    hasResult: bool
    spanId: str
    index: int
    error: NotRequired[Literal[True]]


class ModelCall(TypedDict):
    """A projected model operation, with its index in the original span list."""

    name: str
    model: str | None
    spanId: str
    index: int


_MAX_SPANS = 1_000
_MAX_SPAN_BYTES = 1_048_576
_FIELDS = frozenset({"name", "spanId", "parentSpanId", "start", "end", "attributes", "status"})
_MISSING = object()


class _FrozenDict(dict[str, Any]):
    """A dict that only the snapshot builder can fill."""

    __slots__ = ()

    def __reduce__(self) -> tuple[object, tuple[object]]:
        return dict, (dict(self),)

    def _put(self, key: str, value: Json) -> None:
        dict.__setitem__(self, key, value)

    def __setitem__(self, key: str, value: Any) -> NoReturn:
        _immutable()

    def __delitem__(self, key: str) -> NoReturn:
        _immutable()

    def clear(self) -> NoReturn:
        _immutable()

    def pop(self, *args: Any, **kwargs: Any) -> NoReturn:
        _immutable()

    def popitem(self) -> NoReturn:
        _immutable()

    def setdefault(self, key: str, default: Any = None) -> NoReturn:
        _immutable()

    def update(self, *args: Any, **kwargs: Any) -> NoReturn:
        _immutable()

    def __ior__(self, value: object) -> _FrozenDict:  # type: ignore[override, misc]
        _immutable()


class _FrozenList(list[Any]):
    """A list that only the snapshot builder can fill."""

    __slots__ = ()

    def __reduce__(self) -> tuple[object, tuple[object]]:
        return list, (list(self),)

    def _append(self, value: Json) -> None:
        list.append(self, value)

    def __setitem__(self, index: object, value: object) -> None:
        _immutable()

    def __delitem__(self, index: object) -> None:
        _immutable()

    def __iadd__(self, value: object) -> _FrozenList:  # type: ignore[misc]
        _immutable()

    def __imul__(self, value: object) -> _FrozenList:
        _immutable()

    def append(self, value: Any) -> NoReturn:
        _immutable()

    def clear(self) -> NoReturn:
        _immutable()

    def extend(self, value: object) -> None:
        _immutable()

    def insert(self, index: object, value: object) -> None:
        _immutable()

    def pop(self, index: object = -1) -> Any:
        _immutable()

    def remove(self, value: Any) -> NoReturn:
        _immutable()

    def reverse(self) -> NoReturn:
        _immutable()

    def sort(self, *, key: Any = None, reverse: bool = False) -> NoReturn:
        _immutable()


class _Visit(NamedTuple):
    source: object
    target: _FrozenDict | _FrozenList
    key: str
    path: str
    depth: int


class _Leave(NamedTuple):
    source: object


class _SpanInput(NamedTuple):
    name: str
    span_id: str
    parent_span_id: object
    attributes: object
    status: object


def validate_span(
    value: object, prior: Sequence[Span], prior_bytes: int, label: str = "ctx.span"
) -> tuple[Span, int]:
    """Validates one append and returns its immutable snapshot and new array byte count.

    `prior_bytes` is the byte count of `prior`, as the previous call returned it (2 for no span). A
    message starts with `label`, the call that the caller made: `ctx.span` by default.
    """
    if len(prior) >= _MAX_SPANS:
        _invalid(label, f"spans length must be at most {_MAX_SPANS}", len(prior) + 1)
    if not _is_plain_object(value):
        _invalid(label, "span must be an object", value)
    _reject_unexpected(value, label)
    span = _span_input(value, label)
    if any(recorded["spanId"] == span.span_id for recorded in prior):
        _invalid(label, "spanId must be unique within the trial", span.span_id)
    parent = _parent_id(span.parent_span_id, prior, label)
    start = _time("start", value.get("start"), label)
    end = _time("end", value.get("end"), label)
    if start is not None and end is not None and start > end:
        _invalid(label, "end must be >= start", end)
    status = _status(span.status, label)
    attributes = _snapshot_attributes(_attributes(span.attributes, label), label)
    fields: dict[str, Json] = {
        "name": span.name,
        "spanId": span.span_id,
        "attributes": cast(Json, attributes),
        "status": status,
    }
    if parent is not None:
        fields["parentSpanId"] = parent
    if start is not None:
        fields["start"] = start
    if end is not None:
        fields["end"] = end
    snapshot = _span_snapshot(fields)
    bytes_after = prior_bytes + _span_bytes(snapshot) + int(bool(prior))
    if bytes_after > _MAX_SPAN_BYTES:
        _invalid(label, f"spans must not exceed {_MAX_SPAN_BYTES} UTF-8 bytes", bytes_after)
    return snapshot, bytes_after


def validate_spans(value: object, label: str = "ctx.span") -> tuple[Span, ...]:
    """Validates a complete span list with the same append validator as ``ctx.span``.

    A message starts with `label`, the call that the caller made: `ctx.span` by default,
    `spans_of` for the converter.
    """
    if not _is_array(value):
        _invalid(label, "spans must be an array", value)
    spans: list[Span] = []
    bytes_after = 2
    for item in value:
        span, bytes_after = validate_span(item, spans, bytes_after, label)
        spans.append(span)
    return tuple(spans)


def span_error(label: str, rule: str, value: object) -> TypeError:
    """The error for a span, or an argument of a converter, that breaks a rule: `<label>: <rule>,
    got <value>`. It is a `TypeError` that marks a mistake in the use of trialkit (`misuse`).
    `spans_of` uses it for its own arguments too.
    """
    shown = "undefined" if value is _MISSING else describe_value(value)
    return misuse(TypeError(f"{label}: {rule}, got {shown}"))


def tool_calls_of(spans: Sequence[Span]) -> list[ToolCall]:
    """Projects every ``execute_tool`` span in record order."""
    calls: list[ToolCall] = []
    for index, span in enumerate(spans):
        attributes = span["attributes"]
        if attributes.get("gen_ai.operation.name") != "execute_tool":
            continue
        name = attributes.get("gen_ai.tool.name")
        call: ToolCall = {
            "name": name if isinstance(name, str) else None,
            "arguments": attributes.get("gen_ai.tool.call.arguments"),
            "hasArguments": "gen_ai.tool.call.arguments" in attributes,
            "result": attributes.get("gen_ai.tool.call.result"),
            "hasResult": "gen_ai.tool.call.result" in attributes,
            "spanId": span["spanId"],
            "index": index,
        }
        if span["status"] == "error":
            call["error"] = True
        calls.append(call)
    return calls


def model_calls_of(spans: Sequence[Span]) -> list[ModelCall]:
    """Projects ``chat`` and ``generate_content`` spans in record order."""
    calls: list[ModelCall] = []
    for index, span in enumerate(spans):
        attributes = span["attributes"]
        operation = attributes.get("gen_ai.operation.name")
        if operation not in ("chat", "generate_content"):
            continue
        model = attributes.get("gen_ai.request.model")
        calls.append(
            {
                "name": span["name"],
                "model": model if isinstance(model, str) else None,
                "spanId": span["spanId"],
                "index": index,
            }
        )
    return calls


def _span_snapshot(fields: Mapping[str, Json]) -> Span:
    snapshot = _FrozenDict()
    for key, value in fields.items():
        snapshot._put(key, value)
    return cast(Span, snapshot)


def _reject_unexpected(value: dict[Any, Any], label: str) -> None:
    strings: list[str] = []
    others: list[Any] = []
    for key in value:
        if isinstance(key, str):
            strings.append(key)
        else:
            others.append(key)
    for key in sorted(strings, key=utf16_order):
        if key not in _FIELDS:
            _invalid(label, f"unexpected field {describe_value(key)}", value[key])
    for key in others:
        _invalid(label, f"unexpected field {describe_value(key)}", value[key])


def _span_input(value: dict[Any, Any], label: str) -> _SpanInput:
    name = value.get("name", _MISSING)
    if not isinstance(name, str) or name == "":
        _invalid(label, "name must be a non-empty string", name)
    return _SpanInput(
        name,
        _id("spanId", value.get("spanId", _MISSING), label),
        value.get("parentSpanId"),
        value.get("attributes", _MISSING),
        value.get("status", _MISSING),
    )


def _parent_id(value: object, prior: Sequence[Span], label: str) -> str | None:
    if value is None:
        return None
    parent = _id("parentSpanId", value, label)
    if not any(span["spanId"] == parent for span in prior):
        _invalid(label, "parentSpanId must name an earlier span", parent)
    return parent


def _status(value: object, label: str) -> Literal["ok", "error"]:
    if value not in ("ok", "error"):
        _invalid(label, 'status must be "ok" or "error"', value)
    return value


def _attributes(value: object, label: str) -> dict[Any, Any]:
    if not _is_plain_object(value):
        _invalid(label, "attributes must be an object", value)
    return value


def _snapshot_attributes(attributes: dict[Any, Any], label: str) -> SpanAttributes:
    """Copies JSON iteratively. Four event levels surround each attribute value."""
    holder = _FrozenDict()
    active: set[int] = set()
    stack: list[_Visit | _Leave] = [_Visit(attributes, holder, "attributes", "attributes", 3)]
    while stack:
        item = stack.pop()
        if isinstance(item, _Leave):
            active.remove(id(item.source))
            continue
        if _has_lone_surrogate(item.key):
            _invalid(label, "attributes key must not contain a lone surrogate", item.key)
        source = item.source
        if source is None or isinstance(source, str | bool) or _is_json_number(source):
            _set_member(item.target, item.key, cast(Json, source))
            continue
        if not (_is_array(source) or _is_plain_object(source)) or id(source) in active:
            _invalid(label, f"{item.path} must be a JSON value", source)
        if item.depth >= MAX_DEPTH:
            _invalid(label, f"attributes exceed {MAX_DEPTH} JSON levels", item.depth + 1)
        snapshot: _FrozenDict | _FrozenList
        entries: list[tuple[str, object]]
        if _is_array(source):
            snapshot = _FrozenList()
            entries = [(str(index), member) for index, member in enumerate(source)]
        else:
            snapshot = _FrozenDict()
            entries = _object_members(cast("dict[Any, Any]", source), label)
        _set_member(item.target, item.key, cast(Json, snapshot))
        active.add(id(source))
        stack.append(_Leave(source))
        for key, member in reversed(entries):
            stack.append(
                _Visit(
                    member,
                    snapshot,
                    key,
                    f"{item.path}[{describe_value(key)}]",
                    item.depth + 1,
                )
            )
    value = holder["attributes"]
    return cast(SpanAttributes, value)


def _object_members(value: dict[Any, Any], label: str) -> list[tuple[str, object]]:
    keys: list[str] = []
    for key in value:
        if not isinstance(key, str):
            _invalid(label, "attributes key must be a string", key)
        keys.append(key)
    return [(key, value[key]) for key in sorted(keys, key=utf16_order)]


def _set_member(target: _FrozenDict | _FrozenList, key: str, value: Json) -> None:
    if isinstance(target, _FrozenDict):
        target._put(key, value)
    else:
        target._append(value)


def _id(field: str, value: object, label: str) -> str:
    if not isinstance(value, str) or value == "" or len(value) > 64:
        _invalid(label, f"{field} must be a string of 1 to 64 characters", value)
    return value


def _time(field: str, value: object, label: str) -> int | float | None:
    if value is None:
        return None
    if not _is_json_number(value) or value < 0:
        _invalid(label, f"{field} must be a finite number >= 0", value)
    return value


def _is_json_number(value: object) -> TypeGuard[int | float]:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    return not exceeds_doubles(value) if isinstance(value, int) else math.isfinite(value)


def _is_plain_object(value: object) -> TypeGuard[dict[Any, Any]]:
    return isinstance(value, _FrozenDict) or type(value) is dict


def _is_array(value: object) -> TypeGuard[list[Any] | tuple[Any, ...]]:
    return isinstance(value, _FrozenList) or type(value) is list or type(value) is tuple


def _has_lone_surrogate(text: str) -> bool:
    index = 0
    while index < len(text):
        point = ord(text[index])
        if 0xD800 <= point <= 0xDBFF:
            if index + 1 < len(text) and 0xDC00 <= ord(text[index + 1]) <= 0xDFFF:
                index += 2
                continue
            return True
        if 0xDC00 <= point <= 0xDFFF:
            return True
        index += 1
    return False


def _span_bytes(value: object) -> int:
    return len(json_text(value).encode("utf-8"))


def _invalid(label: str, rule: str, value: object) -> NoReturn:
    raise span_error(label, rule, value)


def _immutable() -> NoReturn:
    raise TypeError("span snapshots are immutable")
