"""The context of one trial: what a subject and a scorer can record."""

from __future__ import annotations

import math
from collections.abc import Callable
from typing import Any, NoReturn

from trialkit.core.errors import SkipSignal
from trialkit.core.results import Attachment
from trialkit.core.util import describe_value


class TrialContext:
    """What the subject and the scorers get for one trial. The runner makes it.

    Cancellation does not go through the context: a trial that times out, and a run that stops,
    cancel the task of the subject (`asyncio.CancelledError`). After the trial ended (for example,
    it timed out), later calls to `attach`, `add_usage` and `metric`, and later assignments to
    `trace_id`, do nothing.
    """

    __slots__ = (
        "_attach",
        "_attachments",
        "_attempt",
        "_case_id",
        "_ended",
        "_input_tokens",
        "_metrics",
        "_output_tokens",
        "_trace_id",
    )

    def __init__(self, case_id: str, attempt: int, attach: Callable[[str, Any], None]) -> None:
        self._case_id = case_id
        self._attempt = attempt
        self._attach = attach
        self._attachments: list[Attachment] = []
        self._input_tokens = 0
        self._output_tokens = 0
        self._metrics: dict[str, float] = {}
        self._ended = False
        self._trace_id: str | None = None

    @property
    def case_id(self) -> str:
        return self._case_id

    @property
    def attempt(self) -> int:
        """The number of the trial, from 1. A trial that ends in `error` also gets a number."""
        return self._attempt

    @property
    def trace_id(self) -> str | None:
        """Set it to a string to link the trial to a trace in your tracing backend.

        Any other value than a `str` or `None` raises a `TypeError` where you assign it: an event
        with it would not match the schema. `None` clears it.
        """
        return self._trace_id

    @trace_id.setter
    def trace_id(self, value: str | None) -> None:
        if self._ended:
            return
        if value is not None and not isinstance(value, str):
            raise TypeError(f"ctx.trace_id must be a string, got {describe_value(value)}")
        self._trace_id = value

    def attach(self, name: str, value: Any) -> None:
        """Records a named value on the trial, for example the raw response. Use JSON values."""
        if self._ended:
            return
        self._attachments.append(Attachment(name, value))
        self._attach(name, value)

    def add_usage(self, input_tokens: int | float = 0, output_tokens: int | float = 0) -> None:
        """Adds token usage to the trial. Counts must be finite and >= 0; they are rounded."""
        if self._ended:
            return
        if not (_is_count(input_tokens) and _is_count(output_tokens)):
            raise ValueError(
                "add_usage: token counts must be finite and >= 0, "
                f"got {describe_value(input_tokens)}, {describe_value(output_tokens)}"
            )
        self._input_tokens += _round_half_up(input_tokens)
        self._output_tokens += _round_half_up(output_tokens)

    def metric(self, name: str, value: int | float) -> None:
        """Records a number on the trial, for example a latency. The last value of a name wins."""
        if self._ended:
            return
        if (
            isinstance(value, bool)
            or not isinstance(value, int | float)
            or not math.isfinite(value)
        ):
            raise ValueError(f'metric "{name}": {describe_value(value)} is not a finite number')
        self._metrics[name] = value

    def skip(self, reason: str) -> NoReturn:
        """Ends the case with the outcome `skip`, for example when its setup failed."""
        raise SkipSignal(reason)

    def _end(self) -> None:
        """Called by the runner when the trial ends: later calls of the subject do nothing."""
        self._ended = True


def _is_count(value: object) -> bool:
    return (
        isinstance(value, int | float)
        and not isinstance(value, bool)
        and math.isfinite(value)
        and value >= 0
    )


def _round_half_up(value: int | float) -> int:
    """`Math.round` of ECMAScript for a count that is not negative: 2.5 gives 3, not 2."""
    floor = math.floor(value)
    return floor + (1 if value - floor >= 0.5 else 0)
