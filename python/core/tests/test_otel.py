"""Tests for explicit OpenTelemetry SDK span import."""

from __future__ import annotations

import copy
import itertools
import json
import sys
from collections.abc import Iterator
from pathlib import Path
from types import MappingProxyType
from typing import Any, cast

import pytest

from evalmany.core import TrialContext, jsonl_file, read_runs, run_eval
from evalmany.core._errors import is_misuse
from evalmany.core._jsontext import json_text
from evalmany.core.otel import ReadableSpan, spans_of
from python.core.tests.support import asynctest, read_spec, single_case_eval

_TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
_FIXTURE = cast("dict[str, Any]", read_spec("fixtures/otel-spans.json"))
_SOURCE = cast("list[dict[str, Any]]", _FIXTURE["source"])
_INVALID = cast("list[dict[str, Any]]", _FIXTURE["invalid"])


class _Context:
    def __init__(self, trace_id: object, span_id: object) -> None:
        self.trace_id = trace_id
        self.span_id = span_id


class _StatusCode:
    def __init__(self, value: object) -> None:
        self.value = value


class _Status:
    def __init__(self, value: object) -> None:
        self.status_code = _StatusCode(value)


class _CapturedSpan:
    """A finished SDK-shaped span from a test-local processor."""

    def __init__(self, row: dict[str, Any]) -> None:
        self.name = row["name"]
        trace_id = _identifier(row["traceId"])
        self.context = _Context(trace_id, _identifier(row["spanId"]))
        parent_id = row.get("parentSpanId")
        self.parent = None if parent_id is None else _Context(trace_id, _identifier(parent_id))
        self.start_time = int(row["startNs"])
        self.end_time = None if row.get("ended") is False else int(row["endNs"])
        self.status = _Status(row["statusCode"])
        self.attributes: object = copy.deepcopy(row["attributes"])
        self.resource = {"attributes": {"service.name": "outside-core"}}
        self.events = [{"name": "ignored event"}]
        self.links = [{"context": _Context(trace_id, 0xEF)}]


def _identifier(value: object) -> object:
    if not isinstance(value, str):
        return value
    try:
        return int(value, 16)
    except ValueError:
        return value


def _captured(rows: list[dict[str, Any]]) -> list[_CapturedSpan]:
    return [_CapturedSpan(copy.deepcopy(row)) for row in rows]


def _readable(rows: list[dict[str, Any]]) -> list[ReadableSpan]:
    return cast("list[ReadableSpan]", _captured(rows))


def _source(index: int, attributes: dict[str, object] | None = None) -> dict[str, Any]:
    time_ns = 1_700_000_000_000_000_000 + index
    return {
        "name": f"operation {index}",
        "traceId": _TRACE_ID,
        "spanId": f"{index:016x}",
        "startNs": str(time_ns),
        "endNs": str(time_ns + 1),
        "statusCode": 1,
        "attributes": {} if attributes is None else attributes,
    }


def test_shared_sdk_fixture_has_the_same_normalized_spans_with_and_without_origin() -> None:
    without_origin = spans_of(_readable(_SOURCE))
    with_origin = spans_of(_readable(_SOURCE), origin_ns=int(_FIXTURE["originNs"]))

    assert json.loads(json_text(without_origin)) == _FIXTURE["expected"]["withoutOrigin"]
    assert json.loads(json_text(with_origin)) == _FIXTURE["expected"]["withOrigin"]


def test_known_nonstandard_and_unrelated_json_strings_stay_literal() -> None:
    spans = spans_of(_readable(_SOURCE))

    assert spans[1]["attributes"]["gen_ai.system_instructions"] == "NaN"
    assert spans[5]["attributes"]["gen_ai.tool.call.result"] == "Infinity"
    assert spans[5]["attributes"]["lookalike.json"] == '["do not decode"]'


def test_valid_json_exponent_that_becomes_infinity_reaches_core_validation() -> None:
    with pytest.raises(TypeError) as raised:
        spans_of(_readable([_source(1, {"gen_ai.tool.call.arguments": "1e999"})]))

    assert is_misuse(raised.value)
    assert "Infinity" in str(raised.value)


def test_a_rule_of_the_span_validator_names_spans_of_and_not_ctx_span() -> None:
    with pytest.raises(TypeError) as raised:
        spans_of(_readable([_source(1, {"gen_ai.tool.call.arguments": "1e999"})]))

    assert is_misuse(raised.value)
    assert str(raised.value) == (
        'spans_of: attributes["gen_ai.tool.call.arguments"] must be a JSON value, got Infinity'
    )


@pytest.mark.parametrize("row", _INVALID, ids=[row["title"] for row in _INVALID])
def test_invalid_shared_sdk_inputs_are_misuse(row: dict[str, Any]) -> None:
    with pytest.raises(TypeError) as raised:
        spans_of(_readable(cast("list[dict[str, Any]]", row["spans"])))

    assert is_misuse(raised.value)


def test_origin_after_a_source_start_is_refused_and_empty_input_stays_empty() -> None:
    with pytest.raises(TypeError, match="origin_ns must not be after a span start"):
        spans_of(_readable(_SOURCE), origin_ns=int(_FIXTURE["originAfterStartNs"]))

    assert spans_of([]) == ()


def test_mapping_and_tuple_attributes_become_core_json_and_are_isolated() -> None:
    source = _captured([_source(1)])[0]
    nested: dict[str, object] = {"value": 1}
    tuple_member: dict[str, object] = {"item": 1}
    attributes: dict[str, object] = {
        "nested": nested,
        "values": ("first", tuple_member),
    }
    source.attributes = MappingProxyType(attributes)

    (imported,) = spans_of(cast("list[ReadableSpan]", [source]))
    nested["value"] = 2
    tuple_member["item"] = 2

    assert imported["attributes"] == {
        "nested": {"value": 1},
        "values": ["first", {"item": 1}],
    }
    ctx = TrialContext("case", 1)
    ctx.span(imported)
    cast("dict[str, Any]", imported["attributes"])["nested"] = {}
    assert ctx.spans[0]["attributes"] == {
        "nested": {"value": 1},
        "values": ["first", {"item": 1}],
    }


class _FreshItems(dict[str, object]):
    """A mapping that builds new containers on each read, as a lazy SDK attribute view can."""

    def __init__(self, marker: int) -> None:
        super().__init__()
        self._marker = marker

    def items(self) -> Any:
        return [("marker", [self._marker])]


def test_attributes_that_build_a_new_container_on_each_read_keep_their_own_values() -> None:
    source = _captured([_source(1)])[0]
    source.attributes = {str(index): _FreshItems(index) for index in range(32)}

    imported = cast(
        "dict[str, Any]", spans_of(cast("list[ReadableSpan]", [source]))[0]["attributes"]
    )

    assert {key: value["marker"][0] for key, value in imported.items()} == {
        str(index): index for index in range(32)
    }


def test_the_span_after_the_limit_is_refused_before_it_is_read_from_an_endless_iterable() -> None:
    reads = 0
    pulled = 0

    class Counted(_CapturedSpan):
        @property
        def attributes(self) -> object:
            nonlocal reads
            reads += 1
            return {}

        @attributes.setter
        def attributes(self, _: object) -> None:
            pass

    def endless() -> Iterator[object]:
        nonlocal pulled
        for index in itertools.count(1):
            pulled += 1
            yield Counted(_source(index))

    with pytest.raises(TypeError, match=r"spans_of: spans length must be at most 1000, got 1001"):
        spans_of(cast("Iterator[ReadableSpan]", endless()))

    assert (reads, pulled) == (1000, 1001)


def test_core_count_byte_and_depth_limits_apply_after_import() -> None:
    too_many = _captured([_source(index + 1) for index in range(1_001)])
    with pytest.raises(TypeError, match="at most 1000"):
        spans_of(cast("list[ReadableSpan]", too_many))

    with pytest.raises(TypeError, match="1048576"):
        spans_of(_readable([_source(1, {"text": "x" * 1_048_576})]))

    nested: object = ()
    for _ in range(1, 497):
        nested = (nested,)
    source = _captured([_source(1)])[0]
    source.attributes = {"nested": nested}
    with pytest.raises(TypeError, match="attributes exceed 500 JSON levels"):
        spans_of(cast("list[ReadableSpan]", [source]))


@asynctest
async def test_imported_spans_append_to_ctx_and_round_trip_jsonl(tmp_path: Path) -> None:
    async def task(_: str, ctx: TrialContext) -> str:
        for span in spans_of(_readable(_SOURCE), origin_ns=int(_FIXTURE["originNs"])):
            ctx.span(span)
        return "right"

    result = await run_eval(single_case_eval(task), reporters=[jsonl_file(dir=tmp_path)])
    assert result.cases[0].trials[0].spans == tuple(_FIXTURE["expected"]["withOrigin"])

    (path,) = tmp_path.iterdir()
    (found,) = read_runs([path])
    completed = next(event for event in found.runs[0].events if event["type"] == "TrialCompleted")
    assert completed.get("spans") == _FIXTURE["expected"]["withOrigin"]


@pytest.mark.parametrize("row", _FIXTURE["encodedAttributes"], ids=lambda row: row["title"])
def test_shared_encoded_attributes_have_bounded_json_parsing(row: dict[str, Any]) -> None:
    text = (
        "[" * row["arrays"] + "]" * row["arrays"] + row.get("suffix", "")
        if "arrays" in row
        else "1" * row["digits"]
    )
    source = _readable([_source(1, {row["key"]: text})])
    previous = sys.getrecursionlimit()
    try:
        # Refusal must not depend on the native JSON parser's recursion limit.
        sys.setrecursionlimit(300)
        if row.get("literal"):
            (span,) = spans_of(source)
            assert span["attributes"][row["key"]] == text
        else:
            with pytest.raises(TypeError, match=row["error"]) as caught:
                spans_of(source)
            assert is_misuse(caught.value)
    finally:
        sys.setrecursionlimit(previous)
