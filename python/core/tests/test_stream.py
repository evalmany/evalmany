"""`from_async_stream` and `from_stream`, as `spec/streams.md` fixes them."""

from __future__ import annotations

import asyncio
import subprocess
import sys
import threading
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from typing import TYPE_CHECKING, Any, assert_type, cast

import pytest

from python.core.tests.support import asynctest, equals, read_spec
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    TrialContext,
    from_async_stream,
    from_stream,
    run_eval,
)
from trialkit.core._errors import is_misuse
from trialkit.core.testing import TestTrialContext, trial_context

CASES: list[dict[str, Any]] = read_spec("fixtures/streams.json")["cases"]
ASYNC_IDS = [case["name"] for case in CASES]
SYNC_CASES = [case for case in CASES if not any("hang" in step for step in case["steps"])]


class Clock:
    """A `time.perf_counter` that only the source moves, in milliseconds."""

    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now / 1000


class Script:
    """The steps of a case, the calls that the source got, and what ends the trial."""

    def __init__(self, case: dict[str, Any], clock: Clock, ctx: TrialContext) -> None:
        self.case = case
        self.next_calls = 0
        self.closes = 0
        self._steps = iter(case["steps"])
        self._clock = clock
        self._ctx = ctx

    def next_step(self) -> dict[str, Any] | None:
        """The next step, or `None` at the end of the stream. A step may end the trial first."""
        self.next_calls += 1
        item = next(self._steps, None)
        if item is not None and "advanceMs" in item:
            self._clock.now += item["advanceMs"]
        if item is not None and ("abortThenChunk" in item or "abortThenEnd" in item):
            self._ctx._end()
        if item is not None and "abortThenEnd" in item:
            return None
        return item

    def close(self) -> None:
        self.closes += 1
        if self.case.get("closeThrows"):
            raise RuntimeError("close failed")

    def check_factory(self) -> None:
        if "iteratorThrows" in self.case:
            raise RuntimeError(self.case["iteratorThrows"])


def chunk_of(item: dict[str, Any]) -> str:
    text: str = item["chunk"] if "chunk" in item else item["abortThenChunk"]
    return text


class AsyncSource:
    def __init__(self, script: Script, hanging: asyncio.Event) -> None:
        self._script = script
        self._hanging = hanging

    def __aiter__(self) -> AsyncSource:
        self._script.check_factory()
        return self

    async def __anext__(self) -> str:
        item = self._script.next_step()
        if item is None:
            raise StopAsyncIteration
        if "throw" in item:
            raise RuntimeError(item["throw"])
        if "hang" in item:
            self._hanging.set()
            await asyncio.Event().wait()  # the trial cancels the task: that ends the read
        return chunk_of(item)

    async def aclose(self) -> None:
        self._script.close()


class SyncSource:
    def __init__(self, script: Script) -> None:
        self._script = script

    def __iter__(self) -> SyncSource:
        self._script.check_factory()
        return self

    def __next__(self) -> str:
        item = self._script.next_step()
        if item is None:
            raise StopIteration
        if "throw" in item:
            raise RuntimeError(item["throw"])
        return chunk_of(item)

    def close(self) -> None:
        self._script.close()


def collector(case: dict[str, Any], collected: list[list[str]]) -> Callable[[list[str]], str]:
    def collect(chunks: list[str]) -> str:
        collected.append(list(chunks))
        if isinstance(case["collect"], dict):
            raise RuntimeError(case["collect"]["throw"])
        return "".join(chunks)

    return collect


def check(
    script: Script,
    outcome: BaseException | str,
    ctx: TestTrialContext,
    collected: list[list[str]],
) -> None:
    expected = script.case["expected"]
    assert ctx.metrics == expected["metrics"]
    assert (script.next_calls, script.closes, collected) == (
        expected["nextCalls"],
        expected["closes"],
        expected["collected"],
    )
    error = expected["error"]
    if error is None:
        assert outcome == expected["output"]
    elif "message" in error:
        assert isinstance(outcome, Exception)
        assert str(outcome) == error["message"]
        assert not is_misuse(outcome)
    elif "abort" in error:
        assert isinstance(outcome, asyncio.CancelledError)
    else:
        assert isinstance(outcome, BaseException)
        assert is_misuse(outcome)


def stream_of(script: Script, source: Callable[[], Any]) -> Callable[[str], Any]:
    case = script.case

    def stream(_input: str) -> Any:
        if "streamThrows" in case:
            raise RuntimeError(case["streamThrows"])
        return case["returns"] if "returns" in case else source()

    return stream


@pytest.mark.parametrize("case", CASES, ids=ASYNC_IDS)
@asynctest
async def test_from_async_stream_follows_the_fixture(
    case: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    clock, hanging = Clock(), asyncio.Event()
    monkeypatch.setattr(time, "perf_counter", clock)
    ctx = trial_context()
    script = Script(case, clock, ctx)
    collected: list[list[str]] = []
    if case.get("abort") == "before":
        ctx._end()
    task = from_async_stream(
        stream_of(script, lambda: AsyncSource(script, hanging)), collector(case, collected)
    )

    running = asyncio.ensure_future(task("in", ctx))
    if case.get("abort") == "while-hanging":
        await hanging.wait()
        running.cancel()
    outcome: BaseException | str
    try:
        outcome = await running
    except BaseException as error:
        outcome = error

    check(script, outcome, ctx, collected)


@pytest.mark.parametrize("case", SYNC_CASES, ids=[case["name"] for case in SYNC_CASES])
def test_from_stream_follows_the_fixture(
    case: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = Clock()
    monkeypatch.setattr(time, "perf_counter", clock)
    ctx = trial_context()
    script = Script(case, clock, ctx)
    collected: list[list[str]] = []
    if case.get("abort") == "before":
        ctx._end()
    task = from_stream(stream_of(script, lambda: SyncSource(script)), collector(case, collected))

    outcome: BaseException | str
    try:
        outcome = task("in", ctx)
    except BaseException as error:
        outcome = error

    check(script, outcome, ctx, collected)


def test_a_stream_that_takes_the_context_gets_it() -> None:
    seen: list[TrialContext] = []

    def stream(input: str, ctx: TrialContext) -> list[str]:
        seen.append(ctx)
        return [input]

    ctx = trial_context()

    assert from_stream(stream, "".join)("a", ctx) == "a"
    assert seen == [ctx]


def definition(task: Any) -> EvalDefinition[str, str, str]:
    return EvalDefinition(
        name="stream",
        dataset=Dataset(cases=[EvalCase("a", "ab", "ab")]),
        task=task,
        scorers=[equals],
    )


@asynctest
async def test_a_run_records_first_chunk_ms_and_scores_the_collected_output() -> None:
    async def letters(text: str) -> AsyncIterator[str]:
        for letter in text:
            yield letter

    result = await run_eval(definition(from_async_stream(letters, "".join)))

    trial = result.cases[0].trials[0]
    assert trial.outcome == "pass"  # the scorer compared the joined "ab" with the expected "ab"
    assert trial.metrics is not None
    assert list(trial.metrics) == ["firstChunkMs"]
    assert trial.metrics["firstChunkMs"] >= 0


@asynctest
async def test_a_timeout_stops_the_reading_of_a_blocking_stream_and_closes_it() -> None:
    closed = threading.Event()

    def endless(_: str) -> Iterator[str]:
        try:
            while True:
                # A real timer: the trial deadline is what ends this stream.
                time.sleep(0.01)
                yield "x"
        finally:
            closed.set()

    result = await run_eval(definition(from_stream(endless, "".join)), trial_timeout_ms=100)

    assert result.cases[0].outcome == "error"
    assert closed.wait(timeout=5)


@asynctest
async def test_an_async_collect_is_refused_when_the_task_is_made() -> None:
    async def collect(chunks: list[str]) -> str:
        return "".join(chunks)

    with pytest.raises(TypeError, match=r"from_async_stream: collect must be a plain function"):
        from_async_stream(lambda _: _async_letters(), collect)


async def _async_letters() -> AsyncIterator[str]:
    yield "a"


def nothing() -> list[str]:
    return []


@pytest.mark.parametrize(
    ("make", "name"), [(from_stream, "from_stream"), (from_async_stream, "from_async_stream")]
)
def test_an_argument_that_is_no_function_is_refused_with_its_name(make: Any, name: str) -> None:
    with pytest.raises(TypeError, match=rf"{name}: stream must be a function, got 42"):
        make(42, "".join)
    with pytest.raises(TypeError, match=rf"{name}: collect must be a function, got \"x\""):
        make(lambda _: [], "x")
    with pytest.raises(TypeError, match=rf"{name}: stream must take \(input\) or \(input, ctx\)"):
        make(nothing, "".join)


async def _coroutine(_: str) -> AsyncIterator[str]:
    return _async_letters()


@pytest.mark.parametrize(
    ("stream", "hint"),
    [
        (lambda _: ["a"], "use `from_stream` for a synchronous iterable"),
        (lambda _: _coroutine("in"), r"make `stream` an async generator"),
    ],
)
@asynctest
async def test_from_async_stream_names_the_fix_for_a_source_of_the_wrong_kind(
    stream: Any, hint: str
) -> None:
    task = from_async_stream(stream, "".join)

    with pytest.raises(TypeError, match=hint) as refused:
        await task("in", trial_context())

    assert is_misuse(refused.value)


def test_from_stream_names_the_fix_for_an_async_source() -> None:
    task = from_stream(cast(Any, lambda _: _async_letters()), "".join)

    with pytest.raises(TypeError, match="use `from_async_stream` for an async iterable") as refused:
        task("in", trial_context())

    assert is_misuse(refused.value)


def total(chunks: list[int]) -> int:
    return sum(chunks)


def test_the_types_of_a_stream_task_come_from_its_two_functions() -> None:
    async def tokens(text: str, ctx: TrialContext) -> AsyncIterator[int]:
        yield len(text)

    def words(text: str) -> list[str]:
        return text.split()

    asynchronous = from_async_stream(tokens, total)
    blocking = from_stream(words, " ".join)

    assert_type(asynchronous, Callable[[str, TrialContext], Awaitable[int]])
    assert_type(blocking, Callable[[str, TrialContext], str])
    assert blocking("a b", trial_context()) == "a b"


def join(chunks: list[str]) -> str:
    return "".join(chunks)


if TYPE_CHECKING:
    # Only the type checker reads this function. Each `type: ignore` line must be a real error.
    async def _wrong_collect(stream: Callable[[str], AsyncIterator[int]]) -> None:
        from_async_stream(stream, join)  # type: ignore[misc]  # `join` needs text chunks
        from_stream(["a"], join)  # type: ignore[arg-type]  # a list is no function


@asynctest
async def test_the_source_is_read_in_the_task_itself() -> None:
    readers: list[asyncio.Task[Any] | None] = []

    async def letters(_: str) -> AsyncIterator[str]:
        readers.append(asyncio.current_task())
        yield "a"

    running = asyncio.ensure_future(from_async_stream(letters, "".join)("in", trial_context()))
    await running

    assert readers == [running]


def test_from_stream_starts_no_thread() -> None:
    before = threading.active_count()

    from_stream(lambda _: iter("ab"), "".join)("in", trial_context())

    assert threading.active_count() == before


@asynctest
async def test_a_close_error_after_a_clean_end_is_the_error_of_the_task() -> None:
    class Source:
        def __aiter__(self) -> Source:
            return self

        async def __anext__(self) -> str:
            raise StopAsyncIteration

        async def aclose(self) -> None:
            raise RuntimeError("close failed")

    with pytest.raises(RuntimeError, match="close failed"):
        await from_async_stream(lambda _: Source(), "".join)("in", trial_context())


def test_a_sync_close_error_after_a_clean_end_is_the_error_of_the_task() -> None:
    class Source:
        def __iter__(self) -> Source:
            return self

        def __next__(self) -> str:
            raise StopIteration

        def close(self) -> None:
            raise RuntimeError("close failed")

    with pytest.raises(RuntimeError, match="close failed"):
        from_stream(lambda _: Source(), "".join)("in", trial_context())


class _NoIterator:
    def __aiter__(self) -> Any:
        return 42

    def __iter__(self) -> Any:
        return 42


@asynctest
async def test_an_async_iterator_factory_that_returns_no_iterator_is_misuse() -> None:
    task = from_async_stream(cast(Any, lambda _: _NoIterator()), "".join)

    with pytest.raises(TypeError) as refused:
        await task("in", trial_context())

    assert is_misuse(refused.value)


def test_an_iterator_factory_that_returns_no_iterator_is_misuse() -> None:
    task = from_stream(cast(Any, lambda _: _NoIterator()), "".join)

    with pytest.raises(TypeError) as refused:
        task("in", trial_context())

    assert is_misuse(refused.value)


def test_an_async_source_that_raises_the_end_before_it_returns_an_awaitable_does_not_crash() -> (
    None
):
    # `anext(source, default)` crashes CPython 3.11 to 3.13 for this source, so the code runs in a
    # process of its own: a crash is then a failed assertion, not the end of the test run.
    code = """
import asyncio
from trialkit.core import from_async_stream
from trialkit.core.testing import trial_context

class Source:
    def __aiter__(self):
        return self
    def __anext__(self):
        raise StopAsyncIteration

print(repr(asyncio.run(from_async_stream(lambda _: Source(), "".join)("in", trial_context()))))
"""

    done = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=60)

    assert (done.returncode, done.stdout.strip()) == (0, "''")


class _EndsTheTrialInClose:
    def __init__(self, ctx: TrialContext) -> None:
        self._ctx = ctx

    def __aiter__(self) -> _EndsTheTrialInClose:
        return self

    def __iter__(self) -> _EndsTheTrialInClose:
        return self

    async def __anext__(self) -> str:
        raise StopAsyncIteration

    def __next__(self) -> str:
        raise StopIteration

    async def aclose(self) -> None:
        self._ctx._end()

    def close(self) -> None:
        self._ctx._end()


@asynctest
async def test_from_async_stream_does_not_collect_when_the_trial_ends_in_the_close() -> None:
    ctx = trial_context()
    collected: list[list[str]] = []

    with pytest.raises(asyncio.CancelledError):
        await from_async_stream(
            lambda _: _EndsTheTrialInClose(ctx), lambda chunks: collected.append(chunks)
        )("in", ctx)

    assert collected == []


def test_from_stream_does_not_collect_when_the_trial_ends_in_the_close() -> None:
    ctx = trial_context()
    collected: list[list[str]] = []

    with pytest.raises(asyncio.CancelledError):
        from_stream(lambda _: _EndsTheTrialInClose(ctx), lambda chunks: collected.append(chunks))(
            "in", ctx
        )

    assert collected == []


@asynctest
async def test_a_cancelled_close_does_not_replace_the_read_error() -> None:
    class Source:
        def __aiter__(self) -> Source:
            return self

        async def __anext__(self) -> str:
            raise ValueError("read failed")

        async def aclose(self) -> None:
            closing = asyncio.get_running_loop().create_future()
            closing.cancel()
            await closing

    with pytest.raises(ValueError, match="read failed"):
        await from_async_stream(lambda _: Source(), "".join)("in", trial_context())


@asynctest
async def test_an_outside_cancellation_during_the_close_of_a_clean_end_propagates() -> None:
    closing = asyncio.Event()

    class Source:
        def __aiter__(self) -> Source:
            return self

        async def __anext__(self) -> str:
            raise StopAsyncIteration

        async def aclose(self) -> None:
            closing.set()
            await asyncio.Event().wait()

    running = asyncio.ensure_future(
        from_async_stream(lambda _: Source(), "".join)("in", trial_context())
    )
    await closing.wait()
    running.cancel()

    with pytest.raises(asyncio.CancelledError):
        await running


class _NoCloseHooks:
    close = aclose = None

    def __iter__(self) -> _NoCloseHooks:
        return self

    def __aiter__(self) -> _NoCloseHooks:
        return self

    def __next__(self) -> str:
        raise StopIteration

    async def __anext__(self) -> str:
        raise StopAsyncIteration


@asynctest
async def test_a_close_hook_that_is_none_closes_as_a_no_op() -> None:
    assert await from_async_stream(lambda _: _NoCloseHooks(), "".join)("in", trial_context()) == ""
    assert from_stream(lambda _: _NoCloseHooks(), "".join)("in", trial_context()) == ""


class _LateChunk:
    """A source whose chunk arrives after the runner closed dispatch, but before the trial ended."""

    def __init__(self, ctx: TrialContext) -> None:
        self._ctx = ctx

    def __iter__(self) -> _LateChunk:
        return self

    def __aiter__(self) -> _LateChunk:
        return self

    def _read(self) -> str:
        self._ctx._dispatch_open = lambda: False
        return "late"

    def __next__(self) -> str:
        return self._read()

    async def __anext__(self) -> str:
        return self._read()


@asynctest
async def test_a_chunk_that_arrives_after_dispatch_closed_records_no_metric() -> None:
    ctx = trial_context()

    with pytest.raises(asyncio.CancelledError):
        await from_async_stream(lambda _: _LateChunk(ctx), "".join)("in", ctx)

    assert ctx.metrics == {}


def test_a_chunk_that_arrives_after_dispatch_closed_records_no_metric_in_from_stream() -> None:
    ctx = trial_context()

    with pytest.raises(asyncio.CancelledError):
        from_stream(lambda _: _LateChunk(ctx), "".join)("in", ctx)

    assert ctx.metrics == {}


def test_a_cancelled_close_does_not_replace_the_read_error_of_a_blocking_source() -> None:
    class Source:
        def __iter__(self) -> Source:
            return self

        def __next__(self) -> str:
            raise ValueError("read failed")

        def close(self) -> None:
            raise asyncio.CancelledError("close cancelled")

    with pytest.raises(ValueError, match="read failed"):
        from_stream(lambda _: Source(), "".join)("in", trial_context())
