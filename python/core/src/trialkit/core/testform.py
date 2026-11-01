"""The test form: the body of a test runs as the trials of its case.

`trialkit.core.adapter` exports what a runner adapter needs from this module. A test body gets an
`EvalTestContext`: `run(input)` calls the task and records the input and the output, and
`score(scorer, output, expected)` runs a scorer and records its score. The body passes when it
returns and fails when it raises an assertion error. Any other error, and any error that the task
raised and the body let leave, ends the trial in `error`. So does a call of `run` or `score` that
was wrong (an input that is not JSON, a scorer that raised), also when the body caught the error.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, NoReturn

from trialkit.core.context import TrialContext
from trialkit.core.definitions import EvalCase, Metadata, Scorer, Task
from trialkit.core.errors import SkipSignal
from trialkit.core.hashing import input_hash
from trialkit.core.jsontext import RUN_VALUE_LEVELS, json_problem
from trialkit.core.results import Score
from trialkit.core.score import parse_score
from trialkit.core.trial import Executed, call_function, call_task
from trialkit.core.util import describe_value, error_message, js_number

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
    - `metadata`: a dict of JSON values.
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
        self._digest: str | None = None
        # The trial whose first `run` call gave the input of the case.
        self._digest_trial = 0

    async def execute(self, ctx: TrialContext) -> Executed:
        """Calls the body with a new context, and decides the outcome from what the body did.

        It returned: `pass`. It raised an assertion error: `fail`. It raised an error that the task
        raised through `run`, or any other error: `error`. It skipped: `skip`. A call of `run` or
        `score` that was wrong ends the trial in `error`, also when the body caught its error, and
        it wins over a skip. A `score` that has not settled when the body ends is an `error`, but a
        skip or any other error of the body wins over it.
        """
        __tracebackhide__ = True
        test = EvalTestContext(self, ctx)
        thrown: BaseException | None = None
        try:
            await call_function(self.body, test)
        except asyncio.CancelledError:
            raise
        except BaseException as error:
            thrown = error
        if test._problem is not None:
            raise test._problem
        if thrown is not None and (
            not isinstance(thrown, self.assertion_errors) or test._raised_by_task(thrown)
        ):
            raise thrown
        test._settle()
        scores = (*test._scores(), _assert_score(thrown))
        return Executed(scores, thrown, "pass" if thrown is None else "fail")

    def input_hash(self) -> str | None:
        return self._digest

    def claim_input(self, digest: str, attempt: int) -> None:
        """Takes the input of the first `run` call of a trial, and checks it against the case."""
        if self._digest is None:
            self._digest = digest
            self._digest_trial = attempt
        elif digest != self._digest:
            raise TypeError(
                f"a case has one input: trial {attempt} called run with another input than "
                f"trial {self._digest_trial}"
            )


class EvalTestContext:
    """What the body of a test gets in one trial. The adapter makes it: a new one for each trial.

    - `run(input)`: calls the task with the input and the trial context, and returns its output.
      It records the attachment `run` with the input and the output. The input must be JSON.
    - `score(scorer, output, expected=None)`: runs one scorer in this trial and records its score.
      It raises an `AssertionError` when the score does not pass. Await the result: a score that
      has not settled when the body returns ends the trial in `error`.
    - `run_from_thread` and `score_from_thread` are the calls for a body that is a plain function.
      Such a body runs in a worker thread, and these calls block it until the call is done.
    - `skip(reason)`: ends the case with the outcome `skip`.

    After its trial ended (a timeout, a stopped run), `run` and `score` raise a `RuntimeError` and
    call nothing, and the calls that are still running are cancelled.
    """

    def __init__(self, program: BodyProgram, ctx: TrialContext) -> None:
        self._program = program
        self._ctx = ctx
        self._loop = asyncio.get_running_loop()
        self._ended = False
        # Whether the next `run` call is the first of this trial.
        self._first_run = True
        self._latest_input: Any = None
        # The errors that the task raised, by identity: one that leaves the body is an `error`.
        self._raised: list[BaseException] = []
        # The first wrong call of `run` or `score`. It ends the trial in `error`.
        self._problem: BaseException | None = None
        self._recorded: dict[int, Score] = {}
        self._score_names: set[str] = set()
        self._scoring: set[asyncio.Future[Score]] = set()
        self._lock = threading.Lock()
        self._blocking: set[concurrent.futures.Future[Any]] = set()
        ctx._at_end(self._end)

    async def run(self, input: Any) -> Any:
        """Calls the task, as the definition form does, and returns its output as it is."""
        __tracebackhide__ = True
        self._require_open("run")
        try:
            self._claim(input)
        except TypeError as error:
            self._refuse(error)
            raise
        self._latest_input = input
        program, ctx = self._program, self._ctx
        arguments = (input, ctx) if program.task_takes_context else (input,)
        try:
            return await call_task(program.task, arguments, ctx, input)
        except BaseException as error:
            self._raised.append(error)
            raise

    def score(
        self, scorer: Scorer[Any, Any, Any], output: Any, expected: Any = None
    ) -> asyncio.Future[Score]:
        """Starts one scorer, and returns the awaitable of its score.

        A scorer that is not valid, the name `assert` and a second score with one name raise a
        `TypeError` here. The scorer gets the case id, tags and metadata, the input of the latest
        `run` call of this trial (`None` before the first one), and `expected`.
        """
        __tracebackhide__ = True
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
        future = asyncio.ensure_future(self._score(scorer, case, output, len(self._score_names)))
        future.add_done_callback(_retrieve)
        self._scoring.add(future)
        return future

    def run_from_thread(self, input: Any) -> Any:
        """`run` for a body that is a plain function: it blocks its thread until it is done."""
        __tracebackhide__ = True
        return self._call_from_thread(self.run(input))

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

    async def _scored(self, scorer: Scorer[Any, Any, Any], output: Any, expected: Any) -> Score:
        __tracebackhide__ = True
        return await self.score(scorer, output, expected)

    async def _score(
        self, scorer: Scorer[Any, Any, Any], case: EvalCase[Any, Any], output: Any, order: int
    ) -> Score:
        __tracebackhide__ = True
        try:
            result = await call_function(scorer.score, case, output, self._ctx)
        except (SkipSignal, asyncio.CancelledError):
            raise
        except BaseException as error:
            self._refuse(error)
            raise
        parsed = parse_score(result, "unit")
        if isinstance(parsed, str):
            bad_result = TypeError(f'scorer "{scorer.name}" returned {parsed}')
            self._refuse(bad_result)
            raise bad_result
        score = Score(
            name=scorer.name,
            version=scorer.version,
            value=parsed.value,
            passed=parsed.passed,
            reason=parsed.reason,
            data=parsed.data,
        )
        if self._ended:
            return score
        self._recorded[order] = score
        if not score.passed:
            detail = score.reason if score.reason is not None else f"value {js_number(score.value)}"
            raise AssertionError(f"{score.name}: {detail}")
        return score

    def _reserve(self, scorer: object) -> None:
        """Checks the scorer and takes its name for this trial. Raises a `TypeError` when it is
        not valid, when its name is `assert`, and when another score has its name.
        """
        __tracebackhide__ = True
        name = _scorer_name(scorer)
        if name == ASSERT_SCORE:
            raise TypeError(
                f'score: the name "{ASSERT_SCORE}" is reserved for the implicit score of the test '
                "body"
            )
        if name in self._score_names:
            raise TypeError(
                f"score: a scorer named {describe_value(name)} already scored this trial; give "
                "each scorer a name"
            )
        self._score_names.add(name)

    def _claim(self, input: Any) -> None:
        """Checks the input of a `run` call, and gives the first one of the trial to the case."""
        digest = _input_hash(input)
        if self._first_run:
            self._program.claim_input(digest, self._ctx.attempt)
            self._first_run = False

    def _refuse(self, error: BaseException) -> None:
        if self._problem is None:
            self._problem = error

    def _require_open(self, call: str) -> None:
        if self._ended:
            raise RuntimeError(f"{call}: the trial has ended")

    def _call_from_thread(self, coroutine: Any) -> Any:
        __tracebackhide__ = True
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is not None:
            coroutine.close()
            raise RuntimeError(
                "run and score for a plain function block the thread: call them from a worker "
                "thread, and use `await run(...)` and `await score(...)` on the event loop"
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
            raise RuntimeError("the trial has ended, so the call was cancelled") from None
        finally:
            with self._lock:
                self._blocking.discard(future)

    def _raised_by_task(self, error: BaseException) -> bool:
        return any(error is raised for raised in self._raised)

    def _scores(self) -> tuple[Score, ...]:
        return tuple(self._recorded[order] for order in sorted(self._recorded))

    def _settle(self) -> None:
        """Raises when a score has not settled: the body returned before it ended."""
        pending = [future for future in self._scoring if not future.done()]
        if pending:
            for future in pending:
                future.cancel()
            raise TypeError("score() was not awaited")

    def _end(self) -> None:
        """The trial ended: stop the calls that are still running, and refuse new ones."""
        self._ended = True
        for future in list(self._scoring):
            future.cancel()
        with self._lock:
            blocking = list(self._blocking)
        for call in blocking:
            call.cancel()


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
    raise TypeError(f"run: the input must be JSON: {problem}")


def _scorer_name(scorer: object) -> str:
    """The name of a scorer. Raises a `TypeError` for a scorer that is not valid."""
    __tracebackhide__ = True
    name = getattr(scorer, "name", None)
    if not isinstance(name, str) or name == "":
        raise TypeError(f"score: scorer.name must be a non-empty string, got {_shown(name)}")
    version = getattr(scorer, "version", None)
    if not isinstance(version, str) or version == "":
        raise TypeError(f"score: scorer.version must be a non-empty string, got {_shown(version)}")
    score = getattr(scorer, "score", None)
    if not callable(score):
        raise TypeError(f"score: scorer.score must be a function, got {_shown(score)}")
    return name


def _shown(value: object) -> str:
    return "undefined" if value is None else describe_value(value)


def _retrieve(future: asyncio.Future[Any]) -> None:
    """Marks the error of a score as read: it reaches the body when the body awaits the score."""
    if not future.cancelled():
        future.exception()


__all__ = [
    "ASSERT_SCORE",
    "ASSERT_VERSION",
    "Body",
    "BodyProgram",
    "CaseMarks",
    "EvalTestContext",
]
