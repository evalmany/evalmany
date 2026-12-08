"""Tasks that read a stream: `from_async_stream` and `from_stream`. `spec/streams.md` is the
contract, and `fromStream` in `@trialkit/core` is the TypeScript twin of both."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import time
from collections.abc import AsyncIterable, Awaitable, Callable, Iterable
from typing import Any, TypeVar

from trialkit.core._context import TrialContext
from trialkit.core._definitions import InputT, OutputT
from trialkit.core._errors import misuse
from trialkit.core._util import describe_value, plain_result, require_plain_function
from trialkit.core._validate import takes_context

ChunkT = TypeVar("ChunkT")


def from_async_stream(
    stream: Callable[[InputT], AsyncIterable[ChunkT]]
    | Callable[[InputT, TrialContext], AsyncIterable[ChunkT]],
    collect: Callable[[list[ChunkT]], OutputT],
) -> Callable[[InputT, TrialContext], Awaitable[OutputT]]:
    """Makes a task from a function that returns an async iterable of chunks.

    `stream(input)` or `stream(input, ctx)` returns the chunks, for example an SDK stream or an
    async generator. The task reads them all, records the trial metric `firstChunkMs`, and returns
    `collect(chunks)`. It closes the source (`aclose()`) when it stops. It checks for the end of the
    trial after each read, after the close and before `collect`. A trial that ends cancels the
    task, and that cancellation ends a read in progress.
    """
    with_context = _check_arguments("from_async_stream", stream, collect)

    async def task(input: InputT, ctx: TrialContext) -> OutputT:
        __tracebackhide__ = True
        started = time.perf_counter()
        source = _iterator(aiter, stream(*((input, ctx) if with_context else (input,))))
        chunks: list[ChunkT] = []
        try:
            while True:
                ctx._check_dispatch()
                try:
                    # Not `anext(source, default)`: it crashes CPython 3.11 to 3.13 when
                    # `__anext__` raises the end before it returns an awaitable.
                    chunk = await anext(source)
                except StopAsyncIteration:
                    break
                ctx._check_dispatch()
                _record_first_chunk(ctx, started, chunks)
                chunks.append(chunk)
        except BaseException:
            # A close never replaces the error that is already on its way, cancellation included.
            with contextlib.suppress(Exception, asyncio.CancelledError):
                await _aclose(source)
            raise
        await _aclose(source)
        ctx._check_dispatch()
        return plain_result("from_async_stream: collect", collect(chunks))

    return task


def from_stream(
    stream: Callable[[InputT], Iterable[ChunkT]]
    | Callable[[InputT, TrialContext], Iterable[ChunkT]],
    collect: Callable[[list[ChunkT]], OutputT],
) -> Callable[[InputT, TrialContext], OutputT]:
    """Makes a task from a function that returns an iterable of chunks, for a blocking source.

    It works as `from_async_stream` does, and core runs the task in a worker thread. A source
    that blocks in `next()` cannot be interrupted. Use `from_async_stream` for a source with an
    async API.
    """
    with_context = _check_arguments("from_stream", stream, collect)

    def task(input: InputT, ctx: TrialContext) -> OutputT:
        __tracebackhide__ = True
        started = time.perf_counter()
        source = _iterator(iter, stream(*((input, ctx) if with_context else (input,))))
        chunks: list[ChunkT] = []
        try:
            while True:
                ctx._check_dispatch()
                try:
                    chunk = next(source)
                except StopIteration:
                    break
                ctx._check_dispatch()
                _record_first_chunk(ctx, started, chunks)
                chunks.append(chunk)
        except BaseException:
            with contextlib.suppress(Exception, asyncio.CancelledError):
                _close(source)
            raise
        _close(source)
        ctx._check_dispatch()
        return plain_result("from_stream: collect", collect(chunks))

    return task


def _check_arguments(name: str, stream: object, collect: object) -> bool:
    """Refuses a bad argument when the task is made. Returns whether `stream` takes `ctx`."""
    __tracebackhide__ = True
    require_plain_function(f"{name}: stream", stream)
    require_plain_function(f"{name}: collect", collect)
    try:
        return takes_context(stream)
    except TypeError as error:
        raise TypeError(f"{name}: {str(error).replace('task', 'stream', 1)}") from error


def _record_first_chunk(ctx: TrialContext, started: float, chunks: list[ChunkT]) -> None:
    if not chunks:
        ctx.metric("firstChunkMs", (time.perf_counter() - started) * 1000)


def _iterator(make: Callable[[Any], Any], result: Any) -> Any:
    """`iter(result)` or `aiter(result)`. Its `TypeError` means that `result` is no source."""
    try:
        return make(result)
    except TypeError as error:
        name = "from_async_stream" if make is aiter else "from_stream"
        kind = "an async iterable" if make is aiter else "an iterable"
        if inspect.iscoroutine(result):
            result.close()
            hint = "; make `stream` an async generator (`async def` with `yield`)"
        elif make is aiter and isinstance(result, Iterable):
            hint = "; use `from_stream` for a synchronous iterable"
        elif make is iter and isinstance(result, AsyncIterable):
            hint = "; use `from_async_stream` for an async iterable"
        else:
            hint = ""
        message = f"{name}: stream must return {kind}, got {describe_value(result)}{hint}"
        raise misuse(TypeError(message)) from error


async def _aclose(source: Any) -> None:
    close = getattr(source, "aclose", None)
    if close is not None:
        await close()


def _close(source: Any) -> None:
    close = getattr(source, "close", None)
    if close is not None:
        close()
