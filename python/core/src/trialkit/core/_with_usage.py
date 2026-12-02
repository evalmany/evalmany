"""Adds selected usage from a plain task's output."""

from collections.abc import Awaitable, Callable

from trialkit.core._context import TrialContext
from trialkit.core._definitions import InputT, OutputT, Task
from trialkit.core._errors import misuse
from trialkit.core._results import TokenUsage
from trialkit.core._util import call_function, describe_value, plain_result, require_plain_function
from trialkit.core._validate import takes_context


def with_usage(
    task: Task[InputT, OutputT], usage: Callable[[OutputT], TokenUsage]
) -> Callable[[InputT, TrialContext], Awaitable[OutputT]]:
    """Return a task that adds the selected usage after the wrapped task returns."""
    task_takes_context = takes_context(task)
    require_plain_function("with_usage: usage", usage)

    async def wrapped(input: InputT, ctx: TrialContext) -> OutputT:
        args = (input, ctx) if task_takes_context else (input,)
        output: OutputT = await call_function(task, *args, _before=ctx._check_dispatch)
        ctx._check_dispatch()
        selected = plain_result("with_usage: usage", usage(output))
        if not isinstance(selected, TokenUsage):
            raise misuse(
                TypeError(
                    "with_usage: usage(output) must return TokenUsage, "
                    f"got {type(selected).__name__} {describe_value(selected)}; "
                    "return TokenUsage(input_tokens=5), not a mapping or None"
                )
            )
        ctx.add_usage(
            selected.input_tokens,
            selected.output_tokens,
            cached_input_tokens=selected.cached_input_tokens,
            reasoning_tokens=selected.reasoning_tokens,
            cost=selected.cost,
        )
        return output

    return wrapped
