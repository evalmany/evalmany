"""ECMAScript JSON parsing and serialization, including response number spelling."""

from __future__ import annotations

import json
import math
from collections.abc import Iterable, Iterator
from typing import Any, Literal, NoReturn, cast

from evalmany.core.internal import javascript_items, json_text, valid_json_syntax

from ._errors import misuse_error


def copy_plain_json(value: object, who: str) -> object:
    """Copy every member without calling custom containers. Split repeated references."""
    return _plain_json(value, who, copying=True)


def check_file_json(value: object, who: str) -> None:
    """Validate writer input without making a copy; response numbers may overflow."""
    _plain_json(value, who, copying=False)


def _plain_json(value: object, who: str, *, copying: bool) -> object:
    path = ["cassette"]
    ancestors: set[int] = set()
    frames: list[
        tuple[int, list[object] | dict[str, object] | None, Iterator[tuple[object, object]], bool]
    ] = []

    def refuse(detail: str) -> NoReturn:
        raise misuse_error(
            f"{who}: {''.join(path)} must contain plain JSON data: {detail}; use parsed JSON values"
        )

    def copy(item: object) -> object:
        if item is None or type(item) is bool or type(item) is str:
            return item
        if type(item) is float or type(item) is int:
            if not copying and type(item) is float:
                return item
            try:
                if math.isfinite(item):
                    return item
            except OverflowError:
                pass
            refuse("numbers must be finite")
        identity = id(item)
        if identity in ancestors:
            refuse("cycles are not allowed")
        target: list[object] | dict[str, object] | None
        children: Iterator[tuple[object, object]]
        array = type(item) is list
        if type(item) is list:
            target = [] if copying else None
            children = enumerate(item)
        elif type(item) is dict:
            target = {} if copying else None
            children = iter(item.items())
        else:
            refuse("expected a plain list, dict, or finite JSON scalar")
        ancestors.add(identity)
        frames.append((identity, target, children, array))
        return target

    result = copy(value)
    while frames:
        frame = frames[-1]
        identity, target, children, array = frame
        member = next(children, None)
        if member is None:
            ancestors.remove(identity)
            frames.pop()
            path.pop()
            continue
        key, item = member
        if array:
            path.append(f"[{key}]")
            child = copy(item)
            if isinstance(target, list):
                target.append(child)
        else:
            if type(key) is not str:
                refuse("object keys must be strings")
            path.append(f".{key}")
            child = copy(item)
            if isinstance(target, dict):
                target[key] = child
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


_Part = tuple[object, Literal["value", "text", "close"]]


def dumps(value: object, *, pretty: bool = False) -> str:
    """Emit compact or indented JSON without using the language stack."""
    out: list[str] = []
    todo: list[_Part] = [(value, "value")]
    ancestors: set[int] = set()
    parents: list[int] = []
    while todo:
        item, kind = todo.pop()
        if kind != "value":
            out.append(cast(str, item))
            if kind == "close":
                ancestors.remove(parents.pop())
        elif isinstance(item, dict | list):
            identity = id(item)
            if identity in ancestors:
                raise ValueError("response JSON contains a cycle; use a parsed JSON body")
            ancestors.add(identity)
            depth = len(parents) if pretty else None
            parents.append(identity)
            _open_container(item, out, todo, depth)
        elif isinstance(item, float) and not math.isfinite(item):
            out.append("null")
        else:
            out.append(json_text(item))
    return "".join(out)


def _open_container(
    item: dict[Any, Any] | list[Any],
    out: list[str],
    todo: list[_Part],
    depth: int | None,
) -> None:
    indent = "\n" + "  " * (depth + 1) if depth is not None and item else ""
    closing = "\n" + "  " * depth if depth is not None and item else ""
    separator = "," + indent
    if isinstance(item, dict):
        if any(not isinstance(name, str) for name in item):
            raise TypeError("JSON object keys must be strings")
        out.append("{")
        todo.append((closing + "}", "close"))
        colon = ": " if depth is not None else ":"
        members = javascript_items(item)
        for index in range(len(members) - 1, -1, -1):
            name, child = members[index]
            todo.append((child, "value"))
            prefix = separator if index > 0 else indent
            todo.append((prefix + json_text(name) + colon, "text"))
    else:
        out.append("[")
        todo.append((closing + "]", "close"))
        for index in range(len(item) - 1, -1, -1):
            todo.append((item[index], "value"))
            if index > 0:
                todo.append((separator, "text"))
            elif indent:
                todo.append((indent, "text"))


def utf8(text: str) -> bytes:
    """TextEncoder replaces lone UTF-16 surrogates, rather than failing or writing '?' ."""
    well_formed = text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")
    return well_formed.encode("utf-8")
