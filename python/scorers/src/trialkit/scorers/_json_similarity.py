"""Bounded partial credit over the structure and values of plain JSON data."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, TypeAlias, cast

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.adapter import misuse
from trialkit.core.internal import js_number, utf16_order
from trialkit.core.util import describe_value

from ._common import (
    UNSET,
    expected_from,
    finite,
    meets_similarity_threshold,
    pick,
    sum_similarities,
    unit,
)
from ._numeric_set import relative_similarity
from ._text import MAX_EDIT_WORK, edit_similarity, edit_text, levenshtein

_MAX_DEPTH = 64
_MAX_NODES = 10_000
_MAX_TEXT = 100_000
_MAX_KEY = 10_000
_SHOWN = 5
_MAX_PATH = 80

_Json: TypeAlias = "bool | float | str | list[_Json] | dict[str, _Json] | None"


def json_similarity(
    *,
    name: str = "json-similarity",
    threshold: float = 0.8,
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    """Score partial agreement over the keys, positions and leaves of plain JSON."""
    if not isinstance(name, str) or not name:
        raise TypeError(
            f"json_similarity: name must be a non-empty string, got {describe_value(name)}"
        )
    unit(name, "threshold", threshold)
    if output is not None and not callable(output):
        raise TypeError(f"{name}: output must be callable, got {describe_value(output)}")
    wanted = expected_from(name, expected, lambda value: _snapshot(name, "expected", value))

    @scorer(name=name, version="1")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        want = wanted(case)
        selected = pick(raw, output)
        try:
            actual = _snapshot(name, "output", selected)
        except (TypeError, ValueError) as error:
            misuse(error)
            raise
        return _compare(name, actual, want, threshold)

    return compare


def _snapshot(name: str, side: str, value: Any) -> _Json:
    root: list[_Json] = [None]
    pending: list[tuple[Any, int, list[_Json] | dict[str, _Json], int | str]] = [
        (value, 0, root, 0)
    ]
    nodes = 1
    text = 0

    def count_nodes(children: int) -> None:
        nonlocal nodes
        nodes += children
        if nodes > _MAX_NODES:
            raise ValueError(f"{name}: {side} may have at most {_MAX_NODES} nodes")

    def count_text(units: int) -> None:
        nonlocal text
        text += units
        if text > _MAX_TEXT:
            raise ValueError(
                f"{name}: {side} may have at most {_MAX_TEXT} UTF-16 code units of text and keys"
            )

    def read(raw: Any, depth: int) -> _Json:
        if raw is None or type(raw) is bool:
            return raw
        if type(raw) in (float, int):
            return finite(name, side, raw)
        if type(raw) is str:
            checked = edit_text(name, side, raw)
            count_text(len(checked.encode("utf-16-le")) // 2)
            return checked
        if type(raw) not in (list, tuple, dict):
            raise TypeError(f"{name}: {side} must be plain JSON data")
        if depth >= _MAX_DEPTH:
            raise ValueError(
                f"{name}: {side} may have at most {_MAX_DEPTH} container levels "
                "and must not be cyclic"
            )
        count_nodes(len(raw))
        if type(raw) is dict:
            obj: dict[str, _Json] = {}
            order: dict[str, bytes] = {}
            for key in raw:
                if type(key) is not str:
                    raise TypeError(f"{name}: {side} JSON object keys must be strings")
                order[key] = _key_bytes(name, side, key)
                count_text(len(order[key]) // 2)
            ordered = sorted(raw, key=order.__getitem__, reverse=True)
            pending.extend((raw[key], depth + 1, obj, key) for key in ordered)
            return obj
        array: list[_Json] = [None] * len(raw)
        pending.extend(
            (raw[index], depth + 1, array, index) for index in range(len(raw) - 1, -1, -1)
        )
        return array

    while pending:
        raw, depth, target, key = pending.pop()
        node = read(raw, depth)
        if isinstance(target, list):
            target[cast(int, key)] = node
        else:
            target[cast(str, key)] = node
    return root[0]


def _key_bytes(name: str, side: str, key: str) -> bytes:
    if len(key) <= _MAX_KEY:
        try:
            encoded = key.encode("utf-16-be")
            if len(encoded) <= 2 * _MAX_KEY:
                return encoded
        except UnicodeEncodeError:
            pass
    raise TypeError(
        f"{name}: {side} key must be valid Unicode with at most {_MAX_KEY} UTF-16 code units"
    )


class _Missing:
    pass


_MISSING = _Missing()


@dataclass(slots=True)
class _Path:
    parent: _Path | None
    key: str | int


@dataclass(slots=True)
class _Visit:
    actual: _Json | _Missing
    want: _Json | _Missing
    path: _Path | None


def _path_text(path: _Path | None) -> str:
    segments: list[str | int] = []
    while path is not None:
        segments.append(path.key)
        path = path.parent
    prefix = "$"
    for segment in reversed(segments):
        if len(prefix) == _MAX_PATH:
            return prefix + "…"
        prefix += "/"
        for point in str(segment):
            escaped = "~0" if point == "~" else "~1" if point == "/" else point
            if len(prefix) + len(escaped) > _MAX_PATH:
                return prefix + "…"
            prefix += escaped
    return prefix


def _schedule(pending: list[_Visit | int], item: _Visit) -> bool:
    actual, want, path = item.actual, item.want, item.path
    if isinstance(actual, list) and isinstance(want, list):
        length = max(len(actual), len(want))
        pending.append(length)
        pending.extend(
            _Visit(
                actual[index] if index < len(actual) else _MISSING,
                want[index] if index < len(want) else _MISSING,
                _Path(path, index),
            )
            for index in range(length - 1, -1, -1)
        )
        return True
    if isinstance(actual, dict) and isinstance(want, dict):
        ordered = sorted(actual.keys() | want.keys(), key=utf16_order, reverse=True)
        pending.append(len(ordered))
        pending.extend(
            _Visit(actual.get(key, _MISSING), want.get(key, _MISSING), _Path(path, key))
            for key in ordered
        )
        return True
    return False


def _compare(name: str, actual: _Json, want: _Json, threshold: float) -> ScoreValue:
    pending: list[_Visit | int] = [_Visit(actual, want, None)]
    values: list[float] = []
    worst: list[tuple[float, _Path | None]] = []
    cells = 0

    def atom(a: _Json | _Missing, b: _Json | _Missing) -> float:
        nonlocal cells
        if a is b and not isinstance(a, str):
            return 1
        if isinstance(a, float) and isinstance(b, float):
            return relative_similarity(a, b, abs(a - b))
        if not isinstance(a, str) or not isinstance(b, str):
            return 0
        equal = a == b
        cells += 1 if equal else max(1, len(a)) * max(1, len(b))
        if cells > MAX_EDIT_WORK:
            raise misuse(
                ValueError(
                    f"{name}: string similarity exceeds {MAX_EDIT_WORK} edit cells; "
                    "shorten the strings"
                )
            )
        if equal:
            return 1
        return edit_similarity(levenshtein(a, b), max(len(a), len(b)))

    while pending:
        item = pending.pop()
        if isinstance(item, int):
            start = len(values) - item
            total = sum_similarities(values, start)
            del values[start:]
            values.append(total / item if item else 1)
        elif not _schedule(pending, item):
            member = atom(item.actual, item.want)
            values.append(member)
            if member < 1:
                _record_finding(worst, member, item.path)
    value = values[0]
    passed = meets_similarity_threshold(value, threshold)
    rounded = " (within rounding)" if passed and value < threshold else ""
    details = (
        ", ".join(
            f"{describe_value(_path_text(path))} = {js_number(member)}" for member, path in worst
        )
        or "none"
    )
    return ScoreValue(
        value,
        passed,
        f"similarity {js_number(value)} (minimum {js_number(threshold)}){rounded}; "
        f"lowest paths: {details}",
    )


def _record_finding(
    worst: list[tuple[float, _Path | None]], value: float, path: _Path | None
) -> None:
    for index, (other, _) in enumerate(worst):
        if value < other:
            worst.insert(index, (value, path))
            if len(worst) > _SHOWN:
                worst.pop()
            return
    if len(worst) < _SHOWN:
        worst.append((value, path))
