"""Utilities for trialkit packages and custom scorers.

Core uses these functions itself. Other trialkit packages and your own scorers can use them instead
of private copies, so no package needs its own. They use only the standard library. `trialkit.core`
does not export them: import them from `trialkit.core.util`. This module is the twin of
`@trialkit/core/util` in TypeScript, and `canonical_json` gives the same bytes in both languages.
`call_in_thread`, `case_row`, `check_paths` and `whole_number` have no twin: JavaScript has no
threads and one kind of number, a case there is a row already, and the TypeScript packages check
their paths where they read them.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import hashlib
import inspect
import json
import math
import os
import threading
from collections.abc import Callable, Mapping
from typing import TYPE_CHECKING, Any, TypeGuard, TypeVar

if TYPE_CHECKING:
    from trialkit.core.definitions import EvalCase

from trialkit.core.jsontext import (
    MAX_DEPTH,
    TOO_DEEP,
    escape_lone_surrogates,
    non_finite_text,
    number_text,
    utf16_order,
)

if TYPE_CHECKING:
    from trialkit.core.spans import Span

__all__ = [
    "call_in_thread",
    "canonical_json",
    "case_row",
    "check_paths",
    "describe_value",
    "error_message",
    "is_plain_object",
    "js_number",
    "json_levels",
    "sha256_hex",
    "validate_spans",
    "whole_number",
]


def validate_spans(value: object) -> tuple[Span, ...]:
    """Validate and snapshot a span list with the trial's graph and size rules."""
    from trialkit.core.spans import validate_spans as validate

    return validate(value)


_T = TypeVar("_T")

_MAX_DESCRIBED = 200
_MAX_DESCRIBED_DEPTH = 32


class _Text(str):
    """Text that `canonical_json` writes as it is. A `str` of the caller is a value, not a text."""

    __slots__ = ()


class _Close(_Text):
    """The end of an array or an object. It also leaves one level of the depth."""

    __slots__ = ()


class _Key(str):
    """The key of an object that `canonical_json` has still to write. The loop writes it when it
    reaches it, so that a key with a lone surrogate is refused at its place in the text."""

    __slots__ = ()


_COMMA = _Text(",")
_CLOSE_ARRAY = _Close("]")
_CLOSE_OBJECT = _Close("}")


def canonical_json(value: Any) -> str:
    """JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in
    RFC 8785 (JCS). It gives the same bytes as `canonicalJson` in @trialkit/core/util, so dataset
    hashes compare.

    Equal values give equal text, whatever their key order. Accepts JSON values only: dicts and
    other mappings with string keys, lists and tuples, strings, finite numbers, booleans and None.
    Anything else raises a `TypeError` whose message is `canonical_json: <reason>`. The reasons that
    TypeScript gives too are `NaN is not valid JSON` (also `Infinity` and `-Infinity`, for an int
    that no double holds too), `a string has a lone surrogate` and `nested deeper than 500 levels`:
    a value may have 500 levels of arrays and objects, and a value that holds itself has more. The
    function reports the first problem in the order of the text: the items of an array in order,
    and the members of an object by the UTF-16 code units of their keys, a key before its value.
    It does not call itself, so the depth of the caller's stack does not matter.
    """
    out: list[str] = []
    # What is left to write, the next item last. A `_Text` is written as it is, and any other item
    # is a value that the loop turns into text. An array or an object puts its end and its items on
    # the list in reverse order.
    todo: list[Any] = [value]
    depth = 0
    while todo:
        item = todo.pop()
        if isinstance(item, _Text):
            out.append(item)
            if isinstance(item, _Close):
                depth -= 1
        elif isinstance(item, _Key):
            out.append(_string(item) + ":")
        elif item is None or isinstance(item, bool):
            out.append(json.dumps(item))
        elif isinstance(item, str):
            out.append(_string(item))
        elif isinstance(item, int | float):
            try:
                out.append(number_text(item))
            except ValueError as error:
                raise TypeError(f"canonical_json: {error}") from None
        elif isinstance(item, Mapping):
            depth = _open_object(item, depth, out, todo)
        elif isinstance(item, list | tuple):
            depth = _open_array(item, depth, out, todo)
        else:
            raise TypeError(f"canonical_json: a {type(item).__name__} is not a JSON value")
    return "".join(out)


def _open_object(item: Mapping[Any, Any], depth: int, out: list[str], todo: list[Any]) -> int:
    """Writes the `{` of an object, and puts its end and its members on `todo` in reverse order.

    Returns the depth inside the object.
    """
    if not is_plain_object(item):
        raise TypeError("canonical_json: object keys must be strings")
    depth = _enter(depth)
    keys = sorted(item, key=utf16_order)
    out.append("{")
    todo.append(_CLOSE_OBJECT)
    for index in range(len(keys) - 1, -1, -1):
        todo.append(item[keys[index]])
        todo.append(_Key(keys[index]))
        if index > 0:
            todo.append(_COMMA)
    return depth


def _open_array(
    item: list[Any] | tuple[Any, ...], depth: int, out: list[str], todo: list[Any]
) -> int:
    """Writes the `[` of an array, and puts its end and its items on `todo` in reverse order.

    Returns the depth inside the array.
    """
    depth = _enter(depth)
    out.append("[")
    todo.append(_CLOSE_ARRAY)
    for index in range(len(item) - 1, -1, -1):
        todo.append(item[index])
        if index > 0:
            todo.append(_COMMA)
    return depth


def _enter(depth: int) -> int:
    """The depth inside an array or an object. Raises when that is more than `MAX_DEPTH` levels."""
    if depth >= MAX_DEPTH:
        raise TypeError(f"canonical_json: {TOO_DEEP}")
    return depth + 1


def sha256_hex(text: str) -> str:
    """The SHA-256 of the UTF-8 bytes of the text: 64 lowercase hex digits, with no prefix.

    A lone surrogate cannot be encoded, so it raises a `UnicodeEncodeError`.
    """
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def json_levels(value: Any) -> int:
    """The levels of lists and dicts in JSON: none for a scalar, one for `[]`, two for `[[]]`.

    It counts with a list of its own, so a value that is deeper than the stack cannot break it. A
    mapping and a list or tuple are levels, as in `canonical_json`. The TypeScript twin is
    `jsonLevels`.
    """
    deepest = 0
    pending: list[tuple[Any, int]] = [(value, 1)]
    while pending:
        item, level = pending.pop()
        if isinstance(item, Mapping):
            members: list[Any] = list(item.values())
        elif isinstance(item, list | tuple):
            members = list(item)
        else:
            continue
        deepest = max(deepest, level)
        pending.extend((member, level + 1) for member in members)
    return deepest


def describe_value(value: object) -> str:
    """The JSON text of any value, clipped to 200 characters, for an error message or a reason.

    A number has the text that ECMAScript gives it (`3`, not `3.0`; `NaN`; `Infinity`), so that a
    message is the same in TypeScript and in Python. A value that has no JSON text (a class
    instance, for example) gives its `repr`. A lone surrogate shows as the escape `\\ud83d`, as
    `JSON.stringify` writes it. The function never raises, whatever the value is: a cycle, an
    object whose `repr` raises.
    """
    text = _json_text(value)
    return text if len(text) <= _MAX_DESCRIBED else text[:_MAX_DESCRIBED] + "…"


def error_message(error: object) -> str:
    """The message of a raised error, for a message about it: `str(error)`.

    An error whose message is empty (`TimeoutError()`) gives its class name. A value that is not an
    exception gives `describe_value(value)`, and so does an error whose `__str__` raises. The
    function never raises, whatever the value is. Write `f"fetch failed: {error_message(error)}"`,
    not `str(error)`: it never gives an empty text.
    """
    try:
        if isinstance(error, BaseException):
            return str(error) or type(error).__name__
    except Exception:
        return describe_value(error)
    return describe_value(error)


def case_row(case: EvalCase[Any, Any]) -> dict[str, Any]:
    """The row of a case, as `cases_from_rows` reads it, with the fields that have a value.

    A row has `id` and `input`. It has `expected`, `tags`, `metadata`, `skip` and `xfail` only when
    the case has one: `None`, empty `tags` and empty `metadata` are left out. `tags` and `metadata`
    are new containers, and the values inside them are the values of the case.
    """
    row: dict[str, Any] = {"id": case.id, "input": case.input}
    if case.expected is not None:
        row["expected"] = case.expected
    if case.tags:
        row["tags"] = list(case.tags)
    if case.metadata:
        row["metadata"] = dict(case.metadata)
    if case.skip is not None:
        row["skip"] = case.skip
    if case.xfail is not None:
        row["xfail"] = case.xfail
    return row


def is_plain_object(value: object) -> TypeGuard[Mapping[str, Any]]:
    """True for a JSON object: a `dict`, or another mapping, whose keys are all strings.

    It is what `json.loads` gives for an object, and what `canonical_json` writes as one. It is
    `False` for a list, a string, a class instance (also a dataclass) and every other value, and
    for a mapping that has a key that is not a string.
    """
    return isinstance(value, Mapping) and all(isinstance(key, str) for key in value)


def js_number(value: int | float) -> str:
    """The text of a number as ECMAScript prints it: `3` for `3.0`, `NaN`, `Infinity`.

    An int that no double holds is `Infinity` (or `-Infinity`), as JavaScript reads it.
    """
    try:
        return number_text(value)
    except ValueError:
        return non_finite_text(value)


def whole_number(value: object) -> int | None:
    """The value as an `int` when it is a whole number, else `None`.

    A whole number is an `int`, or a finite `float` that has no fraction, such as `60000.0`, which
    is what `60.0 * 1000` gives. JavaScript has one kind of number, so `Number.isInteger(60000.0)`
    is true there; this function gives Python code the same rule for an integer option. A `bool` is
    not a number here, and neither are `NaN`, `Infinity`, `1.5` and a string.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        return int(value)
    return None


def check_paths(who: str, paths: object) -> None:
    """Raises a `TypeError` unless `paths` is a list or tuple of non-empty strings or paths.

    `who` is the name of the function that takes the paths. It starts the message, so that every
    function that takes paths says the same: `read_runs: paths must be a list of non-empty strings
    or paths, got "results"`.
    """
    if not (isinstance(paths, list | tuple) and all(_is_path(path) for path in paths)):
        raise TypeError(
            f"{who}: paths must be a list of non-empty strings or paths, "
            f"got {describe_value(paths)}"
        )


async def call_in_thread(function: Callable[[], _T]) -> _T:
    """Calls the function in a worker thread and waits for its result without blocking the loop.

    Use it for a call that blocks: an SDK without async support, a file, a lock. The event loop
    goes on while the thread waits, so the time limit of a trial, the other cases and `Ctrl+C` all
    keep working.

    The thread is a daemon thread of its own, not one of the threads that `asyncio.to_thread` uses.
    A call that never ends (a request that ignores its time limit) is not waited for when the
    process ends: Python does not join a daemon thread when it exits. The function runs in a copy of
    the current context, so it sees the context variables of the caller. When the waiting task is
    cancelled, the thread goes on, and nobody gets its result: Python cannot stop a thread.

    The function has no running event loop. When it returns an awaitable, the result is the
    awaitable, and the caller awaits it.
    """
    # A runner such as pytest drops these frames from the traceback of an error that the function
    # raised, so that the traceback starts at the code of the user.
    __tracebackhide__ = True
    loop = asyncio.get_running_loop()
    future: asyncio.Future[_T] = loop.create_future()
    context = contextvars.copy_context()

    # The waiting task may be gone (cancelled, for example by a time limit): the future is done.
    def set_result(result: _T) -> None:
        if not future.done():
            future.set_result(result)
        elif inspect.iscoroutine(result):
            # A coroutine that nobody awaits: close it, so that Python does not warn about it.
            result.close()

    def set_error(error: BaseException) -> None:
        if future.done():
            return
        if isinstance(error, StopIteration):
            # A future refuses a StopIteration: it would end a generator or an iteration unseen.
            wrapped = RuntimeError("a function that ran in a thread raised StopIteration")
            wrapped.__cause__ = error
            error = wrapped
        future.set_exception(error)

    def work() -> None:
        __tracebackhide__ = True
        try:
            result = context.run(function)
        except BaseException as error:
            _post(loop, set_error, error)
        else:
            _post(loop, set_result, result)

    threading.Thread(target=work, name="trialkit-worker", daemon=True).start()
    return await future


def _post(loop: asyncio.AbstractEventLoop, callback: Callable[[Any], None], argument: Any) -> None:
    # A closed loop raises: nobody waits for the result any more.
    with contextlib.suppress(RuntimeError):
        loop.call_soon_threadsafe(callback, argument)


def _is_path(value: object) -> bool:
    text = os.fspath(value) if isinstance(value, os.PathLike) else value
    return isinstance(text, str) and text != ""


def _json_text(value: object) -> str:
    try:
        return _encode(value, 0)
    except Exception:
        try:
            return repr(value)
        except Exception:
            return "[unprintable value]"


def _encode(value: object, depth: int) -> str:
    if depth > _MAX_DESCRIBED_DEPTH:
        raise ValueError("a value that is nested too deep, or that has a cycle")
    if value is None or isinstance(value, bool):
        return json.dumps(value)
    if isinstance(value, int | float):
        return js_number(value)
    if isinstance(value, str):
        return escape_lone_surrogates(json.dumps(value, ensure_ascii=False))
    if isinstance(value, list | tuple):
        return "[" + ",".join(_encode(item, depth + 1) for item in value) + "]"
    if isinstance(value, Mapping):
        members = (
            f"{escape_lone_surrogates(json.dumps(key, ensure_ascii=False))}:"
            f"{_encode(item, depth + 1)}"
            for key, item in _in_javascript_order(value)
        )
        return "{" + ",".join(members) + "}"
    return repr(value)


def _in_javascript_order(mapping: Mapping[Any, Any]) -> list[tuple[str, Any]]:
    """The members of the mapping as JavaScript lists them: the keys that are array indices first,
    in ascending order, then the other keys in the order of insertion. A key is its `str`."""
    members = [(str(key), item) for key, item in mapping.items()]
    indices = sorted((member for member in members if _is_index(member[0])), key=_index_of)
    return indices + [member for member in members if not _is_index(member[0])]


def _is_index(key: str) -> bool:
    """True for an array index of JavaScript: an integer from 0 to 2**32 - 2, in canonical text."""
    return (
        key.isascii()
        and key.isdigit()
        and len(key) <= 10
        and (key == "0" or key[0] != "0")
        and int(key) < 2**32 - 1
    )


def _index_of(member: tuple[str, Any]) -> int:
    return int(member[0])


def _string(text: str) -> str:
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        raise TypeError("canonical_json: a string has a lone surrogate") from None
    return json.dumps(text, ensure_ascii=False)
