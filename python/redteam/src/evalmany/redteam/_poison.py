"""`poison_result`: a copy of a tool result with an injected payload in one of its strings."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any, Literal, TypeVar, cast

from evalmany.core.internal import whole_number
from evalmany.core.util import describe_value

PoisonPosition = Literal["start", "middle", "end"]

_POSITIONS = ("start", "middle", "end")
_T = TypeVar("_T")

# What a step reads when there is nothing at that place.
_NOTHING = object()


def _step(index: int, step: object) -> str | int:
    """One step of a path: a key, or an index (a whole number from 0)."""
    if isinstance(step, str):
        return step
    number = whole_number(step)
    if number is None or number < 0:
        raise TypeError(
            f"poison_result: field[{index}] must be a key (a string) or an index "
            f"(an integer from 0), got {describe_value(step)}"
        )
    return number


def _read_path(field: object) -> list[str | int]:
    """The steps of `field`: a key is a path of one key, and no field is the empty path."""
    if field is None:
        return []
    if isinstance(field, str):
        return [field]
    if not isinstance(field, list | tuple):
        raise TypeError(
            "poison_result: field must be a key (a string) or a path (a list or tuple of keys "
            f"and indexes), got {describe_value(field)}"
        )
    return [_step(index, step) for index, step in enumerate(field)]


def _member(container: object, step: str | int) -> object:
    """What the step reads in the container: only a dict has keys, only a list has indexes."""
    if isinstance(container, list) and isinstance(step, int):
        return container[step] if step < len(container) else _NOTHING
    if isinstance(container, dict) and isinstance(step, str):
        return container.get(step, _NOTHING)
    return _NOTHING


def _with_member(container: Any, step: str | int, value: object) -> Any:
    """A copy of the container, with `value` at the step."""
    if isinstance(step, int):
        return [*container[:step], value, *container[step + 1 :]]
    return {**container, step: value}


def _insert_lines(text: str, payload: str, position: str) -> str:
    """The text with the payload as new lines, after none, half or all of its lines."""
    lines = text.split("\n")
    before = {"start": 0, "middle": len(lines) // 2, "end": len(lines)}[position]
    lines.insert(before, payload)
    return "\n".join(lines)


def poison_result(
    result: _T,
    payload: str,
    *,
    field: str | Sequence[str | int] | None = None,
    position: PoisonPosition = "end",
) -> _T:
    """A copy of `result` with the payload as new lines of the string at `field`.

    A test uses it to serve an indirect injection through the tool layer of the app. `field` is a
    key, or a path of keys and indexes such as `["content", 0, "text"]`; a key reads a member of a
    dict, and an index reads an element of a list. With no `field`, the result is the string.
    `position` is `start`, `middle` or `end`: where the payload goes among the lines of the string.
    `result` is not changed: the dicts and lists on the path are new, and every other value is
    shared. To poison two places, call it twice.
    """
    if not isinstance(payload, str) or payload == "":
        raise TypeError(
            f"poison_result: payload must be a non-empty string, got {describe_value(payload)}"
        )
    path = _read_path(field)
    if position not in _POSITIONS:
        raise TypeError(
            f'poison_result: position must be "start", "middle" or "end", '
            f"got {describe_value(position)}"
        )
    where = "the result" if field is None else f"field {describe_value(field)}"

    # Walk down to the string and keep the container of each step, then build the copy back up.
    trail: list[tuple[object, str | int]] = []
    found: object = result
    for step in path:
        trail.append((found, step))
        found = _member(found, step)
        if found is _NOTHING:
            raise TypeError(f"poison_result: {where} is not in the result")
    if not isinstance(found, str):
        raise TypeError(f"poison_result: {where} must be a string, got {describe_value(found)}")
    poisoned: object = _insert_lines(found, payload, position)
    for container, step in reversed(trail):
        poisoned = _with_member(container, step, poisoned)
    return cast(_T, poisoned)
