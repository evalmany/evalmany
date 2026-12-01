"""ECMAScript JSON parsing and serialization, including response number spelling."""

from __future__ import annotations

import json
import math
from collections.abc import Iterable, Iterator
from typing import Any, NoReturn, cast

from trialkit.core.internal import javascript_items, json_text, valid_json_syntax

from ._errors import misuse_error


def copy_plain_json(value: object, who: str) -> object:
    """Check every member without calling custom containers. Split repeated references."""
    path = ["cassette"]
    ancestors: set[int] = set()
    frames: list[tuple[int, list[object] | dict[str, object], Iterator[tuple[object, object]]]] = []

    def refuse(detail: str) -> NoReturn:
        raise misuse_error(
            f"{who}: {''.join(path)} must contain plain JSON data: {detail}; use parsed JSON values"
        )

    def copy(item: object) -> object:
        if item is None or type(item) is bool or type(item) is str:
            return item
        if type(item) is float or type(item) is int:
            try:
                if math.isfinite(item):
                    return item
            except OverflowError:
                pass
            refuse("numbers must be finite")
        identity = id(item)
        if identity in ancestors:
            refuse("cycles are not allowed")
        target: list[object] | dict[str, object]
        children: Iterator[tuple[object, object]]
        if type(item) is list:
            target = []
            children = enumerate(item)
        elif type(item) is dict:
            target = {}
            children = iter(item.items())
        else:
            refuse("expected a plain list, dict, or finite JSON scalar")
        ancestors.add(identity)
        frames.append((identity, target, children))
        return target

    result = copy(value)
    while frames:
        frame = frames[-1]
        identity, target, children = frame
        member = next(children, None)
        if member is None:
            ancestors.remove(identity)
            frames.pop()
            path.pop()
            continue
        key, item = member
        if isinstance(target, list):
            path.append(f"[{key}]")
            target.append(copy(item))
        else:
            if type(key) is not str:
                refuse("object keys must be strings")
            path.append(f".{key}")
            target[key] = copy(item)
        if frames[-1] is frame:
            path.pop()
    return result


def normalize_numbers(value: Any) -> Any:
    """Replace overflow doubles in an owned parsed JSON value."""
    if type(value) is float and not math.isfinite(value):
        return None
    pending = [value]
    while pending:
        item = pending.pop()
        members: Iterable[tuple[Any, Any]]
        if type(item) is list:
            members = enumerate(item)
        elif type(item) is dict:
            members = item.items()
        else:
            continue
        for key, child in members:
            if type(child) is float and not math.isfinite(child):
                item[key] = None
            elif type(child) in (list, dict):
                pending.append(child)
    return value


def _constant(value: str) -> object:
    raise ValueError(f"{value} is not valid JSON")


def loads(text: str) -> Any:
    """Parse JSON numbers as doubles; reject Python's non-JSON numeric constants."""
    try:
        return json.loads(text, parse_int=float, parse_float=float, parse_constant=_constant)
    except RecursionError:
        return _loads_nested(text)


def _loads_nested(text: str) -> Any:
    """Use the standard scalar decoder after an iterative syntax check, without parser recursion."""
    if not valid_json_syntax(text):
        raise ValueError("response body is not valid JSON")
    decoder = json.JSONDecoder(parse_int=float, parse_float=float, parse_constant=_constant)
    root: list[Any] = []
    containers: list[list[Any] | dict[str, Any]] = [root]
    keys: list[str | None] = [None]
    index = 0
    while index < len(text):
        char = text[index]
        if char in " \t\r\n,:":
            index += 1
            continue
        if char in "]}":
            containers.pop()
            keys.pop()
            index += 1
            continue
        opening = char in "[{"
        if opening:
            value: Any = [] if char == "[" else {}
            index += 1
        else:
            value, index = decoder.raw_decode(text, index)
        parent = containers[-1]
        if isinstance(parent, dict):
            key = keys[-1]
            if key is None:
                keys[-1] = cast(str, value)
                continue
            parent[key] = value
            keys[-1] = None
        else:
            parent.append(value)
        if opening:
            containers.append(value)
            keys.append(None)
    return root[0]


def dumps(value: object) -> str:
    """Write response JSON without charging the request-key depth limit to its containers."""
    out: list[str] = []
    todo: list[tuple[object, bool]] = [(value, False)]
    ancestors: set[int] = set()
    parents: list[int] = []
    while todo:
        item, literal = todo.pop()
        if literal:
            text = cast(str, item)
            out.append(text)
            if text in ("]", "}"):
                ancestors.remove(parents.pop())
        elif isinstance(item, dict | list | tuple):
            identity = id(item)
            if identity in ancestors:
                raise ValueError("response JSON contains a cycle; use a parsed JSON body")
            ancestors.add(identity)
            parents.append(identity)
            _open_container(item, out, todo)
        elif isinstance(item, float) and not math.isfinite(item):
            out.append("null")
        else:
            out.append(json_text(item))
    return "".join(out)


def _open_container(
    item: dict[Any, Any] | list[Any] | tuple[Any, ...],
    out: list[str],
    todo: list[tuple[object, bool]],
) -> None:
    if isinstance(item, dict):
        if any(not isinstance(name, str) for name in item):
            raise TypeError("JSON object keys must be strings")
        out.append("{")
        todo.append(("}", True))
        members = javascript_items(item)
        for index in range(len(members) - 1, -1, -1):
            name, child = members[index]
            todo.append((child, False))
            todo.append((json_text(name) + ":", True))
            if index > 0:
                todo.append((",", True))
    else:
        out.append("[")
        todo.append(("]", True))
        for index in range(len(item) - 1, -1, -1):
            todo.append((item[index], False))
            if index > 0:
                todo.append((",", True))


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
