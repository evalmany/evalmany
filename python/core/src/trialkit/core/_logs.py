"""Trial log payload validation and bounded diagnostics."""

from __future__ import annotations

import json
import math
from collections.abc import Sequence
from typing import Any, NamedTuple, NoReturn

from trialkit.core._errors import misuse
from trialkit.core._jsontext import (
    TOO_DEEP,
    describe_value,
    exceeds_doubles,
    js_number,
    json_problem,
    json_text,
    nests_too_deep,
    number_text,
)

LOG_ATTACHMENT = "trialkit.log.v1"
_MAX_ENTRY_BYTES = 8192
MAX_LOG_BYTES = 262_144
_MAX_LOGS = 1000


class PreparedLog(NamedTuple):
    """A log whose message and data core checked and copied, before it has a place in the trial."""

    payload: dict[str, Any]
    # The bytes of the compact text of the payload, with `1` and `0` for the sequence and offset.
    # A real entry is never smaller.
    size: int
    # The data nests too deep. Like a payload that is too big, it is not parsed: `number_log` names
    # the problem after the count, and a huge value costs one pass.
    too_deep: bool


def prepare_log(message: object, data: Any) -> PreparedLog:
    """Checks the message and copies the data as JSON.

    This runs the code of the application in `data` (`items`, `__float__`). It reads no count or
    byte total of the trial and holds no lock, so `number_log` takes them after it.
    """
    if not isinstance(message, str):
        _invalid("message must be a string", message)
    payload: dict[str, Any] = {"sequence": 1, "offsetMs": 0, "message": message}
    if data is not None:
        payload["data"] = data
    try:
        text = json_text(payload)
    except Exception:
        _invalid("data must be JSON (serialization failed)", "unserializable value")
    size = len(text.encode("utf-8"))
    too_deep = nests_too_deep('{"value":' + text + "}")
    if too_deep or size > _MAX_ENTRY_BYTES:
        return PreparedLog({}, size, too_deep=too_deep)
    try:
        return PreparedLog(_snapshot(text), size, too_deep=False)
    except Exception:
        _invalid("data must be JSON (serialization failed)", "unserializable value")


def number_log(
    prepared: PreparedLog, sequence: int, offset_ms: float, prior_bytes: int
) -> tuple[dict[str, Any], int]:
    """Numbers the log and checks it against the totals of the trial as they are now, in the order
    of TypeScript: the count, the levels, the size of the entry, the total.

    Returns the entry and the new byte total. It runs no code of the application.
    """
    if sequence > _MAX_LOGS:
        _invalid(f"count must be at most {_MAX_LOGS}", sequence)
    if prepared.too_deep:
        _invalid(f"data must be JSON ({TOO_DEEP})", "invalid value")
    size = prepared.size - 2 + len(str(sequence)) + len(number_text(offset_ms))
    if size > _MAX_ENTRY_BYTES:
        _invalid(f"payload must not exceed {_MAX_ENTRY_BYTES} UTF-8 bytes", size)
    total = prior_bytes + size
    if total > MAX_LOG_BYTES:
        _invalid(f"total payloads must not exceed {MAX_LOG_BYTES} UTF-8 bytes", total)
    entry = prepared.payload
    entry["sequence"] = sequence
    entry["offsetMs"] = offset_ms
    return entry, total


def _invalid(rule: str, value: object) -> NoReturn:
    raise misuse(TypeError(f"ctx.log: {rule}, got {describe_value(value)}"))


def _snapshot(text: str) -> dict[str, Any]:
    """Parse the generated JSON without recursion, including deeply nested values."""
    result: dict[str, Any] = {}
    stack: list[tuple[Any, str | None]] = [(result, None)]
    decode = json.JSONDecoder().raw_decode
    index = 1  # The payload is always an object.
    while index < len(text):
        char = text[index]
        if char in ",:":
            index += 1
            continue
        if char in "}]":
            stack.pop()
            index += 1
            continue
        if char in "{[":
            value: Any = {} if char == "{" else []
            index += 1
            container = True
        else:
            value, index = decode(text, index)
            container = False
            if index < len(text) and text[index] == ":" and isinstance(stack[-1][0], dict):
                stack[-1] = (stack[-1][0], value)
                continue
        parent, key = stack[-1]
        if isinstance(parent, list):
            parent.append(value)
        else:
            assert key is not None
            if key in parent:
                raise ValueError("duplicate JSON object key")
            parent[key] = value
            stack[-1] = (parent, None)
        if container:
            stack.append((value, None))
    return result


def is_log_entry(value: Any) -> bool:
    """Recognize a v1 payload from a history or attachment."""
    if not isinstance(value, dict) or set(value) - {"sequence", "offsetMs", "message", "data"}:
        return False
    if json_problem(value, 1) is not None:
        return False
    sequence = value.get("sequence")
    offset = value.get("offsetMs")
    if (
        isinstance(sequence, bool)
        or not isinstance(sequence, int | float)
        or (exceeds_doubles(sequence) if isinstance(sequence, int) else not math.isfinite(sequence))
        or not 1 <= sequence <= _MAX_LOGS
        or int(sequence) != sequence
    ):
        return False
    if (
        isinstance(offset, bool)
        or not isinstance(offset, int | float)
        or (exceeds_doubles(offset) if isinstance(offset, int) else not math.isfinite(offset))
        or offset < 0
    ):
        return False
    if not isinstance(value.get("message"), str) or ("data" in value and value["data"] is None):
        return False
    return len(json_text(value).encode("utf-8")) <= _MAX_ENTRY_BYTES


def format_logs(attachments: Sequence[Any]) -> list[str]:
    """Return bounded log diagnostics for a trial."""
    entries = [
        item.value
        for item in attachments
        if item.name == LOG_ATTACHMENT and is_log_entry(item.value)
    ]
    lines: list[str] = []
    remaining = 4096
    for entry in entries[:20]:
        detail = "" if "data" not in entry else " " + json_text(entry["data"])
        text = (
            f"#{js_number(entry['sequence'])} +{js_number(entry['offsetMs'])} ms "
            f"{entry['message']}{detail}"
        )
        clipped = text if len(text) <= 300 else text[:300] + "…"
        size = len(clipped.encode("utf-16-le", "surrogatepass")) // 2 + 1
        if size > remaining:
            break
        lines.append(clipped)
        remaining -= size
    if len(entries) > len(lines):
        lines.append(f"{len(entries) - len(lines)} log(s) omitted; see source JSONL")
    return lines
