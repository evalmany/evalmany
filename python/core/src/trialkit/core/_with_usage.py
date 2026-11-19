"""Adds selected usage from a plain task's output."""

from collections.abc import Awaitable, Callable

from trialkit.core._context import TrialContext
from trialkit.core._definitions import InputT, OutputT, Task
from trialkit.core._results import TokenUsage
from trialkit.core._trial import call_function
from trialkit.core._util import describe_value
from trialkit.core._validate import takes_context


def with_usage(
    task: Task[InputT, OutputT], usage: Callable[[OutputT], TokenUsage]
) -> Callable[[InputT, TrialContext], Awaitable[OutputT]]:
    """Return a task that adds the selected usage after the wrapped task returns."""
    task_takes_context = takes_context(task)
    if not callable(usage):
        raise TypeError(f"with_usage: usage must be a function, got {describe_value(usage)}")

    async def wrapped(input: InputT, ctx: TrialContext) -> OutputT:
        args = (input, ctx) if task_takes_context else (input,)
        output: OutputT = await call_function(task, *args)
        selected = usage(output)
        ctx.add_usage(
            selected.input_tokens,
            selected.output_tokens,
            cached_input_tokens=selected.cached_input_tokens,
            reasoning_tokens=selected.reasoning_tokens,
            cost=selected.cost,
        )
        return output

    return wrapped
