"""The spans and logs of a trial as lines of the Markdown report, within the bytes that are left of
its limit. This is the Markdown half of `render/trace.ts`.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from evalmany.cli._history.types import LogEntry, TrialRecord
from evalmany.cli._render.document import escape_markdown
from evalmany.cli._render.limits import (
    MARKDOWN_BYTES,
    MARKDOWN_TRACE_ROWS,
    short_text,
    utf8_length,
)
from evalmany.core.internal import js_number, json_text

_MODEL_FIELDS = ("gen_ai.request.model", "gen_ai.input.messages", "gen_ai.output.messages")
_TOOL_FIELDS = ("gen_ai.tool.name", "gen_ai.tool.call.arguments", "gen_ai.tool.call.result")
_ERROR_FIELDS = ("error.type", "error.message", "exception.message", "exception.stacktrace")
_PRIMARY_FIELDS = {"model": _MODEL_FIELDS, "tool": _TOOL_FIELDS}
# A span that is deeper than this has the indent of this depth. The report lists 20 rows and a row
# is at most 19 deep, so the limit shows only when `MARKDOWN_TRACE_ROWS` grows.
_MAX_INDENT = 20


@dataclass(slots=True)
class TraceBudget:
    """The bytes of the Markdown report that are left for evidence, and what did not fit."""

    remaining: int = MARKDOWN_BYTES - 256
    omitted_spans: int = 0
    omitted_logs: int = 0
    omitted_sources: int = 0


def trace_markdown(trial: TrialRecord, budget: TraceBudget) -> list[str]:
    """The lines for the spans and the logs of a trial. Each line takes its bytes from the budget,
    and a line that leaves less than 128 bytes is not written. The last lines count what is left
    out; when even they do not fit, the budget counts it."""
    spans = _rows(trial.get("spans", ()))
    logs = trial.get("logs", [])
    lines: list[str] = []

    def add(line: str, reserve: int = 128) -> bool:
        size = utf8_length(f"{line}\n")
        if size > budget.remaining - reserve:
            return False
        budget.remaining -= size
        lines.append(line)
        return True

    shown_spans = _shown((_span_row(*row) for row in spans[:MARKDOWN_TRACE_ROWS]), add)
    shown_logs = _shown((_log_row(entry) for entry in logs[:MARKDOWN_TRACE_ROWS]), add)
    if len(spans) > shown_spans:
        left_out = len(spans) - shown_spans
        if not add(f"- {left_out} span(s) omitted; see source JSONL.", 0):
            budget.omitted_spans += left_out
    if len(logs) > shown_logs:
        left_out = len(logs) - shown_logs
        if not add(f"- {left_out} log(s) omitted; see source JSONL.", 0):
            budget.omitted_logs += left_out
    return lines


def _shown(rows: Iterable[str], add: Callable[[str], bool]) -> int:
    """How many rows `add` takes, from the first, until it refuses one."""
    shown = 0
    for row in rows:
        if not add(row):
            break
        shown += 1
    return shown


def _rows(spans: Iterable[Mapping[str, Any]]) -> list[tuple[Mapping[str, Any], int]]:
    """The spans with their depth, parents before their children, in record order. A span whose
    parent is not in the list is left out. The walk uses a stack, not recursion."""
    children: dict[str, list[Mapping[str, Any]]] = {}
    roots: list[Mapping[str, Any]] = []
    for span in spans:
        if "parentSpanId" in span:
            children.setdefault(span["parentSpanId"], []).append(span)
        else:
            roots.append(span)
    rows: list[tuple[Mapping[str, Any], int]] = []
    stack = [(span, 0) for span in reversed(roots)]
    while stack:
        span, depth = stack.pop()
        rows.append((span, depth))
        stack.extend((child, depth + 1) for child in reversed(children.get(span["spanId"], [])))
    return rows


def _kind(span: Mapping[str, Any]) -> str:
    operation = span["attributes"].get("gen_ai.operation.name")
    if operation in ("chat", "generate_content"):
        return "model"
    return "tool" if operation == "execute_tool" else "other"


def _selected(span: Mapping[str, Any]) -> list[str]:
    """The attributes that the row shows: the ones of a model or tool call, then the error ones."""
    return [*_PRIMARY_FIELDS.get(_kind(span), ()), *_ERROR_FIELDS]


def _value_text(value: object) -> str:
    return value if isinstance(value, str) else json_text(value)


def _short(value: object) -> str:
    """A recorded value as one line: the start of a long text, with Markdown escaped."""
    return escape_markdown(short_text(_value_text(value)))


def _times(span: Mapping[str, Any]) -> str:
    start, end = span.get("start"), span.get("end")
    parts = []
    if start is not None:
        parts.append(f"start +{js_number(start)} ms")
    if end is not None:
        parts.append(f"end +{js_number(end)} ms")
    if start is not None and end is not None:
        parts.append(f"duration {js_number(end - start)} ms")
    return "; ".join(parts) or "Times not recorded"


def _span_row(span: Mapping[str, Any], depth: int) -> str:
    attributes = span["attributes"]
    fields = "; ".join(
        f"{escape_markdown(key)}: {_short(attributes[key])}"
        for key in _selected(span)
        if key in attributes
    )
    parent = _short(span["parentSpanId"]) if "parentSpanId" in span else "none"
    row = (
        f"{'  ' * min(depth, _MAX_INDENT)}- {_kind(span)} {_short(span['name'])} "
        f"[{span['status']}]; id {_short(span['spanId'])}; parent {parent}; {_times(span)}"
    )
    return f"{row}; {fields}" if fields else row


def _log_row(entry: LogEntry) -> str:
    row = (
        f"- Log #{js_number(entry['sequence'])} +{js_number(entry['offsetMs'])} ms: "
        f"{_short(entry['message'])}"
    )
    return f"{row}; data: {_short(entry['data'])}" if "data" in entry else row
