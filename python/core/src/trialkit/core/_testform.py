"""The test form: the body of a test runs as the trials of its case.

`trialkit.core.adapter` exports what a runner adapter needs from this module. A test body gets an
`EvalTestContext`: `run(input)` calls the task and records the input and the output,
`score(scorer, output, expected)` runs a scorer and records its score, and `span(span)` records a
finished agent operation. `spans` reads detached copies of those operations. The body passes when it
returns and fails when it raises: an assertion error, or any other error that is no infrastructure
problem (a `KeyError`, a `TypeError` in the code of the app), and the message of the error is the
reason. An infrastructure error that leaves the body (a timeout, an HTTP error response, a lost
connection) ends the trial in `error`. So does a call of `run` or `score` that was wrong (an input
that is not JSON, a scorer that is not valid), also when the body caught the error, and a call that
the body did not await.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import inspect
import sys
import threading
import types
from collections.abc import Callable, Coroutine, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, NamedTuple, NoReturn

from trialkit.core._context import TrialContext
from trialkit.core._definitions import EvalCase, Metadata, Scorer, Task
from trialkit.core._errors import SkipSignal, error_class, misuse
from trialkit.core._hashing import input_hash
from trialkit.core._jsontext import RUN_VALUE_LEVELS, describe_value, js_number, json_problem
from trialkit.core._results import Score, detach
from trialkit.core._score import parse_score, scorer_outcome
from trialkit.core._spans import Span
from trialkit.core._trial import Executed, call_task
from trialkit.core._util import call_function, error_message

# The implicit score of each trial that passes or fails: 1 when the body passed, 0 when it failed.
ASSERT_SCORE = "assert"
ASSERT_VERSION = "1"

# A test body. A coroutine function runs on the event loop, and a plain function runs in a worker
# thread. What it returns does not matter.
Body = Callable[["EvalTestContext"], Any]


@dataclass(frozen=True, slots=True)
class CaseMarks:
    """The marks of one case of the test form, as `EvalCase` has them.

    - `tags`: a list or tuple of strings.
    - `metadata`: a dict of strings, finite numbers or booleans.
    - `skip`: a reason. The case does not run, its outcome is `skip`, and no set check covers it.
    - `xfail`: a reason. The case is known to fail: a fail becomes `xfail`, a pass `xpass`.
    """

    tags: Sequence[str] = ()
    metadata: Metadata = field(default_factory=dict)
    skip: str | None = None
    xfail: str | None = None


class BodyProgram:
    """What a case of the test form runs in each trial: the body of its test.

    The input of the case is the input of the first `run` call of the first trial that makes one.
    A later trial whose first `run` call gets another input ends in `error`.
    """

    def __init__(
        self,
        *,
        case: EvalCase[Any, Any],
        body: Body,
        task: Task[Any, Any],
        task_takes_context: bool,
        assertion_errors: tuple[type[BaseException], ...],
    ) -> None:
        self.case = case
        self.body = body
        self.task = task
        self.task_takes_context = task_takes_context
        self.assertion_errors = assertion_errors
        # The hash of the input of the case, and the trial whose first `run` call gave it.
        self._input: tuple[str, int] | None = None

    async def execute(self, ctx: TrialContext) -> Executed:
        """Calls the body with a new context, and decides the outcome from what the body did.

        It returned: `pass`. It raised an assertion error, or any other error that is no
        infrastructure problem: `fail`, and the message of the error is the reason. It raised an
        infrastructure error: `error`. It skipped: `skip`. When several of these apply, the first of
        this list wins:

        1. A `run` or `score` call that the body did not await, or that has not settled when the
           body ends, ends the trial in `error`, also when the body then raised an error: the error
           is often the result of the missing `await` (`assert run(text) == label`). The check is
           first, so that its result does not depend on when a call that core refused was noticed.
        2. A call of `run` or `score` that was wrong, or whose scorer raised an infrastructure
           error, ends the trial in `error`, also when the body caught its error.
        3. A skip ends the case in `skip`. An infrastructure error of the body is an `error`. Any
           other error is a `fail`.
        """
        __tracebackhide__ = True
        test = EvalTestContext(self, ctx)
        thrown: BaseException | None = None
        try:
            await call_function(self.body, test, _before=ctx._check_dispatch)
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if current is None or current.cancelling():
                raise
            # A shield can replace the exception object; use the scorer's recorded outcome.
            test._settle_scorers()
            if not test._had_scorer_cancellation:
                raise
        except (KeyboardInterrupt, SystemExit):
            raise
        except BaseException as error:
            thrown = error
        test._settle()
        if test._problem is not None:
            raise test._problem
        if isinstance(thrown, SkipSignal):
            raise thrown
        if (
            thrown is not None
            and not isinstance(thrown, self.assertion_errors)
            and error_class(thrown) == "error"
        ):
            raise thrown
        scores = (*test._scores(), _assert_score(thrown))
        return Executed(scores, thrown, "pass" if thrown is None else "fail")

    def input_hash(self) -> str | None:
        return None if self._input is None else self._input[0]

    def claim_input(self, digest: str, trial: int) -> None:
        """Takes the input of the first `run` call of a trial, and checks it against the case."""
        __tracebackhide__ = True
        if self._input is None:
            self._input = (digest, trial)
        elif digest != self._input[0]:
            raise misuse(
                TypeError(
                    f"a case has one input: trial {trial} called run with another input than "
                    f"trial {self._input[1]}"
                )
            )


class EvalTestContext:
    """What the body of a test gets in one trial. The adapter makes it: a new one for each trial.

    - `run(input)`: calls the task with the input and the trial context, and returns a coroutine
      that gives its output as it is. It records the attachment `run` with the input and the
      output. The input must be JSON. `run` takes it when you call it, and raises a bad input when
      you await the coroutine. The task starts when the body awaits the coroutine, so await it: a
      call that the body did not await, or that has not settled when the body returns, ends the
      trial in `error` (`run() was not awaited`).
    - `score(scorer, output, expected=None)`: runs one scorer in this trial and records its score.
      It raises an `AssertionError` when the score does not pass (`<name>: <reason>`), also when
      the scorer raised an error that is no infrastructure problem: that score fails, and the
      message of the error is its reason. A scorer that raised an infrastructure error ends the
      trial in `error`, also when the body caught the error. The scorer starts at once, and you
      await the result: a call that the body did not await, or that has not settled when the body
      returns, ends the trial in `error` (`score() was not awaited`), also when it settled.
    - `run_from_thread` and `score_from_thread` are the calls for a body that is a plain function.
      Such a body runs in a worker thread, and these calls block it until the call is done. `run`
      and `score` are the calls for a body that is a coroutine function, so a thread that is not the
      one of the event loop gets a `RuntimeError` from them.
    - `skip(reason)`: ends the case with the outcome `skip`.
    - `span(span)` records a finished span, and `spans` gives detached copies.

    After its trial ended (a timeout, a stopped run), `run` and `score` raise a `RuntimeError` and
    call nothing, and the calls that are still running are cancelled. An error of `run` or `score`
    about the call itself carries the brand `trialkit = "misuse"` (see `misuse`).
    """

    def __init__(self, program: BodyProgram, ctx: TrialContext) -> None:
        self._program = program
        self._ctx = ctx
        self._loop = asyncio.get_running_loop()
        # The thread of the event loop and the task of the body: a body that is a coroutine
        # function runs in them. A call from another thread is a call that this class refuses, and
        # a `run` call in another task is one that the trial must stop when it ends.
        self._thread = threading.get_ident()
        self._body_task = asyncio.current_task()
        self._ended = False
        # Whether the next `run` call is the first of this trial.
        self._first_run = True
        self._latest_input: Any = None
        # The first wrong call or scorer error ends the trial, even when the body caught it.
        self._problem: BaseException | None = None
        self._had_scorer_cancellation = False
        self._recorded: dict[int, Score] = {}
        self._score_names: set[str] = set()
        # Each call that the body made, in order, with the place of the call. The body must await
        # them. A scorer starts when the body calls `score`, so only the coroutine that `score`
        # gives back can tell whether the body awaited it.
        self._calls: list[_Call] = []
        # The scorers that run: the trial stops them when it ends.
        self._scoring: dict[asyncio.Task[_Scored], _ScoreCall] = {}
        self._tasks: set[asyncio.Task[Any]] = set()
        self._lock = threading.Lock()
        self._blocking: set[concurrent.futures.Future[Any]] = set()
        ctx._at_end(self._end)

    @property
    def spans(self) -> tuple[Span, ...]:
        """Detached copies of finished spans, in the order they were recorded."""
        return self._ctx.spans

    def span(self, span: Span) -> None:
        """Records one finished span."""
        self._ctx.span(span)

    def log(self, message: str, *, data: Any = None) -> None:
        """Record a bounded trial log message and optional JSON data."""
        self._ctx.log(message, data=data)

    def run(self, input: Any) -> Coroutine[Any, Any, Any]:
        """Calls the task, as the definition form does, and gives the coroutine of its output.

        The input is taken, and it is the input of the case when it is the first one, when this
        method is called, so a call that the body never awaits still has its input. The task starts
        when the body awaits the coroutine. A `TypeError` for an input that is not JSON, or for
        another input than the one of the first trial, is raised when the body awaits the
        coroutine: a call that nobody awaits is not awaited, whatever its input is.
        """
        __tracebackhide__ = True
        self._on_loop("run")
        self._require_open("run")
        try:
            self._claim(input)
        except TypeError as error:
            self._refuse(error)
            call = self._refused(error)
            self._calls.append(_Call("run", call, _call_site()))
            return call
        self._latest_input = input
        call = self._call(input)
        self._calls.append(_Call("run", call, _call_site()))
        return call

    async def _refused(self, error: BaseException) -> Any:
        """The coroutine of a call that core refused: awaiting it raises the error."""
        __tracebackhide__ = True
        raise error

    async def _call(self, input: Any) -> Any:
        __tracebackhide__ = True
        current = asyncio.current_task()
        apart = current if current is not self._body_task else None
        if apart is not None:
            self._tasks.add(apart)
        program, ctx = self._program, self._ctx
        arguments = (input, ctx) if program.task_takes_context else (input,)
        try:
            return await call_task(program.task, arguments, ctx, input)
        finally:
            if apart is not None:
                self._tasks.discard(apart)

    def score(
        self, scorer: Scorer[Any, Any, Any], output: Any, expected: Any = None
    ) -> Coroutine[Any, Any, Score]:
        """Starts one scorer, and returns the coroutine of its score.

        A scorer that is not valid, the name `assert` and a second score with one name raise a
        `TypeError` here. The scorer gets the case id, tags and metadata, the input of the latest
        `run` call of this trial (`None` before the first one), and `expected`. The scorer starts
        now, and the body must await the coroutine.
        """
        __tracebackhide__ = True
        self._on_loop("score")
        self._require_open("score")
        try:
            self._reserve(scorer)
        except TypeError as error:
            self._refuse(error)
            raise
        declared = self._program.case
        case: EvalCase[Any, Any] = EvalCase(
            id=self._ctx.case_id,
            input=self._latest_input,
            expected=expected,
            tags=declared.tags,
            metadata=declared.metadata,
        )
        order = len(self._score_names)
        task = asyncio.create_task(self._score(scorer, case, output))
        scoring = _ScoreCall(task)
        self._scoring[task] = scoring
        task.add_done_callback(self._scorer_done)
        call = self._awaited(scoring, order)
        self._calls.append(_Call("score", call, _call_site(), scoring))
        return call

    def run_from_thread(self, input: Any) -> Any:
        """`run` for a body that is a plain function: it blocks its thread until it is done."""
        __tracebackhide__ = True
        return self._call_from_thread(self._run_awaited(input))

    def score_from_thread(
        self, scorer: Scorer[Any, Any, Any], output: Any, expected: Any = None
    ) -> Score:
        """`score` for a body that is a plain function: it blocks its thread until it is done."""
        __tracebackhide__ = True
        score: Score = self._call_from_thread(self._scored(scorer, output, expected))
        return score

    def skip(self, reason: str) -> NoReturn:
        """Ends the case with the outcome `skip`, for example when its setup failed."""
        raise SkipSignal(reason)

    async def _run_awaited(self, input: Any) -> Any:
        # The call is made, and awaited, on the event loop.
        __tracebackhide__ = True
        return await self.run(input)

    async def _scored(self, scorer: Scorer[Any, Any, Any], output: Any, expected: Any) -> Score:
        __tracebackhide__ = True
        return await self.score(scorer, output, expected)

    def _scorer_done(self, task: asyncio.Task[_Scored]) -> None:
        if (call := self._scoring.get(task)) is not None:
            self._settle_score(call)

    def _settle_scorers(self) -> None:
        # A task can be done before asyncio dispatches its done callback.
        for call in tuple(self._scoring.values()):
            self._settle_score(call)

    def _settle_score(self, call: _ScoreCall) -> None:
        """Move a pending scorer to scored, errored or cancelled once, independent of its waiter."""
        __tracebackhide__ = True
        task = call.task
        if call.outcome is not None or not task.done():
            return
        del self._scoring[task]
        call.outcome = scorer_outcome(task)
        cleanup = self._ctx._cleanup
        if self._ended or (cleanup is not None and task in cleanup):
            return
        outcome = call.outcome
        if isinstance(outcome, asyncio.CancelledError):
            self._had_scorer_cancellation = True
            self._refuse(outcome)
            for sibling in self._scoring:
                self._ctx._cancel_work(sibling)
        elif isinstance(outcome, BaseException) and error_class(outcome) == "error":
            self._refuse(outcome)

    async def _awaited(self, call: _ScoreCall, order: int) -> Score:
        """Record a score only after its task completed and the body received it."""
        __tracebackhide__ = True
        call.await_started = True
        try:
            await call.task
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if current is None or current.cancelling():
                raise
        finally:
            self._settle_score(call)
        outcome = call.outcome
        if isinstance(outcome, BaseException):
            raise outcome
        assert outcome is not None
        score, raised = outcome
        if self._ended:
            return score
        self._recorded[order] = score
        if not score.passed:
            detail = score.reason if score.reason is not None else f"value {js_number(score.value)}"
            raise AssertionError(f"{score.name}: {detail}") from raised
        return detach(score)

    async def _score(
        self, scorer: Scorer[Any, Any, Any], case: EvalCase[Any, Any], output: Any
    ) -> _Scored:
        __tracebackhide__ = True
        raised: BaseException | None = None
        try:
            result = await call_function(
                scorer.score,
                case,
                output,
                self._ctx._scorer_context(),
                _before=self._ctx._check_dispatch,
            )
        except (asyncio.CancelledError, SkipSignal, KeyboardInterrupt, SystemExit):
            raise
        except BaseException as error:
            if error_class(error) == "error":
                raise
            # Any other error is what the scorer has to say: its score fails, with the message.
            raised = error
            score = Score(
                name=scorer.name,
                version=scorer.version,
                value=0.0,
                passed=False,
                reason=error_message(error),
            )
        else:
            parsed = parse_score(result, "unit")
            if isinstance(parsed, str):
                raise misuse(TypeError(f'scorer "{scorer.name}" returned {parsed}'))
            score = Score(
                name=scorer.name,
                version=scorer.version,
                value=parsed.value,
                passed=parsed.passed,
                reason=parsed.reason,
                data=parsed.data,
            )
        return _Scored(score, raised)

    def _reserve(self, scorer: object) -> None:
        """Checks the scorer and takes its name for this trial. Raises a `TypeError` when it is
        not valid, when its name is `assert`, and when another score has its name.
        """
        __tracebackhide__ = True
        name = _scorer_name(scorer)
        if name == ASSERT_SCORE:
            raise misuse(
                TypeError(
                    f'score: the name "{ASSERT_SCORE}" is reserved for the implicit score of the '
                    "test body"
                )
            )
        if name in self._score_names:
            raise misuse(
                TypeError(
                    f"score: a scorer named {describe_value(name)} already scored this trial; "
                    "give each scorer a name"
                )
            )
        self._score_names.add(name)

    def _claim(self, input: Any) -> None:
        """Checks the input of a `run` call, and gives the first one of the trial to the case."""
        __tracebackhide__ = True
        digest = _input_hash(input)
        if self._first_run:
            self._program.claim_input(digest, self._ctx.trial)
            self._first_run = False

    def _refuse(self, error: BaseException) -> None:
        if self._problem is None:
            self._problem = error

    def _require_open(self, call: str) -> None:
        __tracebackhide__ = True
        if self._ended:
            raise misuse(RuntimeError(f"{call}: the trial has ended"))

    def _on_loop(self, call: str) -> None:
        """Refuses a call of `run` or `score` from a thread that is not the one of the loop.

        They are the calls for a body that is a coroutine function. A plain function runs in a
        worker thread, and its calls are `run_from_thread` and `score_from_thread`. Like any wrong
        call, it ends the trial in `error`, also when the body catches the error.
        """
        __tracebackhide__ = True
        if threading.get_ident() != self._thread:
            error = misuse(
                RuntimeError(
                    f"{call}() is the call for a test that is an `async def` function: await it "
                    f"on the event loop. A plain function runs in a worker thread, and it calls "
                    f"{call}_from_thread()"
                )
            )
            self._refuse(error)
            raise error

    def _call_from_thread(self, coroutine: Any) -> Any:
        __tracebackhide__ = True
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is not None:
            coroutine.close()
            raise misuse(
                RuntimeError(
                    "run and score for a plain function block the thread: call them from a "
                    "worker thread, and use `await run(...)` and `await score(...)` on the event "
                    "loop"
                )
            )
        future = asyncio.run_coroutine_threadsafe(coroutine, self._loop)
        with self._lock:
            self._blocking.add(future)
        try:
            # `exception` does not raise the error, so that the frames of `concurrent.futures` are
            # not in its traceback. The error that the call raised is the error that the body gets.
            error = future.exception()
            if error is not None:
                raise error
            return future.result()
        except concurrent.futures.CancelledError:
            raise misuse(RuntimeError("the trial has ended, so the call was cancelled")) from None
        finally:
            with self._lock:
                self._blocking.discard(future)

    def _scores(self) -> tuple[Score, ...]:
        return tuple(self._recorded[order] for order in sorted(self._recorded))

    def _settle(self) -> None:
        """Raises when the body did not await a call, or when a call has not settled.

        A coroutine that did not start was never awaited, and one that started and has not ended
        is still running: in both cases the body returned too soon. A `score` call is no different
        from a `run` call here, also when its scorer finished before the body returned: nobody
        read its result, so a failing score that nobody awaited would pass unseen. The error names
        the first such call, and it has the place of that call in the body as its traceback, so
        that the runner points at the line that forgot the `await`.
        """
        __tracebackhide__ = True
        self._settle_scorers()
        for call in self._calls:
            scoring = call.scoring
            # wait_for can close a coroutine without ever running it. Its scorer still owns
            # cancellation; otherwise both the await and the scorer must have settled.
            if inspect.getcoroutinestate(call.coroutine) != inspect.CORO_CLOSED or (
                scoring is not None
                and not isinstance(scoring.outcome, asyncio.CancelledError)
                and (not scoring.await_started or scoring.outcome is None)
            ):
                raise misuse(TypeError(f"{call.name}() was not awaited")).with_traceback(call.site)

    def _end(self) -> None:
        """The trial ended: stop the calls that are still running, and refuse new ones."""
        self._ended = True
        for future in list(self._scoring):
            self._ctx._cancel_work(future)
        for task in list(self._tasks):
            self._ctx._cancel_work(task)
        for call in self._calls:
            # A call that never started must not start later, for example in a task of its own
            # that begins after the end. Closing it also keeps asyncio from warning about it.
            if inspect.getcoroutinestate(call.coroutine) == inspect.CORO_CREATED:
                call.coroutine.close()
        with self._lock:
            blocking = list(self._blocking)
        for blocking_call in blocking:
            blocking_call.cancel()


def _assert_score(failure: BaseException | None) -> Score:
    """The implicit score of a trial that ran to its end: 1 for a body that passed, else 0."""
    if failure is None:
        return Score(name=ASSERT_SCORE, version=ASSERT_VERSION, value=1.0, passed=True)
    return Score(
        name=ASSERT_SCORE,
        version=ASSERT_VERSION,
        value=0.0,
        passed=False,
        reason=error_message(failure),
    )


def _input_hash(input: Any) -> str:
    """The hash of the input of a `run` call. Raises a `TypeError` for an input that is not JSON."""
    __tracebackhide__ = True
    problem = json_problem(input, RUN_VALUE_LEVELS)
    if problem is None:
        try:
            return input_hash(input)
        except TypeError as error:
            # A lone surrogate: the attachment writer escapes it, but the hash cannot be made.
            problem = str(error).removeprefix("canonical_json: ")
    raise misuse(TypeError(f"run: the input must be JSON: {problem}"))


def _scorer_name(scorer: object) -> str:
    """The name of a scorer. Raises a `TypeError` for a scorer that is not valid."""
    __tracebackhide__ = True
    name = getattr(scorer, "name", None)
    if not isinstance(name, str) or name == "":
        raise misuse(
            TypeError(f"score: scorer.name must be a non-empty string, got {_shown(name)}")
        )
    version = getattr(scorer, "version", None)
    if not isinstance(version, str) or version == "":
        raise misuse(
            TypeError(f"score: scorer.version must be a non-empty string, got {_shown(version)}")
        )
    score = getattr(scorer, "score", None)
    if not callable(score):
        raise misuse(TypeError(f"score: scorer.score must be a function, got {_shown(score)}"))
    return name


def _shown(value: object) -> str:
    return "undefined" if value is None else describe_value(value)


class _Call(NamedTuple):
    """A call of `run` or `score`: its coroutine, and the place in the body that made the call."""

    name: Literal["run", "score"]
    coroutine: Coroutine[Any, Any, Any]
    site: types.TracebackType | None
    scoring: _ScoreCall | None = None


class _Scored(NamedTuple):
    score: Score
    cause: BaseException | None


@dataclass(slots=True)
class _ScoreCall:
    task: asyncio.Task[_Scored]
    outcome: _Scored | BaseException | None = None
    await_started: bool = False


def _call_site() -> types.TracebackType | None:
    """The place in the body that called `run` or `score`, as a traceback of one entry.

    The error for a call that nobody awaited is made when the body has ended, so its own traceback
    has no line of the body. Frames that a runner hides with `__tracebackhide__` belong to the
    adapter: the place is the first frame above them. It is `None` where the runtime has no frames.
    """
    frame: types.FrameType | None = sys._getframe(1)
    while frame is not None and _is_hidden(frame):
        frame = frame.f_back
    if frame is None:
        return None
    return types.TracebackType(None, frame, frame.f_lasti, frame.f_lineno)


def _is_hidden(frame: types.FrameType) -> bool:
    try:
        hidden = frame.f_locals.get("__tracebackhide__", frame.f_globals.get("__tracebackhide__"))
    except Exception:
        return False
    return bool(hidden)
