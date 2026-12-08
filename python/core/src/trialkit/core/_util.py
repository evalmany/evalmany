"""The helpers that `trialkit.core.util` and `trialkit.core.internal` export.

Core imports helpers from their defining modules. Other packages use the public `util` and
`internal` modules. All helpers use only the standard library.

- `canonical_json` matches the canonical JSON bytes of TypeScript.
- `call_in_thread` runs blocking work without holding up the event loop or process exit.
- `case_row` and `check_paths` handle Python case objects and file paths.
- `retrieve_exception` reads abandoned future errors so asyncio does not log them.
- `to_fixed` provides ECMAScript number formatting.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import functools
import hashlib
import inspect
import json
import math
import os
import threading
import time
from collections.abc import Callable, Mapping
from difflib import get_close_matches
from fractions import Fraction
from queue import SimpleQueue
from typing import TYPE_CHECKING, Any, ParamSpec, TypeGuard, TypeVar, cast

from trialkit.core._errors import misuse
from trialkit.core._jsontext import (
    MAX_DEPTH,
    TOO_DEEP,
    describe_value,
    js_number,
    json_kind,
    number_text,
    utf16_order,
    whole_number,
)

if TYPE_CHECKING:
    from trialkit.core._definitions import EvalCase

__all__ = [
    "MAX_CASE_FILE_DEPTH",
    "call_in_thread",
    "canonical_json",
    "case_row",
    "case_row_too_deep",
    "check_paths",
    "describe_value",
    "error_message",
    "is_plain_object",
    "js_number",
    "json_levels",
    "retrieve_exception",
    "sha256_hex",
    "to_fixed",
    "trim_text",
    "utf16_order",
    "whole_number",
]

MAX_CASE_FILE_DEPTH = 64
# Cooperative cancellation may need several awaits to release transports and other resources.
_CANCELLATION_GRACE_SECONDS = 0.25
# A tuple keeps freezegun from replacing these saved function references.
_REAL_CLOCKS = (time.monotonic, time.perf_counter)

_P = ParamSpec("_P")
_R = TypeVar("_R")


def hint_keywords(function: Callable[_P, _R]) -> Callable[_P, _R]:
    """Keep a public signature while explaining unknown Python option names."""
    names = inspect.signature(function).parameters
    normalized = {name.replace("_", "").lower(): name for name in names}

    def check(keywords: Mapping[str, object]) -> None:
        __tracebackhide__ = True
        for name, value in keywords.items():
            if name in names:
                continue
            matches = get_close_matches(name.replace("_", "").lower(), normalized, n=1, cutoff=0.75)
            hint = f'; did you mean "{normalized[matches[0]]}"?' if matches else ""
            raise TypeError(
                f'{function.__qualname__}: "{name}" is not an option, '
                f"got {describe_value(value)}{hint}"
            )

    if inspect.iscoroutinefunction(function):
        async_function = function

        @functools.wraps(function)
        async def asynchronous(*args: _P.args, **kwargs: _P.kwargs) -> Any:
            __tracebackhide__ = True
            check(kwargs)
            return await async_function(*args, **kwargs)

        return cast(Callable[_P, _R], asynchronous)

    @functools.wraps(function)
    def synchronous(*args: _P.args, **kwargs: _P.kwargs) -> _R:
        __tracebackhide__ = True
        check(kwargs)
        return function(*args, **kwargs)

    return synchronous


_TEXT_WHITESPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
    "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def trim_text(value: str) -> str:
    """Remove ECMAScript whitespace, including U+FEFF but not U+0085 or U+001C-U+001F."""
    return value.strip(_TEXT_WHITESPACE)


def to_fixed(value: float, digits: int) -> str:
    """`value` with `digits` places after the decimal point, as ECMAScript `toFixed` writes it.

    It rounds the exact value of the double to the nearest decimal, and a tie goes to the larger
    magnitude: `to_fixed(2.5, 0)` is `"3"`, and `to_fixed(1.005, 2)` is `"1.00"`, because the double
    that `1.005` stands for is a little below it. `format` rounds a tie to even, and `Decimal`
    follows its context. A negative number that rounds to zero keeps its minus sign (`-0.0001` is
    `"-0.00"`), and `-0.0` has none. From `1e21` the text is the one that `js_number` gives.
    `digits` is an integer from 0 to 100, as in ECMAScript.
    """
    if isinstance(digits, bool) or not isinstance(digits, int) or not 0 <= digits <= 100:
        raise ValueError(
            f"to_fixed: digits must be an integer from 0 to 100, got {describe_value(digits)}"
        )
    number = float(value)
    if math.isnan(number):
        return "NaN"
    sign = "-" if number < 0 else ""
    magnitude = abs(number)
    if magnitude >= 1e21:
        return sign + js_number(magnitude)
    units = math.floor(Fraction(magnitude) * 10**digits + Fraction(1, 2))
    scaled = str(units).rjust(digits + 1, "0")
    return sign + (f"{scaled[:-digits]}.{scaled[-digits:]}" if digits else scaled)


def retrieve_exception(future: asyncio.Future[Any]) -> None:
    """Marks the error of a finished future as read, so that asyncio does not log it.

    Use it as the done callback of a future or task whose result nobody awaits: asyncio logs
    `Future exception was never retrieved` for a failed one otherwise.
    """
    if not future.cancelled():
        future.exception()


def _cancel_task(future: asyncio.Future[Any]) -> None:
    """Cancel work and force-close a task still pending after its cleanup grace.

    A caller that ends the trial or loop must await the cancelled future too: otherwise loop
    shutdown can cancel cooperative cleanup a second time before the grace expires.
    """
    if future.done():
        return
    future.cancel()

    def close_if_pending() -> None:
        if future.done() or not isinstance(future, asyncio.Task):
            return
        future.cancel()
        coroutine = future.get_coro()
        # A cleanup can raise or suspend during GeneratorExit. It must not end the run.
        # On Python 3.12+, use the task's context so ContextVar tokens can be reset.
        with contextlib.suppress(Exception):
            get_context = getattr(future, "get_context", None)
            if get_context is None:
                coroutine.close()
            else:
                get_context().run(coroutine.close)

    asyncio.get_running_loop().call_later(_CANCELLATION_GRACE_SECONDS, close_if_pending)


_T = TypeVar("_T")


def require_real_timers() -> None:
    """Refuse Python-level clock replacements before they can stop an asyncio deadline."""
    __tracebackhide__ = True
    clocks = (time.monotonic, time.perf_counter)
    for clock, initial, name in zip(
        clocks, _REAL_CLOCKS, ("monotonic", "perf_counter"), strict=True
    ):
        if (
            clock is not initial
            or not inspect.isbuiltin(clock)
            or getattr(clock, "__module__", None) != "time"
            or getattr(clock, "__name__", None) != name
        ):
            raise misuse(
                TypeError("trialkit requires real monotonic clocks; disable frozen timers")
            )


def require_plain_function(path: str, value: object) -> None:
    """Require a synchronous callback and name its option in a misuse error."""
    __tracebackhide__ = True
    if not callable(value):
        raise misuse(TypeError(f"{path} must be a function, got {describe_value(value)}"))
    if inspect.iscoroutinefunction(value) or inspect.iscoroutinefunction(type(value).__call__):
        raise misuse(TypeError(f"{path} must be a plain function, not an async function"))


def plain_result(path: str, result: _T) -> _T:
    """Refuse and dispose of an awaitable from a synchronous callback."""
    __tracebackhide__ = True
    if inspect.isawaitable(result):
        _discard_awaitable(result)
        raise misuse(TypeError(f"{path} must return a plain value, not an awaitable"))
    return result


def _discard_awaitable(value: object) -> None:
    """Dispose of work whose result will never be awaited."""
    with contextlib.suppress(Exception):
        if inspect.iscoroutine(value):
            if inspect.getcoroutinestate(value) == inspect.CORO_CREATED:
                value.close()
        elif isinstance(value, asyncio.Future):
            owner = value.get_loop()
            try:
                here = asyncio.get_running_loop()
            except RuntimeError:
                here = None
            if here is owner or not owner.is_running():
                # Cancel before a paused loop can run an already queued task step.
                _cancel_abandoned(value)
            elif not _post(owner, _cancel_abandoned, value) and value.done():
                retrieve_exception(value)


def _cancel_abandoned(future: asyncio.Future[Any]) -> None:
    with contextlib.suppress(Exception):
        if future.done():
            retrieve_exception(future)
        else:
            future.add_done_callback(retrieve_exception)
            future.cancel()


class _Text(str):
    """Text that `canonical_json` writes as it is. A `str` of the caller is a value, not a text."""

    __slots__ = ()


class _Close(_Text):
    """The end of an array or an object. It also leaves one level of the depth."""

    __slots__ = ()


class _Member:
    """A member of an object that `canonical_json` has still to write. The loop writes the key
    when it reaches it and reads the value after that, so that a key with a lone surrogate is
    refused at its place in the text, before its value is read."""

    __slots__ = ("key", "mapping")
    key: str
    mapping: Mapping[Any, Any]

    def __init__(self, mapping: Mapping[Any, Any], key: str) -> None:
        self.mapping = mapping
        self.key = key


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
    that no double holds too), `a string has a lone surrogate`, `a value contains a cycle` and
    `nested deeper than 500 levels`. A repeated reference without a cycle is valid. The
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
    path: list[int] = []
    active: set[int] = set()
    while todo:
        item = todo.pop()
        if isinstance(item, _Text):
            out.append(item)
            if isinstance(item, _Close):
                depth -= 1
                active.remove(path.pop())
        elif isinstance(item, _Member):
            out.append(_string(item.key) + ":")
            todo.append(item.mapping[item.key])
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
            _enter_container(item, active, path)
            depth = _open_object(item, depth, out, todo)
        elif isinstance(item, list | tuple):
            _enter_container(item, active, path)
            depth = _open_array(item, depth, out, todo)
        else:
            raise TypeError(f"canonical_json: {json_kind(item)} is not a JSON value")
    return "".join(out)


def _enter_container(value: object, active: set[int], path: list[int]) -> None:
    """Enter one container on the active path, refusing cycles but not shared aliases."""
    identity = id(value)
    if identity in active:
        raise TypeError("canonical_json: a value contains a cycle")
    path.append(identity)
    active.add(identity)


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
        todo.append(_Member(item, keys[index]))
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


def case_row_too_deep(row: Any) -> bool:
    """True past the case-file limit, including the file's `cases` key and its array."""
    return 2 + json_levels(row) > MAX_CASE_FILE_DEPTH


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
    __tracebackhide__ = True
    return await _call_in_worker(function, _start_thread)


def _start_thread(work: Callable[[], None]) -> None:
    threading.Thread(target=work, name="trialkit-worker", daemon=True).start()


class _DaemonWorker:
    """A run-local serial worker for synchronous callbacks, never joined at process exit."""

    def __init__(self) -> None:
        self._queue: SimpleQueue[Callable[[], None] | None] = SimpleQueue()
        _start_thread(self._run)

    async def call(self, function: Callable[[], _T]) -> _T:
        __tracebackhide__ = True
        return await _call_in_worker(function, self._queue.put)

    def enqueue_cleanup(self, function: Callable[[], None]) -> None:
        """Queue cleanup after issued work, without a waiter that can abandon it."""
        self._queue.put(function)

    def close(self) -> None:
        self._queue.put(None)

    def _run(self) -> None:
        while (work := self._queue.get()) is not None:
            work()


async def _call_in_worker(
    function: Callable[[], _T], submit: Callable[[Callable[[], None]], None]
) -> _T:
    """Share completion and cancellation handling between one-shot and reporter workers."""
    __tracebackhide__ = True
    loop = asyncio.get_running_loop()
    future: asyncio.Future[None] = loop.create_future()
    context = contextvars.copy_context()

    # The handoff retains ownership even if the loop drops a posted callback or a waiter
    # cancels after the ready signal. Only the worker or waiter that takes the reply disposes it.
    lock = threading.Lock()
    reply: tuple[_T] | None = None
    abandoned = False

    def abandon() -> None:
        nonlocal abandoned, reply
        with lock:
            abandoned = True
            pending, reply = reply, None
        if pending is not None:
            _discard_awaitable(pending[0])

    def ready() -> None:
        if not future.done():
            future.set_result(None)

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
        nonlocal reply
        __tracebackhide__ = True
        # A shared reporter worker can still hold a job after that reporter's deadline.
        if future.cancelled():
            return
        try:
            result = context.run(function)
        except BaseException as error:
            _post(loop, set_error, error)
        else:
            with lock:
                live = not abandoned
                if live:
                    reply = (result,)
            if not live:
                _discard_awaitable(result)
            elif not _post(loop, ready):
                abandon()

    submit(work)
    try:
        await future
    except BaseException:
        abandon()
        if future.done():
            retrieve_exception(future)
        raise
    # Only the waiter owns the result after it receives the ready signal.
    assert reply is not None
    result, reply = reply[0], None
    return result


async def call_function(
    function: Callable[..., Any],
    *arguments: Any,
    _worker: _DaemonWorker | None = None,
    _before: Callable[[], None] | None = None,
) -> Any:
    """Run async functions on the loop and plain functions in a daemon worker; await results."""
    __tracebackhide__ = True
    if inspect.iscoroutinefunction(function):
        if _before is not None:
            _before()
        result = function(*arguments)
    else:

        def call() -> Any:
            __tracebackhide__ = True
            if _before is not None:
                _before()
            return function(*arguments)

        result = await call_in_thread(call) if _worker is None else await _worker.call(call)
    # A coroutine body starts when the loop awaits it, after its producing callable returned.
    if not inspect.isawaitable(result):
        return result
    try:
        if _before is not None:
            _before()
    except BaseException:
        _discard_awaitable(result)
        raise
    return await result


def _post(
    loop: asyncio.AbstractEventLoop, callback: Callable[..., None], *arguments: object
) -> bool:
    try:
        loop.call_soon_threadsafe(callback, *arguments)
    except RuntimeError:
        return False  # The loop closed before the worker finished.
    return True


def _is_path(value: object) -> bool:
    text = os.fspath(value) if isinstance(value, os.PathLike) else value
    return isinstance(text, str) and text != ""


def _string(text: str) -> str:
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        raise TypeError("canonical_json: a string has a lone surrogate") from None
    return json.dumps(text, ensure_ascii=False)
