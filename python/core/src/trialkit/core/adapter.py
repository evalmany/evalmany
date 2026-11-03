"""The part of a runner adapter that does not depend on the runner.

`trialkit.pytest` uses it, and so can an adapter for another test runner. `create_suite` turns an
eval into the tests that the runner declares, and into the call that ends the run. This module is
the twin of `@trialkit/core/adapter` in TypeScript.

```python
suite = create_suite(definition, reporters=[jsonl_file(dir="eval-results")])
for test in suite.tests:  # the runner declares one test for each of them
    report = await test.run()  # raises when the test fails
    ...  # skip the test for `report.status == "skip"`, show `report.warning` if there is one
problems = await suite.close()  # a hook that runs after the tests, and has no timeout
```

The test form has its own pair: `eval_settings` checks the options of an eval when the runner
declares it, and `create_eval_suite` makes the tests when the runner knows the cases. A test of
this form runs a body, as the trials of its case.

```python
settings = eval_settings("classify", task=classify, trials=3, verdict="majority")
suite = create_eval_suite(settings, [("double-charge", CaseMarks()), ("crash", CaseMarks())])
for test in suite.cases:
    report = await test.run(body_of(test.name))  # the body gets an `EvalTestContext`
```

All the tests and `close` of a suite must run on one event loop.
"""

from __future__ import annotations

import asyncio
import functools
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from types import TracebackType
from typing import Any, Generic, Literal, NoReturn, TypeVar

from trialkit.core.context import TrialContext
from trialkit.core.definitions import (
    CasePredicate,
    EvalCase,
    EvalDefinition,
    InputlessDataset,
    PartialChecks,
    ScoreValue,
    SetCheck,
    Task,
    Verdict,
    scorer,
)
from trialkit.core.errors import InfrastructureError, is_misuse, misuse
from trialkit.core.events import Reporter
from trialkit.core.policy import TrialPolicy, required_passes, resolve_policy
from trialkit.core.results import (
    CaseOutcome,
    CaseResult,
    CheckOutcome,
    CheckResult,
    RunResult,
    RunSummary,
    Score,
    TrialResult,
)
from trialkit.core.run import Run, begin_run
from trialkit.core.testform import (
    ASSERT_SCORE,
    ASSERT_VERSION,
    Body,
    BodyProgram,
    CaseMarks,
    EvalTestContext,
)
from trialkit.core.util import js_number
from trialkit.core.validate import (
    DEFAULT_TRIAL_TIMEOUT_MS,
    CheckedDefinition,
    RunOptions,
    check_definition,
    check_eval,
    check_marks,
    require_text,
    resolve_concurrency,
    resolve_options,
)

__all__ = [
    "ASSERT_SCORE",
    "ASSERT_VERSION",
    "CHECKS_TEST",
    "DEFAULT_TRIAL_TIMEOUT_MS",
    "Body",
    "CaseMarks",
    "EvalSettings",
    "EvalSuite",
    "EvalTest",
    "EvalTestContext",
    "Suite",
    "SuiteTest",
    "TestReport",
    "create_eval_suite",
    "create_suite",
    "eval_settings",
    "misuse",
    "named_cases",
    "trial_counts",
]

T = TypeVar("T")

# The name of the last test of a suite, the one for the set checks.
CHECKS_TEST = "set checks"

_CHECK_MARKS: dict[CheckOutcome, str] = {"pass": "✓", "fail": "✗", "error": "!", "skip": "-"}

# The outcomes of a case that has a verdict. A case that skipped, or ended in `error`, has none.
_VERDICTS: tuple[CaseOutcome, ...] = ("pass", "fail", "xfail", "xpass")
_NO_VERDICT = "no case ran to a verdict"
_NO_USAGE = "token_budget set but the task reported no usage: call ctx.add_usage"

# A line of `close` names at most this many cases, and says how many more there are.
_LISTED_CASES = 5


@dataclass(frozen=True, slots=True)
class TestReport:
    """What the runner does with a test that did not fail.

    - `pass`: the test passes. A `warning` is a note for the person who reads the result.
    - `skip`: the test skips, with `message` as the reason. A runner that cannot skip a test that is
      running passes it and shows the note instead.
    """

    # pytest collects a class whose name starts with `Test` from the module that imports it.
    __test__ = False

    status: Literal["pass", "skip"]
    message: str = ""
    warning: str | None = None


def trial_counts(passes: int, failures: int, errors: int = 0, needs: int | None = None) -> str:
    """The trial counts of a case, as a runner shows them: `2/3 trials passed`.

    The trials are the counted ones, `passes` and `failures`. `, <n> error` or `, <n> errors`
    follows when some trials ended in `error`, and `, needs <k>` when `needs` is given: the passes
    that the verdict needs. `spec/fixtures/trial-counts.json` pins the text in both languages.
    """
    text = f"{passes}/{passes + failures} trials passed"
    if errors > 0:
        text += f", {errors} error{'' if errors == 1 else 's'}"
    if needs is not None:
        text += f", needs {needs}"
    return text


class SuiteTest:
    """One test of a suite: a case, or the set checks. `name` is the case id, or `set checks`."""

    def __init__(self, name: str, execute: Callable[[], Awaitable[TestReport]]) -> None:
        self.name = name
        self._once = _Once(execute)

    async def run(self) -> TestReport:
        """Runs the test and returns what the runner does with it.

        It raises when the test fails, so that the runner fails the test: an `AssertionError` for a
        case that failed or a set check that failed, and an error for a case that ended in `error`.
        That error is an `InfrastructureError` when the task, a scorer or the body raised an
        infrastructure error: its message is one line, and the error of the trial is its
        `__cause__`. A case that failed because the task or the body raised an error that is no
        infrastructure problem is an `AssertionError`, with the message of that error. The test
        error has the class of the error that core raised, and the same message, when the call was
        wrong (a `run` that nobody awaited, an input that is not JSON, a scorer that is not valid):
        the mistake is in the test,
        and not in the infrastructure. It raises a `RuntimeError` for a case that runs after
        `set checks`, and the error of `start_run` or of `filter` when they raise. To stop a case,
        cancel the asyncio task that awaits `run`: the asyncio task of the trial is cancelled, and
        the cancellation propagates.

        A test runs once. A second call, for example when the runner retries the test, gets the
        first result, or raises the first error again.
        """
        __tracebackhide__ = True
        return await self._once()


class EvalTest:
    """One case of an eval in the test form. `name` is the case id.

    `run(body)` runs the body of the test as the trials of the case.
    """

    def __init__(self, name: str, execute: Callable[[Body], Awaitable[TestReport]]) -> None:
        self.name = name
        self._execute = execute
        self._once: _Once[TestReport] | None = None

    async def run(self, body: Body) -> TestReport:
        """Runs the body as the trials of the case, and returns what the runner does with it.

        The body gets an `EvalTestContext` in each trial. A coroutine function runs on the event
        loop, and a plain function runs in a worker thread (call `run_from_thread` and
        `score_from_thread` there). The body passes when it returns, fails when it raises an
        assertion error, and ends the trial in `error` for any other error, a timeout, and an error
        that the task or a scorer raised. `skip` on the context, or `SkipSignal`, skips the case.

        It raises, and returns, as `SuiteTest.run` does, and the test runs once: a second call gets
        the first result, whatever its body is. An `AssertionError` for a failed case has the
        traceback of the assertion error of its last failing trial, so the runner points at the
        line of the body.
        """
        __tracebackhide__ = True
        if self._once is None:
            self._once = _Once(functools.partial(self._execute, body))
        return await self._once()


class _SuiteBase:
    """What a suite of the definition form and a suite of the test form share: the run, the order
    of the set checks, and the end of the run.
    """

    def __init__(self, name: str, checked: CheckedDefinition, options: RunOptions) -> None:
        self.name = name
        self._start = functools.partial(begin_run, checked, options)
        self._dataset = checked.definition.dataset.cases
        self._needs = required_passes(checked.policy)
        self._token_budget = options.token_budget
        self._run: Run[Any, Any] | None = None
        # The run ends with the `set checks` test, so every case must run before it.
        self._checks_started = False
        # The first test that runs starts the run. Thus a name filter works, and an invalid
        # definition fails the tests that run.
        self._started = _Once(self._start_run)

    async def close(self) -> list[str]:
        """Ends the run, closes the reporters, and returns what fails the suite, one line each.

        Call it once, from a hook that runs after the tests and has no timeout: a reporter may
        upload when it closes. The lines are, in this order:

        - `reporter error: <name>: <message>` for each error that a reporter raised.
        - `run stopped early by <cause>: not every case ran to a verdict`, when `summary.stopped_by`
          is set. The cases that did not run skipped, and no skipped test fails.
        - `no case ran to a verdict`, when no case and no set check ended in `fail` or `error`, the
          run did not stop early, at least one case ran, and no case ended in `pass`, `fail`,
          `xfail` or `xpass`: every case skipped, for example with `ctx.skip` or with a `filter`
          that drops each case. The set checks skip then, so nothing was checked. When the runner
          selected the `set checks` test only, no case ran, and there is no line.
        - Each check that ended in `fail` or `error` when the runner did not run `set checks`.
          A check that its test already reported is not repeated.
        - `set checks are partial: <k> of <n> cases skipped while they ran: ...`, when a set check
          skipped and a case skipped while it ran (`ctx.skip`, `filter`, the token budget). A set
          check over part of the cases is not a pass, and a skipped test does not fail. `n` counts
          the cases that have no `skip` mark and that ran, and `k` the ones of them that skipped. A
          case that did not run at all (the runner dropped its test) does not count: whoever ran
          the tests chose that.
        - `token_budget set but the task reported no usage: call ctx.add_usage`, when the run has a
          `token_budget`, no trial reported a token, and a case ran a trial: the budget counts only
          the tokens that reach `ctx.add_usage`, so it could stop nothing.

        It returns no line when no test ran, or when `start_run` raised: the tests reported that
        error.
        """
        if self._run is None:
            return []
        return _problems(
            await self._run.finish(),
            self._dataset,
            self._token_budget,
            checks_started=self._checks_started,
        )

    async def _start_run(self) -> Run[Any, Any]:
        __tracebackhide__ = True
        self._run = await self._start()
        return self._run

    async def _run_checks(self) -> TestReport:
        __tracebackhide__ = True
        self._checks_started = True
        return _checks_report((await (await self._started()).finish()).checks)


class Suite(_SuiteBase):
    """The tests of one eval, for a runner. `create_suite` makes it: do not call the constructor.

    - `name`: the suite name: the `name` option, or else the eval name.
    - `tests`: one test for each case, in dataset order, and `set checks` after them when the eval
      has set checks.
    """

    def __init__(
        self, name: str, checked: CheckedDefinition, options: RunOptions, concurrency: int | float
    ) -> None:
        super().__init__(name, checked, options)
        self._limit = concurrency
        self._queue = self._dataset
        self._pending: dict[str, asyncio.Task[CaseResult]] = {}
        self._active = 0
        self._next = 0
        self._aborted = False
        tests = [
            SuiteTest(case.id, functools.partial(self._run_case, case)) for case in self._dataset
        ]
        if len(checked.definition.checks) > 0:
            tests.append(SuiteTest(CHECKS_TEST, self._run_checks))
        self.tests: tuple[SuiteTest, ...] = tuple(tests)

    def select(self, names: Sequence[str]) -> None:
        """Supplies the selected test names before the first test. Unselected cases never start."""
        if self._run is None and self._limit != 1:
            by_id = {case.id: case for case in self._dataset}
            self._queue = [by_id[name] for name in names if name in by_id]

    def _look_ahead(self, run: Run[Any, Any]) -> None:
        while self._active < self._limit and self._next < len(self._queue) and not self._aborted:
            case = self._queue[self._next]
            self._next += 1
            self._active += 1
            task = asyncio.create_task(run.run_case(case))
            self._pending[case.id] = task
            task.add_done_callback(self._case_ended)

    def _case_ended(self, task: asyncio.Task[CaseResult]) -> None:
        self._active -= 1
        if task.cancelled() or task.exception() is not None:
            self._cancel_pending()

    def _cancel_pending(self) -> None:
        self._aborted = True
        for task in self._pending.values():
            if not task.done():
                task.cancel()

    async def _run_checks(self) -> TestReport:
        __tracebackhide__ = True
        await asyncio.gather(*self._pending.values(), return_exceptions=True)
        return await super()._run_checks()

    async def close(self) -> list[str]:
        __tracebackhide__ = True
        self._cancel_pending()
        await asyncio.gather(*self._pending.values(), return_exceptions=True)
        return await super().close()

    async def _run_case(self, case: EvalCase[Any, Any]) -> TestReport:
        __tracebackhide__ = True
        run = await self._started()
        if self._checks_started:
            raise RuntimeError(_out_of_order(self.name, case.id))
        if self._limit == 1:
            return _case_report(await run.run_case(case), self._needs)
        self._look_ahead(run)
        task = self._pending.get(case.id)
        if task is None:
            # A sibling raised before this case started. It must not start a paid call.
            return TestReport("skip", "run aborted")
        return _case_report(await task, self._needs)


class EvalSuite(_SuiteBase):
    """The tests of one eval in the test form, for a runner. `create_eval_suite` makes it.

    - `name`: the eval name.
    - `cases`: one `EvalTest` for each case, in the order that `create_eval_suite` got them. The
      runner runs the body of each test with `run(body)`.
    - `checks`: the `SuiteTest` for the set checks, or `None` when the eval has no set checks. The
      runner runs it after all the cases, with `run()`.
    """

    def __init__(
        self, settings: EvalSettings, checked: CheckedDefinition, options: RunOptions
    ) -> None:
        super().__init__(settings.name, checked, options)
        self._settings = settings
        self.cases: tuple[EvalTest, ...] = tuple(
            EvalTest(case.id, functools.partial(self._run_case, case)) for case in self._dataset
        )
        self.checks: SuiteTest | None = (
            SuiteTest(CHECKS_TEST, self._run_checks) if len(checked.definition.checks) > 0 else None
        )

    async def _run_case(self, case: EvalCase[Any, Any], body: Body) -> TestReport:
        __tracebackhide__ = True
        run = await self._started()
        if self._checks_started:
            raise RuntimeError(_out_of_order(self.name, case.id))
        settings = self._settings
        program = BodyProgram(
            case=case,
            body=body,
            task=settings.task,
            task_takes_context=settings.task_takes_context,
            assertion_errors=settings.assertion_errors,
        )
        result = await run.run_case(case, program=program)
        return _case_report(result, self._needs, test_form=True)


def create_suite(  # noqa: PLR0913 - one keyword for each option of `start_run`, and `name`
    definition: EvalDefinition[Any, Any, Any],
    *,
    name: str | None = None,
    reporters: Sequence[Reporter] | None = (),
    trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
    run_timeout_ms: int | None = None,
    max_errors: int | None = None,
    concurrency: int | float | None = 1,
    labels: Mapping[str, str] | None = None,
    config: Mapping[str, Any] | None = None,
    filter: CasePredicate | None = None,
    partial_checks: PartialChecks | None = "skip",
    token_budget: int | None = None,
) -> Suite:
    """Prepares the tests of an eval for a runner: checks the whole eval, starts the run when the
    first test runs, and tells what each test does. The runner adapter declares one test for each
    of `suite.tests`, and a hook that calls `suite.close()` after them.

    The options are those of `start_run`, `name` and `concurrency` (default 1, as in `run_eval`).
    The runner supplies its selected test names before the first test starts look-ahead.
    There is no `signal`: cancelling a test cancels the cases that are in flight.

    - `name`: the suite name. Default: the eval name. Set it when one module runs the same eval
      several times, for example once for each model, so that each suite has its own name in the
      test output.

    It makes every check of `start_run` when you call it, so that a wrong eval or option fails the
    test module at once, with the line of your code in the traceback, and not each of its tests. It
    raises a `TypeError` for a suite name that is not a non-empty string (the `name` option, or
    else the name of the eval), for a part of the wrong kind (a `task` that is not a function,
    `scorers` that are not a list, a scorer without `score`, a set check without `evaluate`, for
    example `rate(...)` without `.at_least(...)`, a case that is not an `EvalCase`), for a dataset
    with no case, for a value of `input`, `expected` or `metadata` that is not JSON, for a `config`
    that is not a dict of JSON values, for a case id that is not a non-empty string or that another
    case has, and, when the eval has set checks, for a case with the id `set checks`. A suite with
    no case has no test that could report the problem, and a runner needs each case id as the name
    of a test. It raises a `ValueError` for a number or a word that is out of range, as `start_run`
    does.
    """
    __tracebackhide__ = True
    if name is not None:
        require_text("name", name)
    limit = resolve_concurrency(concurrency)
    options = resolve_options(
        reporters=reporters,
        trial_timeout_ms=trial_timeout_ms,
        run_timeout_ms=run_timeout_ms,
        max_errors=max_errors,
        labels=labels,
        config=config,
        filter=filter,
        partial_checks=partial_checks,
        token_budget=token_budget,
    )
    checked = check_definition(definition)
    _reject_checks_test_id(checked)
    return Suite(checked.definition.name if name is None else name, checked, options, limit)


@dataclass(frozen=True, slots=True)
class EvalSettings:
    """The options of an eval in the test form, after their checks. `eval_settings` makes it.

    It holds no run and no case, so a runner can keep it as the declaration of an eval, and make a
    new suite from it for each session.
    """

    name: str
    task: Task[Any, Any]
    task_takes_context: bool
    # The policy with every default filled in and every number an `int`.
    policy: TrialPolicy
    checks: tuple[SetCheck, ...]
    options: RunOptions
    assertion_errors: tuple[type[BaseException], ...]


def eval_settings(  # noqa: PLR0913 - one keyword for each option of the eval, as in `describe_eval`
    name: str,
    *,
    task: Task[Any, Any],
    trials: int | None = 1,
    verdict: Verdict | None = "all",
    early_stop: bool | None = True,
    error_retries: int | None = 0,
    checks: Sequence[SetCheck] | None = (),
    reporters: Sequence[Reporter] | None = (),
    trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
    run_timeout_ms: int | None = None,
    max_errors: int | None = None,
    labels: Mapping[str, str] | None = None,
    config: Mapping[str, Any] | None = None,
    filter: CasePredicate | None = None,
    partial_checks: PartialChecks | None = "skip",
    token_budget: int | None = None,
    assertion_errors: tuple[type[BaseException], ...] = (AssertionError,),
) -> EvalSettings:
    """Checks the options of an eval in the test form, as the runner declares the eval.

    The eval has a name, a `task` that each `run(input)` of a test calls (`(input)` or
    `(input, ctx)`, a coroutine function or a plain function), and the options of the definition
    form: the trial policy fields (`trials`, `verdict`, `early_stop` and `error_retries`), `checks`,
    and the options of `create_suite` (`name` is the first argument).
    Each of them may be `None`: that is its default. The eval name is also the id of its dataset.

    - `assertion_errors`: the classes of the errors that mean a body failed, and not that it went
      wrong. An `AssertionError` always counts. A runner adds its own, for example
      `pytest.fail.Exception`.

    It raises a `TypeError` for a name, a task, a set check or an option of the wrong kind, and a
    `ValueError` for a number or a word that is out of range, with the messages of `start_run`.
    The cases come later: `create_eval_suite`.
    """
    __tracebackhide__ = True
    takes_context = check_eval(name, task, checks if checks is not None else ())
    policy = resolve_policy(trials, verdict, early_stop, error_retries)
    options = resolve_options(
        reporters=reporters,
        trial_timeout_ms=trial_timeout_ms,
        run_timeout_ms=run_timeout_ms,
        max_errors=max_errors,
        labels=labels,
        config=config,
        filter=filter,
        partial_checks=partial_checks,
        token_budget=token_budget,
    )
    return EvalSettings(
        name=name,
        task=task,
        task_takes_context=takes_context,
        policy=policy,
        checks=tuple(checks) if checks is not None else (),
        options=options,
        assertion_errors=(
            AssertionError,
            *(e for e in assertion_errors if e is not AssertionError),
        ),
    )


# The scorer that the definition of a test-form eval holds. No trial runs it: the trial makes the
# score `assert@1` itself. The definition needs one scorer, and this one has the name of that score.
@scorer(name=ASSERT_SCORE, version=ASSERT_VERSION)
def _implicit_scorer(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
    raise AssertionError("the implicit scorer is never called")


def create_eval_suite(
    settings: EvalSettings,
    cases: Sequence[tuple[str, CaseMarks]],
    *,
    reporters: Sequence[Reporter] = (),
) -> EvalSuite:
    """Prepares the tests of an eval in the test form, when the runner knows its cases.

    `cases` is one `(case id, CaseMarks)` for each test, in order. The run hashes these ids and
    marks when it starts, and not the bodies. `reporters` get the events after the reporters of
    `settings`.

    It checks the cases when you call it: each id is a non-empty string that no other case has (and
    not `set checks` when the eval has set checks), the tags are a list or tuple of strings, the
    metadata are a dict of JSON values, `skip` and `xfail` are strings, and there is at least one
    case, because an eval with no case must not pass. It raises a `TypeError` for any of them.
    """
    __tracebackhide__ = True
    declared: list[EvalCase[Any, Any]] = []
    for index, (case_id, marks) in enumerate(cases):
        if not isinstance(marks, CaseMarks):
            raise TypeError(f"cases[{index}] must have a CaseMarks, got {marks!r}")
        declared.append(
            EvalCase(
                id=case_id,
                input=None,
                tags=marks.tags,
                metadata=marks.metadata,
                skip=marks.skip,
                xfail=marks.xfail,
            )
        )
    check_marks(declared)
    definition = EvalDefinition(
        name=settings.name,
        dataset=InputlessDataset(cases=declared),
        task=settings.task,
        scorers=[_implicit_scorer],
        trials=settings.policy.trials,
        verdict=settings.policy.verdict,
        early_stop=settings.policy.early_stop,
        error_retries=settings.policy.error_retries,
        checks=settings.checks,
    )
    checked = check_definition(definition)
    _reject_checks_test_id(checked)
    options = resolve_options(
        reporters=[*settings.options.reporters, *reporters],
        trial_timeout_ms=settings.options.trial_timeout_ms,
        run_timeout_ms=settings.options.run_timeout_ms,
        max_errors=settings.options.max_errors,
        labels=settings.options.labels,
        config=settings.options.config,
        filter=settings.options.filter,
        partial_checks=settings.options.partial_checks,
        token_budget=settings.options.token_budget,
    )
    return EvalSuite(settings, checked, options)


def _reject_checks_test_id(checked: CheckedDefinition) -> None:
    """An eval with set checks has a test for them, and a case id must not take its name."""
    __tracebackhide__ = True
    definition = checked.definition
    if len(definition.checks) > 0 and any(
        case.id == CHECKS_TEST for case in definition.dataset.cases
    ):
        raise TypeError(
            f'dataset "{checked.dataset_id}" has a case with id "{CHECKS_TEST}", the name of '
            "the test for the set checks; rename the case"
        )


class _Once(Generic[T]):
    """Runs `function` on the first call. A later call gets the same result, or the same error."""

    def __init__(self, function: Callable[[], Awaitable[T]]) -> None:
        self._function = function
        self._replay: Callable[[], T] | None = None

    async def __call__(self) -> T:
        __tracebackhide__ = True
        if self._replay is None:
            try:
                self._replay = _returns(await self._function())
            except Exception as error:
                self._replay = _raises(error)
        return self._replay()


def _returns(value: T) -> Callable[[], T]:
    return lambda: value


def _raises(error: Exception) -> Callable[[], NoReturn]:
    # A new `raise` adds frames to the traceback of the error. Start again from the first
    # traceback each time, so that the traceback does not grow with each test that gets the error.
    traceback: TracebackType | None = error.__traceback__

    def raise_again() -> NoReturn:
        __tracebackhide__ = True
        raise error.with_traceback(traceback)

    return raise_again


def _problems(
    result: RunResult,
    dataset: Sequence[EvalCase[Any, Any]] = (),
    token_budget: int | None = None,
    *,
    checks_started: bool = True,
) -> list[str]:
    """What fails the suite after its tests: the lines of `close`, in the order that it lists.

    A skipped test does not fail, so without these lines a run that checked nothing, or only some
    of its cases, would look like a pass. A run in which no case ran at all (the runner selected the
    set checks only, with a name filter) is not a problem of the eval, so it has no such line.
    `dataset` holds the cases that the eval declares, for the `skip` marks, and `token_budget` is
    the option of the run.
    """
    lines = [f"reporter error: {error.name}: {error.message}" for error in result.reporter_errors]
    summary = result.summary
    if summary.stopped_by is not None:
        lines.append(f"run stopped early by {summary.stopped_by}: not every case ran to a verdict")
    failed = (
        summary.cases["fail"]
        + summary.cases["error"]
        + summary.checks["fail"]
        + summary.checks["error"]
    )
    ran = sum(summary.cases.values())
    verdicts = sum(summary.cases[outcome] for outcome in _VERDICTS)
    if failed == 0 and summary.stopped_by is None and ran > 0 and verdicts == 0:
        lines.append(_NO_VERDICT)
    if not checks_started:
        lines.extend(
            _check_line(check) for check in result.checks if check.outcome in ("fail", "error")
        )
    lines.extend(_partial_lines(result, dataset))
    if token_budget is not None and _reported_no_usage(summary):
        lines.append(_NO_USAGE)
    return lines


def _partial_lines(result: RunResult, dataset: Sequence[EvalCase[Any, Any]]) -> list[str]:
    """The line for set checks that are partial because a case skipped while it ran, or none.

    A set check that skipped, and a case that skipped, are no problem alone: a name filter of the
    runner drops cases on purpose, and a check that skips over them says so. A case that started
    and then skipped (`ctx.skip`, `filter`, the token budget) is no choice of the person who ran
    the tests, so a set check over part of the cases must not pass. Cases with a `skip` mark never
    count.
    """
    if not any(check.outcome == "skip" for check in result.checks):
        return []
    results = {case.case_id: case for case in result.cases}
    counted = [results[case.id] for case in dataset if case.skip is None and case.id in results]
    skipped = [case for case in counted if case.outcome == "skip"]
    if not skipped:
        return []
    names = [
        f'"{case.case_id}" ({case.reason})' if case.reason else f'"{case.case_id}"'
        for case in skipped
    ]
    return [
        f"set checks are partial: {len(skipped)} of {len(counted)} cases skipped while they ran: "
        f"{named_cases(names)}. A set check over part of the cases is not a pass. "
        "Make the cases run, or mark them `skip` in the dataset."
    ]


def _reported_no_usage(summary: RunSummary) -> bool:
    """True when a case ran a trial, and no trial reported a token."""
    ran_a_trial = any(summary.cases[outcome] for outcome in summary.cases if outcome != "skip")
    return ran_a_trial and summary.usage.input_tokens + summary.usage.output_tokens == 0


def named_cases(names: Sequence[str]) -> str:
    """The first names, joined by `, `, and how many more there are: `a, b, c and 2 more`."""
    listed = ", ".join(names[:_LISTED_CASES])
    more = len(names) - _LISTED_CASES
    return listed if more <= 0 else f"{listed} and {more} more"


def _out_of_order(suite: str, case_id: str) -> str:
    """A random or a changed order can run `set checks`, which ends the run, before a case."""
    return (
        f'{suite} > {case_id} ran after "{CHECKS_TEST}", which ends the run. '
        "The tests of an eval must run in order: do not randomize or reorder them."
    )


def _case_report(result: CaseResult, needs: int, *, test_form: bool = False) -> TestReport:
    """What the test of a case does with its result.

    A case that failed or ended in `error` makes the test raise. An `error` always fails: an
    infrastructure problem must not look like a pass or a skip. It is an `InfrastructureError` when
    the task, a scorer or the body raised an infrastructure error, and an error of the class that
    core raised when the call was wrong (`misuse`). `needs` is the number of passes that the
    verdict needs, for the message. `test_form` says that the trials ran a body.
    """
    __tracebackhide__ = True
    reason = result.reason if result.reason is not None else result.outcome
    match result.outcome:
        case "pass":
            return TestReport("pass")
        case "xpass":
            return TestReport("pass", warning=reason)
        case "fail":
            if test_form:
                _raise_body_failure(result, needs)
            # The error that the task raised, when that is why the trial failed: a runner shows its
            # traceback as the cause, with the frames of the task.
            raise AssertionError(_failed_message(result, needs)) from _last_failed_exception(
                result.trials
            )
        case "error":
            message = _errored_message(result, reason, needs)
            last = _exception_of_the_last_trial(result.trials)
            if last is not None and is_misuse(last):
                raise _misuse_error(last, message) from last.__cause__
            raise InfrastructureError(message) from last
        case "xfail":
            return TestReport("skip", f"xfail: {reason}")
        case "skip":
            return TestReport("skip", reason)


def _checks_report(checks: Sequence[CheckResult]) -> TestReport:
    """What the test of the set checks does with their results.

    It raises when a check failed or errored, and skips when every check skipped. When only some
    checks skipped (some of their cases did not run), it passes with a warning that lists them.
    """
    __tracebackhide__ = True
    failed = [check for check in checks if check.outcome in ("fail", "error")]
    if failed:
        head = f"{len(failed)} of {len(checks)} set checks failed"
        raise AssertionError("\n".join([head, *map(_check_line, checks)]))
    skipped = [check for check in checks if check.outcome == "skip"]
    if not skipped:
        return TestReport("pass")
    lines = "; ".join(map(_check_line, skipped))
    if len(skipped) == len(checks):
        return TestReport("skip", lines)
    return TestReport("pass", warning=lines)


def _check_line(check: CheckResult) -> str:
    reason = f" — {check.reason}" if check.reason else ""
    return f"{_CHECK_MARKS[check.outcome]} {check.name}: {check.outcome}{reason}"


def _counts(result: CaseResult, needs: int) -> str:
    return trial_counts(result.passes, result.failures, result.errors, needs)


def _score_text(score: Score) -> str:
    """`<name>: <reason>` of a score, or `<name>: value <v>` when it has no reason."""
    detail = score.reason if score.reason is not None else f"value {js_number(score.value)}"
    return f"{score.name}: {detail}"


def _failed_message(result: CaseResult, needs: int) -> str:
    """The trial counts, the reason of the last failing trial, then each trial's failures.

    The reason is the failing score, or else the error that the task raised. Each failing score and
    each error of each trial has a line of its own.
    """
    head = _counts(result, needs)
    last = next((trial for trial in reversed(result.trials) if trial.outcome == "fail"), None)
    failed = next((score for score in last.scores if not score.passed), None) if last else None
    if failed is not None:
        head = f"{head}; {_score_text(failed)}"
    elif last is not None and last.error is not None:
        head = f"{head}; {last.error.name}: {last.error.message}"
    lines: list[str] = []
    for trial in result.trials:
        lines.extend(
            f"trial {trial.trial}: {_score_text(score)}"
            for score in trial.scores
            if not score.passed
        )
        if trial.error is not None:
            lines.append(f"trial {trial.trial}: {trial.error.name}: {trial.error.message}")
    return "\n".join([head, *(f"  {line}" for line in lines)])


def _trial_message(trial: TrialResult) -> str:
    """Why a trial of the test form failed: the message of its assertion error, or a score.

    A body that fails records the message of its error as the reason of the score `assert@1`. A
    body that caught the failure of a `score` call and returned has the failing score of that call.
    """
    implicit = next(
        (s for s in trial.scores if s.name == ASSERT_SCORE and not s.passed and s.reason), None
    )
    if implicit is not None and implicit.reason is not None:
        return implicit.reason
    score = next((score for score in trial.scores if not score.passed), None)
    return _score_text(score) if score is not None else ""


def _first_line(text: str) -> str:
    lines = text.splitlines()
    return lines[0] if lines else ""


def _raise_body_failure(result: CaseResult, needs: int) -> NoReturn:
    """Raises the failure of a case of the test form: an `AssertionError` that points at the body.

    The message has the trial counts and the verdict, the message of the last failing trial, and a
    line for each other trial that did not pass. The error has the traceback of the assertion error
    of the last failing trial, so that the runner shows the line of the body that failed.
    """
    __tracebackhide__ = True
    last = next((trial for trial in reversed(result.trials) if trial.outcome == "fail"), None)
    original = last.exception if last is not None else None
    if last is None or original is None:
        # The body returned, and a score that it caught did not pass: no line of the body failed.
        raise AssertionError(_failed_message(result, needs))
    lines: list[str] = []
    for trial in result.trials:
        if trial is last:
            continue
        if trial.outcome == "fail":
            text = _trial_message(trial)
        elif trial.error is not None:
            text = f"{trial.error.name}: {trial.error.message}"
        else:
            continue
        lines.append(f"trial {trial.trial}: {_first_line(text)}")
    head = f"{_counts(result, needs)}; {_trial_message(last)}"
    error = AssertionError("\n".join([head, *(f"  {line}" for line in lines)]))
    raise error.with_traceback(original.__traceback__) from original.__cause__


def _exception_of_the_last_trial(trials: Sequence[TrialResult]) -> BaseException | None:
    """The exception of the last trial, when that trial ended in `error` and the run kept it.

    An earlier error that a later trial superseded is not the reason of the case, so it is not the
    cause of the test error either.
    """
    last = trials[-1] if trials else None
    return last.exception if last is not None and last.outcome == "error" else None


def _last_failed_exception(trials: Sequence[TrialResult]) -> BaseException | None:
    """The exception of the last trial that failed because the task raised it, if any."""
    last = next((trial for trial in reversed(trials) if trial.outcome == "fail"), None)
    return last.exception if last is not None else None


def _misuse_error(original: BaseException, message: str) -> BaseException:
    """The test error for a case that ended in `error` because a call was wrong.

    It has the class of the error that core raised (a `TypeError`), the one-line message of an
    errored case, and the traceback of that error, so that the runner points at the line of the
    body that made the call. It carries the brand too: it is not an `InfrastructureError`.
    """
    try:
        error = type(original)(message)
    except Exception:
        error = TypeError(message)
    return misuse(error).with_traceback(original.__traceback__)


def _errored_message(result: CaseResult, reason: str, needs: int) -> str:
    """One line: the trial counts, then the case reason.

    The traceback of the error is not in the message. It is the `__cause__` of the error that the
    test raises, so a runner shows it once, with the frames of the task.
    """
    return f"{_counts(result, needs)}; {reason}"
