"""The context of one trial: what a subject and a scorer can record."""

from __future__ import annotations

import math
import threading
from collections.abc import Callable
from typing import Any, NoReturn

from trialkit.core.errors import SkipSignal
from trialkit.core.jsontext import ATTACHMENT_LEVELS, json_problem
from trialkit.core.results import Attachment
from trialkit.core.util import describe_value


class TrialContext:
    """What the subject and the scorers get for one trial. The runner makes it.

    Every method and every property is safe to use from any thread. A plain (not `async`) subject or
    scorer runs in a worker thread, and it may start threads of its own: a thread that calls
    `attach`, `add_usage` or `metric` needs no lock of yours.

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
        "_lock",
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
        # One lock for the state above. `_end` takes it too, so a call that is half done when the
        # trial ends is whole, and the runner reads the state after that without a race.
        self._lock = threading.Lock()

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
        with self._lock:
            if not self._ended:
                self._trace_id = value

    def attach(self, name: str, value: Any) -> None:
        """Records a named value on the trial, for example the raw response.

        The value must be JSON: a `dict` with string keys, a list, a tuple, a string, a finite
        number, a `bool` or `None`, with at most 500 levels of lists and dicts. Any other value (a
        dataclass, a `datetime`, a `Path`, a `set`, `bytes`, a `NaN`, a value that holds itself)
        raises a `TypeError` where you call `attach`, so that the line of your code is in the
        traceback. Convert the value first, for example with `dataclasses.asdict` or
        `model_dump()`. Core does not convert it for you: a value that changes without a word would
        hide a bug. Do not change the value after the call.
        """
        if self._ended:
            return
        if not isinstance(name, str):
            raise TypeError(f"ctx.attach: name must be a string, got {describe_value(name)}")
        # The event holds the value, so the check counts its level: `read_runs` reads every line.
        problem = json_problem(value, ATTACHMENT_LEVELS)
        if problem is not None:
            raise TypeError(
                f"ctx.attach: the value of {describe_value(name)} must be JSON: {problem}"
            )
        with self._lock:
            if self._ended:
                return
            self._attachments.append(Attachment(name, value))
            # The event goes out while the lock is held: the lock of `_end` then keeps the order of
            # the events. An attachment is never after the `TrialCompleted` event of its trial.
            self._attach(name, value)

    def add_usage(
        self, input_tokens: int | float | None = 0, output_tokens: int | float | None = 0
    ) -> None:
        """Adds token usage to the trial. Counts must be finite and >= 0; they are rounded.

        `None` counts as 0, as `undefined` does in TypeScript.
        """
        if self._ended:
            return
        input_count = 0 if input_tokens is None else input_tokens
        output_count = 0 if output_tokens is None else output_tokens
        if not (_is_count(input_count) and _is_count(output_count)):
            raise ValueError(
                "add_usage: token counts must be finite and >= 0, "
                f"got {describe_value(input_count)}, {describe_value(output_count)}"
            )
        with self._lock:
            if not self._ended:
                self._input_tokens += _round_half_up(input_count)
                self._output_tokens += _round_half_up(output_count)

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
        with self._lock:
            if not self._ended:
                self._metrics[name] = value

    def skip(self, reason: str) -> NoReturn:
        """Ends the case with the outcome `skip`, for example when its setup failed."""
        raise SkipSignal(reason)

    def _end(self) -> None:
        """Called by the runner when the trial ends: later calls of the subject do nothing."""
        with self._lock:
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
