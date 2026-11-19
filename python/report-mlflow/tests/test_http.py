"""Tests of the worker thread that runs a blocking function without blocking the event loop."""

from __future__ import annotations

import asyncio
import contextvars
import inspect
import threading
from typing import Any

import pytest
from mlflow_support import asynctest

from trialkit.core.internal import call_in_thread


def workers() -> list[threading.Thread]:
    return [thread for thread in threading.enumerate() if thread.name == "trialkit-worker"]


class TestCallInThread:
    @asynctest
    async def test_returns_what_the_function_returns(self) -> None:
        assert await call_in_thread(lambda: 40 + 2) == 42

    @asynctest
    async def test_raises_what_the_function_raises(self) -> None:
        def fail() -> None:
            raise ValueError("no")

        with pytest.raises(ValueError, match="no"):
            await call_in_thread(fail)

    @asynctest
    async def test_runs_the_function_in_a_daemon_thread_that_is_not_the_loop_thread(self) -> None:
        def where() -> tuple[bool, bool]:
            thread = threading.current_thread()
            return thread is threading.main_thread(), thread.daemon

        assert await call_in_thread(where) == (False, True)

    @asynctest
    async def test_gives_the_function_the_context_variables_of_the_caller(self) -> None:
        variable: contextvars.ContextVar[str] = contextvars.ContextVar("variable", default="none")
        variable.set("caller")

        assert await call_in_thread(variable.get) == "caller"

    @asynctest
    async def test_does_not_block_the_loop_while_the_function_waits(self) -> None:
        released = threading.Event()
        loop = asyncio.get_running_loop()
        loop.call_later(0, released.set)

        def wait() -> bool:
            # The loop must run the callback above, so that it sets the event. A loop that the
            # function blocks never does, and the wait ends by its time out.
            return released.wait(30)

        assert await call_in_thread(wait) is True

    @pytest.mark.parametrize("fails", [False, True], ids=["a result", "an error"])
    @asynctest
    async def test_drops_the_answer_of_a_waiter_that_was_cancelled(self, *, fails: bool) -> None:
        loop = asyncio.get_running_loop()
        problems: list[dict[str, Any]] = []
        loop.set_exception_handler(lambda _loop, context: problems.append(context))
        gate = threading.Event()

        def late() -> str:
            gate.wait(30)
            if fails:
                raise ValueError("late")
            return "late"

        before = set(workers())
        task = asyncio.ensure_future(call_in_thread(late))
        await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        (worker,) = set(workers()) - before
        gate.set()
        worker.join(30)
        # Let the loop run the callback that the worker posted. The answer of a future that is done
        # would raise InvalidStateError there, and the loop would hand it to its exception handler.
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert problems == []

    @asynctest
    async def test_closes_a_coroutine_that_nobody_awaits_any_more(self) -> None:
        gate = threading.Event()
        made: list[Any] = []

        async def reply() -> str:
            return "never run"

        def make() -> Any:
            gate.wait(30)
            made.append(reply())
            return made[0]

        before = set(workers())
        task = asyncio.ensure_future(call_in_thread(make))
        await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        (worker,) = set(workers()) - before
        gate.set()
        worker.join(30)
        await asyncio.sleep(0)
        await asyncio.sleep(0)

        assert inspect.getcoroutinestate(made[0]) == inspect.CORO_CLOSED

    @asynctest
    async def test_gives_a_coroutine_that_is_awaited_to_the_caller_unchanged(self) -> None:
        async def reply() -> str:
            return "run"

        coroutine = await call_in_thread(reply)

        assert inspect.getcoroutinestate(coroutine) == inspect.CORO_CREATED
        assert await coroutine == "run"
