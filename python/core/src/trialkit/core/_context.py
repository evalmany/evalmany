"""The context of one trial: what a task and a scorer can record."""

from __future__ import annotations

import asyncio
import math
import threading
import time
from collections.abc import Callable
from typing import Any, NoReturn

from trialkit.core._errors import SkipSignal, misuse
from trialkit.core._jsontext import (
    ATTACHMENT_LEVELS,
    RUN_VALUE_LEVELS,
    InvalidJson,
    describe_value,
    exceeds_doubles,
    snapshot_json,
)
from trialkit.core._logs import LOG_ATTACHMENT, number_log, prepare_log
from trialkit.core._results import Attachment, TokenUsage, UsageBy, detach
from trialkit.core._spans import Span, validate_span
from trialkit.core._usage import UsageCounter
from trialkit.core._util import _cancel_task

# The name of the attachment that core records for each call of the task: its input and its output.
# `ctx.attach` refuses it, so the record of a run is the same in the definition form and in the
# test form.
RUN_ATTACHMENT = "run"

# The output of a task call that raised: the `run` attachment has no `output` then.
_NO_OUTPUT: Any = object()
# Why the input of a task call is not JSON when reading it raised an error of the user.
_UNREADABLE = "the value could not be read"


def _discard(name: str, value: Any) -> None:
    """The sink of a context that no runner made: an attachment stays in the context only."""


class TrialContext:
    """What the task and the scorers get for one trial. The runner makes it. To call a scorer in a
    test, make a context with `trial_context` in `trialkit.core.testing`.

    Every method and every property is safe to use from any thread. A plain (not `async`) task or
    scorer runs in a worker thread, and it may start threads of its own: a thread that calls
    `attach`, `add_usage`, `metric` or `span` needs no lock of yours.

    Cancellation does not go through the context: a trial that times out, and a run that stops,
    cancel the asyncio task of the trial (`asyncio.CancelledError`). Before returning, core waits
    up to 0.25 seconds for cleanup, then cancels again and closes a still-pending coroutine.
    Caller cancellation waits for this cleanup, then propagates. After the trial ended, later
    calls to `attach`, `add_usage`, `metric` and `span`, and later assignments to `trace_id`, do
    nothing.
    """

    __slots__ = (
        "_attach",
        "_attachments",
        "_case_id",
        "_cleanup",
        "_dispatch_open",
        "_end_callbacks",
        "_ended",
        "_lock",
        "_log_bytes",
        "_log_count",
        "_metrics",
        "_origin",
        "_scorer_usage",
        "_span_bytes",
        "_span_ids",
        "_spans",
        "_task_usage",
        "_trace_id",
        "_trial",
        "_usage",
    )

    def __init__(
        self,
        _case_id: str,
        _trial: int,
        _attach: Callable[[str, Any], None] | None = None,
        *,
        _origin: float | None = None,
    ) -> None:
        # The parameters are private: do not call the constructor. `trial_context` in
        # `trialkit.core.testing` makes a context for a test, and the runner makes the others.
        self._case_id = _case_id
        self._trial = _trial
        self._attach = _discard if _attach is None else _attach
        self._origin = time.perf_counter() if _origin is None else _origin
        self._dispatch_open: Callable[[], bool] | None = None
        self._log_count = 0
        self._log_bytes = 0
        self._attachments: list[Attachment] = []
        self._usage = UsageCounter()
        self._task_usage = UsageCounter()
        self._scorer_usage = UsageCounter()
        self._metrics: dict[str, float] = {}
        self._spans: list[Span] = []
        self._span_ids: set[str] = set()
        self._span_bytes = 2
        self._ended = False
        self._trace_id: str | None = None
        self._end_callbacks: list[Callable[[], None]] = []
        # Only cancelled work needs a collection. The event loop owns this state.
        self._cleanup: set[asyncio.Future[Any]] | None = None
        # One lock for the state above. `_end` takes it too, so a call that is half done when the
        # trial ends is whole, and the runner reads the state after that without a race.
        self._lock = threading.Lock()

    def _check_dispatch(self) -> None:
        """Refuse user work that has not started when a stop or deadline cuts the trial."""
        dispatch_open = self._dispatch_open
        if self._ended or (dispatch_open is not None and not dispatch_open()):
            raise asyncio.CancelledError("the trial stopped before callback dispatch")

    @property
    def case_id(self) -> str:
        return self._case_id

    @property
    def trial(self) -> int:
        """The number of the trial, from 1. A trial that ends in `error` also gets a number."""
        return self._trial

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
            raise misuse(TypeError(f"ctx.trace_id must be a string, got {describe_value(value)}"))
        with self._lock:
            if not self._ended:
                self._trace_id = value

    @property
    def spans(self) -> tuple[Span, ...]:
        """Detached copies of finished spans, in the order they were recorded."""
        with self._lock:
            return detach(tuple(self._spans))

    def span(self, span: Span) -> None:
        """Records one finished span as an independent snapshot."""
        if self._ended:
            return
        with self._lock:
            if self._ended:
                return
            snapshot, bytes_after = validate_span(span, self._span_ids, self._span_bytes)
            self._spans.append(snapshot)
            self._span_ids.add(snapshot["spanId"])
            self._span_bytes = bytes_after

    def log(self, message: str, *, data: Any = None) -> None:
        """Record a bounded message and optional JSON data on this trial."""
        if self._ended:
            return
        # The code of the application in `data` runs here, outside the lock: a slow or nested call
        # must not stop `_end` or another thread.
        prepared = prepare_log(message, data)
        with self._lock:
            if self._ended:
                return
            payload, total = number_log(
                prepared,
                self._log_count + 1,
                math.floor(max(0.0, time.perf_counter() - self._origin) * 1_000_000 + 0.5) / 1000,
                self._log_bytes,
            )
            self._log_count += 1
            self._log_bytes = total
            self._attachments.append(Attachment(LOG_ATTACHMENT, payload))
            self._attach(LOG_ATTACHMENT, payload)

    def attach(self, name: str, value: Any) -> None:
        """Records a named value on the trial, for example the raw response.

        The value must be JSON: a `dict` with string keys, a list, a tuple, a string, a finite
        number, a `bool` or `None`, with at most 499 levels of lists and dicts. Any other value (a
        dataclass, a `datetime`, a `Path`, a `set`, `bytes`, a `NaN`, a value that holds itself)
        raises a `TypeError` where you call `attach`, so that the line of your code is in the
        traceback. Convert the value first, for example with `dataclasses.asdict` or
        `model_dump()`. Core does not convert it for you: a value that changes without a word would
        hide a bug. The call copies the value, so a change to it afterwards does not change what is
        recorded.

        The name `run` is reserved: core records an attachment with that name for each call of the
        task, and `attach` raises a `TypeError` for it.
        """
        if self._ended:
            return
        if not isinstance(name, str):
            raise misuse(
                TypeError(f"ctx.attach: name must be a string, got {describe_value(name)}")
            )
        if name == RUN_ATTACHMENT:
            raise misuse(
                TypeError(
                    f'ctx.attach: the name "{RUN_ATTACHMENT}" is reserved for the input and '
                    "output of each task call"
                )
            )
        # The event holds the value, so the snapshot counts that level too.
        try:
            snapshot = snapshot_json(value, ATTACHMENT_LEVELS)
        except Exception as error:
            raise misuse(
                TypeError(f"ctx.attach: the value of {describe_value(name)} must be JSON: {error}")
            ) from error
        self._record(name, snapshot)

    def _record(self, name: str, value: Any) -> None:
        """Records an attachment that passed its checks, and sends its event."""
        with self._lock:
            if self._ended:
                return
            self._attachments.append(Attachment(name, value))
            # The event goes out while the lock is held: the lock of `_end` then keeps the order of
            # the events. An attachment is never after the `TrialCompleted` event of its trial.
            self._attach(name, value)

    def _record_run(self, input: Any, output: Any = _NO_OUTPUT) -> None:
        """Records the `run` attachment: the input of a task call, and its output if it returned.

        Both are copies, as `attach` makes them. The task can change its input. When the task
        returned and made it something that is not JSON, that raises a `TypeError`. When the task
        raised, its error stays the result, so the input is recorded as `not JSON: <reason>`. A
        value that raises while core reads it has the reason `the value could not be read`. The
        output is recorded as it is when it is JSON, else as its `describe_value` text. An output
        that raises while core reads it (also `CancelledError`: no task cancellation arrives during
        this synchronous read) is misuse, like a bad input: no verdict on the answer.
        Nothing is recorded after the trial ended.
        """
        if self._ended:
            return
        returned = output is not _NO_OUTPUT
        copied: Any = None
        try:
            copied = snapshot_json(input, RUN_VALUE_LEVELS)
            problem = None
        except InvalidJson as error:
            problem = str(error)
        except (Exception, asyncio.CancelledError):  # a value of the user that raises says nothing
            problem = _UNREADABLE
        if problem is not None:
            if returned:
                raise misuse(TypeError(f"run: the input must be JSON: {problem}"))
            copied = f"not JSON: {problem}"
        value = {"input": copied}
        if returned:
            try:
                value["output"] = snapshot_json(output, RUN_VALUE_LEVELS)
            except InvalidJson:
                value["output"] = describe_value(output)
            except (Exception, asyncio.CancelledError):  # nobody requested this cancellation
                raise misuse(TypeError("run: the output could not be read")) from None
        self._record(RUN_ATTACHMENT, value)

    def _at_end(self, callback: Callable[[], None]) -> None:
        """Calls `callback` when the trial ends, or at once when it ended already.

        The test form uses it to stop the calls that its `run` and `score` started.
        """
        with self._lock:
            if not self._ended:
                self._end_callbacks.append(callback)
                return
        callback()

    def add_usage(
        self,
        input_tokens: int | float | None = None,
        output_tokens: int | float | None = None,
        *,
        cached_input_tokens: int | float | None = None,
        reasoning_tokens: int | float | None = None,
        cost: int | float | None = None,
    ) -> None:
        """Adds token usage and optional USD cost. Counts are rounded; unknown cost is absent."""
        self._add_usage(input_tokens, output_tokens, cached_input_tokens, reasoning_tokens, cost)

    def _add_usage(
        self,
        input_tokens: int | float | None = None,
        output_tokens: int | float | None = None,
        cached_input_tokens: int | float | None = None,
        reasoning_tokens: int | float | None = None,
        cost: int | float | None = None,
        *,
        _scorer: bool = False,
    ) -> None:
        if self._ended:
            return
        if all(
            value is None
            for value in (input_tokens, output_tokens, cached_input_tokens, reasoning_tokens, cost)
        ):
            return
        input_count = 0 if input_tokens is None else input_tokens
        output_count = 0 if output_tokens is None else output_tokens
        if not (_is_count(input_count) and _is_count(output_count)):
            raise misuse(
                ValueError(
                    "add_usage: token counts must be finite and >= 0, "
                    f"got {describe_value(input_count)}, {describe_value(output_count)}"
                )
            )
        for name, value in (
            ("cached_input_tokens", cached_input_tokens),
            ("reasoning_tokens", reasoning_tokens),
            ("cost", cost),
        ):
            if value is not None and not _is_count(value):
                raise misuse(
                    ValueError(
                        f"add_usage: {name} must be finite and >= 0, got {describe_value(value)}"
                    )
                )
        usage = TokenUsage(
            _round_half_up(input_count),
            _round_half_up(output_count),
            _round_half_up(cached_input_tokens) if cached_input_tokens is not None else None,
            _round_half_up(reasoning_tokens) if reasoning_tokens is not None else None,
            float(cost) if cost is not None else None,
        )
        with self._lock:
            if not self._ended:
                source = self._scorer_usage if _scorer else self._task_usage
                total = self._usage.prepare(usage)
                attributed = source.prepare(usage)
                self._usage.commit(total)
                source.commit(attributed)

    def _usage_by(self) -> UsageBy | None:
        if not self._scorer_usage.recorded:
            return None
        return UsageBy(
            task=self._task_usage.snapshot() if self._task_usage.recorded else None,
            scorers=self._scorer_usage.snapshot(),
        )

    def _scorer_context(self) -> TrialContext:
        return _ScorerContext(self)

    def metric(self, name: str, value: int | float) -> None:
        """Records a number on the trial, for example a latency. The last value of a name wins."""
        if self._ended:
            return
        if not isinstance(name, str):
            raise misuse(
                TypeError(f"ctx.metric: name must be a string, got {describe_value(name)}")
            )
        if (
            isinstance(value, bool)
            or not isinstance(value, int | float)
            or (exceeds_doubles(value) if isinstance(value, int) else not math.isfinite(value))
        ):
            raise misuse(
                ValueError(
                    f"metric {describe_value(name)}: {describe_value(value)} is not a finite number"
                )
            )
        with self._lock:
            if not self._ended:
                self._metrics[name] = value

    def skip(self, reason: str) -> NoReturn:
        """Ends the case with the outcome `skip`, for example when its setup failed."""
        raise SkipSignal(reason)

    def _cancel_work(self, future: asyncio.Future[Any]) -> None:
        """Cancel trial-owned work once and retain it for cleanup on the event loop."""
        if future.done():
            return
        if self._cleanup is None:
            self._cleanup = set()
        if future not in self._cleanup:
            self._cleanup.add(future)
            _cancel_task(future)

    async def _wait_for_cleanup(self) -> None:
        """Drain cancelled work, including children registered while their parent unwinds."""
        if self._cleanup is None:
            return
        cancellation: asyncio.CancelledError | None = None
        while pending := tuple(task for task in self._cleanup if not task.done()):
            settled = asyncio.gather(*pending, return_exceptions=True)
            while not settled.done():
                try:
                    await asyncio.shield(settled)
                except asyncio.CancelledError as error:
                    if cancellation is None:
                        cancellation = error
        self._cleanup.clear()
        if cancellation is not None:
            raise cancellation

    def _end(self) -> None:
        """Called by the runner when the trial ends: later calls of the task do nothing."""
        with self._lock:
            self._ended = True
            self._attach = _discard
            self._dispatch_open = None
            callbacks, self._end_callbacks = self._end_callbacks, []
        # Outside of the lock: a callback may call the context.
        for callback in callbacks:
            callback()


class _ScorerContext(TrialContext):
    """Forwards context operations while attributing usage to scorers."""

    __slots__ = ("_parent",)

    def __init__(self, parent: TrialContext) -> None:
        object.__setattr__(self, "_parent", parent)

    def __getattribute__(self, name: str) -> Any:
        if name in ("_parent", "add_usage"):
            return object.__getattribute__(self, name)
        return getattr(object.__getattribute__(self, "_parent"), name)

    def __setattr__(self, name: str, value: Any) -> None:
        setattr(object.__getattribute__(self, "_parent"), name, value)

    def add_usage(self, *args: Any, **kwargs: Any) -> None:
        self._parent._add_usage(*args, **kwargs, _scorer=True)


def _is_count(value: object) -> bool:
    return (
        isinstance(value, int | float)
        and not isinstance(value, bool)
        and (not exceeds_doubles(value) if isinstance(value, int) else math.isfinite(value))
        and value >= 0
    )


def _round_half_up(value: int | float) -> int:
    """`Math.round` of ECMAScript for a count that is not negative: 2.5 gives 3, not 2."""
    double = float(value)
    floor = math.floor(double)
    return floor + (1 if double - floor >= 0.5 else 0)
