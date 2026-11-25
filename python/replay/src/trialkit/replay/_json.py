"""ECMAScript JSON parsing and serialization, including response number spelling."""

from __future__ import annotations

import json
import math
from typing import Any

from trialkit.core.internal import json_text


def _constant(value: str) -> object:
    raise ValueError(f"{value} is not valid JSON")


def loads(text: str) -> Any:
    """Parse JSON numbers as doubles; reject Python's non-JSON numeric constants."""
    try:
        return json.loads(text, parse_int=float, parse_float=float, parse_constant=_constant)
    except RecursionError as error:
        raise ValueError("JSON is nested too deeply") from error


def dumps(value: object) -> str:
    """Write JSON as JavaScript does: non-finite response numbers become null."""
    # Copy containers iteratively. Core's writer owns number spelling, key order and surrogates.
    holder: list[object] = [None]
    todo: list[tuple[object, Any, Any, int]] = [(value, holder, 0, 0)]
    while todo:
        item, parent, key, depth = todo.pop()
        if depth > 500:
            raise ValueError("JSON is nested deeper than 500 levels or contains a cycle")
        if isinstance(item, dict):
            result: dict[str, object] = {}
            parent[key] = result
            for name, child in item.items():
                if not isinstance(name, str):
                    raise TypeError("JSON object keys must be strings")
                result[name] = child
            todo.extend((child, result, name, depth + 1) for name, child in item.items())
        elif isinstance(item, list):
            array: list[object] = [None] * len(item)
            parent[key] = array
            todo.extend((child, array, index, depth + 1) for index, child in enumerate(item))
        elif isinstance(item, float) and not math.isfinite(item):
            parent[key] = None
        else:
            parent[key] = item
    return json_text(holder[0])


def pretty(value: object) -> str:
    """Indent compact JSON without changing ECMAScript numbers or escaped strings."""
    text = dumps(value)
    out: list[str] = []
    depth = 0
    quoted = False
    escaped = False
    for index, char in enumerate(text):
        if quoted:
            out.append(char)
            if char == '"' and not escaped:
                quoted = False
            escaped = char == "\\" and not escaped
        elif char == '"':
            quoted = True
            out.append(char)
        elif char in "[{":
            out.append(char)
            depth += 1
            if text[index + 1] not in "]}":
                out.append("\n" + "  " * depth)
        elif char in "]}":
            depth -= 1
            if text[index - 1] not in "[{":
                out.append("\n" + "  " * depth)
            out.append(char)
        elif char == ",":
            out.append(",\n" + "  " * depth)
        elif char == ":":
            out.append(": ")
        else:
            out.append(char)
    return "".join(out) + "\n"


def utf8(text: str) -> bytes:
    """TextEncoder replaces lone UTF-16 surrogates, rather than failing or writing '?' ."""
    well_formed = text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")
    return well_formed.encode("utf-8")
