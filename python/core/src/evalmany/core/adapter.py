"""The part of a runner adapter that does not depend on the runner.

`evalmany.pytest` uses it, and so can an adapter for another test runner. `create_suite` turns an
eval into the tests that the runner declares, and into the call that ends the run. This module is
the twin of `@evalmany/core/adapter` in TypeScript.

```python
suite = create_suite(definition, reporters=[jsonl_file(dir="eval-results")])
for test in suite.tests:  # the runner declares one test for each of them
    report = await test.run()  # raises when the test fails
    ...  # skip the test for `report.status == "skip"`, show `report.warning` if there is one
problems = await suite.close()  # a hook after the tests; core bounds each reporter's close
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
from collections.abc import Awaitable, Callable, Collection, Mapping, Sequence
from dataclasses import dataclass, replace
from types import TracebackType
from typing import Any, Generic, NoReturn, TypeVar

from evalmany.core._definitions import (
    CasePredicate,
    EvalCase,
    EvalDefinition,
    InputlessDataset,
    Metadata,
    PartialChecks,
    SetCheck,
    Task,
    Verdict,
)
from evalmany.core._errors import SuiteEnded, misuse
from evalmany.core._events import Reporter, RunnerTest
from evalmany.core._jsontext import describe_value
from evalmany.core._logs import LOG_ATTACHMENT, format_logs, is_log_entry
from evalmany.core._policy import TrialPolicy, required_passes, resolve_policy
from evalmany.core._redaction import Redact, RunRedaction
from evalmany.core._report import (
    TestReport,
    case_report,
    checks_report,
    named_cases,
    problems,
    trial_counts,
)
from evalmany.core._results import CaseResult
from evalmany.core._run import Run, begin_run, start_run
from evalmany.core._sampling import SampleOptions
from evalmany.core._testform import (
    Body,
    BodyProgram,
    CaseMarks,
    EvalTestContext,
)
from evalmany.core._trial import CaseProgram, RunnerExit
from evalmany.core._util import error_message, require_real_timers
from evalmany.core._validate import (
    DEFAULT_TRIAL_TIMEOUT_MS,
    CheckedDefinition,
    RunOptions,
    check_case_marks,
    check_cases,
    check_definition,
    check_eval,
    check_reporters,
    register_dataset,
    require_fixed_trials,
    require_text,
    resolve_concurrency,
    resolve_options,
    snapshot_config,
    snapshot_labels,
    snapshot_sample,
)

__all__ = [
    "CHECKS_TEST",
    "DEFAULT_TRIAL_TIMEOUT_MS",
    "LOG_ATTACHMENT",
    "Body",
    "CaseMarks",
    "EvalSettings",
    "EvalSuite",
    "EvalTest",
    "EvalTestContext",
    "Metadata",
    "Run",
    "RunnerTest",
    "Suite",
    "SuiteTest",
    "TestReport",
    "TrialPolicy",
    "check_case_marks",
    "create_eval_suite",
    "create_suite",
    "eval_settings",
    "format_logs",
    "is_log_entry",
    "misuse",
    "named_cases",
    "resolve_policy",
    "start_run",
    "trial_counts",
]

T = TypeVar("T")

# The name of the last test of a suite, the one for the set checks.
CHECKS_TEST = "set checks"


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
        `score_from_thread` there). A returned body passes; ordinary exceptions fail, and
        infrastructure errors, timeouts and misuse end the trial in `error`. `skip` on the
        context, or `SkipSignal`, skips the case.

        It raises, and returns, as `SuiteTest.run` does, and the test runs once: a second call gets
        the first result, whatever its body is. An `AssertionError` for a failed case has the
        cause from its last failing trial, so the runner points at the line of the body.
        """
        __tracebackhide__ = True
        if self._once is None:
            self._once = _Once(functools.partial(self._execute, body))
        return await self._once()


class _ChecksTest(SuiteTest):
    def __init__(self, suite: _SuiteBase) -> None:
        super().__init__(CHECKS_TEST, suite._run_checks)
        self._suite = suite

    async def run(self) -> TestReport:
        __tracebackhide__ = True
        try:
            return await super().run()
        except AssertionError as error:
            # The cached task can finish before a cancelled test receives its failure.
            suite = self._suite
            if error is suite._check_failure and not suite._checks_reported:
                if suite._closed:
                    return TestReport("skip", "run aborted")
                suite._checks_reported = True
            raise


class _SuiteBase:
    """What a suite of the definition form and a suite of the test form share: the run, the order
    of the set checks, and the end of the run.
    """

    def __init__(self, name: str, checked: CheckedDefinition, options: RunOptions) -> None:
        self.name = name
        self._checked = checked
        self._options = options
        self._start = functools.partial(begin_run, checked, options, in_suite=True)
        self._test_targets: dict[str, RunnerTest] | None = None
        self._dataset = checked.selected
        self._queue: Sequence[EvalCase[Any, Any]] = self._dataset
        self._needs = required_passes(checked.policy)
        self._token_budget = options.token_budget
        self._run: Run[Any, Any] | None = None
        # The run ends with the `set checks` test, so every case must run before it.
        self._checks_started = False
        self._checks_reported = False
        self._check_failure: AssertionError | None = None
        # The first test that runs starts the run. Thus a name filter works, and an invalid
        # definition fails the tests that run.
        self._started = _Once(self._start_run)
        self._active_cases: set[asyncio.Task[CaseResult]] = set()
        self._closed = False

    def diagnostic_labels(self) -> Mapping[str, str]:
        """The labels for an adapter's collection diagnostic, not for suite identity."""
        options = self._options
        if options.redact is None:
            return options.labels
        record: dict[str, Any] = {"type": "RunStarted", "labels": options.labels}
        if options.config is not None:
            record["config"] = options.config[0]
        labels: dict[str, str] = RunRedaction(options.redact).record(record)["labels"]
        return labels

    def set_test_targets(self, targets: Mapping[str, RunnerTest]) -> None:
        """Record runner-provided selectors by case id. Call before the first test."""
        self._test_targets = {case: target.copy() for case, target in targets.items()}

    @property
    def unskipped_case_ids(self) -> tuple[str, ...]:
        """The case IDs without a declared skip mark, in dataset order."""
        return tuple(case.id for case in self._dataset if case.skip is None)

    def select(self, names: Sequence[str]) -> None:
        """Supplies the selected test names before the first test. Unselected cases never start."""
        if self._run is None:
            by_id = self._checked.selected_by_id
            self._queue = [by_id[name] for name in names if name in by_id]

    async def close(
        self, *, interrupted: bool = False, owned: Collection[str] | None = None
    ) -> list[str]:
        """Ends the run, closes the reporters, and returns what fails the suite, one line each.

        Pass `interrupted=True` if the runner was interrupted. A selected case left unfinished
        stops the run by `signal`. Closing alone does not count as an interruption.
        `owned` limits the selection to case IDs assigned to this session, excluding runner skips.
        By default all selected cases count. A case the run started always counts.

        Call it once, from a hook that runs after the tests. Each reporter has at most the greater
        of the trial timeout and 120 seconds to deliver its events and close. The lines are, in
        this order:

        - `reporter error: <name>: <message>` for each error that a reporter raised.
        - `run error (<class>): <message>`, when `summary.error` is set: a `redact` hook failed.
        - `run stopped early by <cause>: not every case ran to a verdict`, when `summary.stopped_by`
          is set. The cases that did not run skipped, and no skipped test fails.
        - `no case ran to a verdict`, when no case and no set check ended in `fail` or `error`, the
          run did not stop early, at least one case ran, and no case ended in `pass`, `fail`,
          `xfail` or `xpass`: every case skipped, for example with `ctx.skip` or with a `filter`
          that drops each case. The set checks skip then, so nothing was checked. When the runner
          selected the `set checks` test only, no case ran, and there is no line.
        - Each check that ended in `fail` or `error` unless its test reported the failure.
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
        self._closed = True
        active = tuple(self._active_cases)
        reason = SuiteEnded("the suite ended") if active else None
        for task in active:
            # A second cancellation during trial cleanup would replace the caller's reason.
            if not task.cancelling():
                task.cancel(reason)
        await asyncio.gather(*active, return_exceptions=True)
        # An initializing test owns a run before `_start_run` has assigned `_run`.
        starting = self._started._pending
        if starting is not None:
            await asyncio.gather(asyncio.shield(starting), return_exceptions=True)
        if self._run is None:
            return []
        if interrupted and any(
            case.skip is None
            and case.id not in self._run._results
            and (owned is None or case.id in owned or case.id in self._run._started_ids)
            for case in self._queue
        ):
            self._run._stop("signal")
        return problems(
            await self._run._finish_reported(),
            self._token_budget,
            coverage=self._run._coverage,
            checks_reported=self._checks_reported,
        )

    async def partial_cases(self) -> tuple[list[str], list[str]]:
        """Covered and missing ids of genuinely partial skipped checks, in dataset order."""
        if self._run is None:
            return [], []
        await self._run._finish_once()
        return list(self._run._coverage.covered), list(self._run._coverage.missing)

    async def _start_run(self) -> Run[Any, Any]:
        __tracebackhide__ = True
        self._run = await self._start(test_targets=self._test_targets)
        if self._closed:
            await self._run._finish_once()
        return self._run

    def _case_task(
        self, run: Run[Any, Any], case: EvalCase[Any, Any], program: CaseProgram | None = None
    ) -> asyncio.Task[CaseResult]:
        task = asyncio.create_task(run._run_reported_case(case, program=program))
        self._active_cases.add(task)
        task.add_done_callback(self._active_cases.discard)
        return task

    async def _run_checks(self) -> TestReport:
        __tracebackhide__ = True
        if self._closed:
            return TestReport("skip", "run aborted")
        run = await self._started()
        if self._closed:
            return TestReport("skip", "run aborted")
        self._checks_started = True
        checks = (await run._finish_reported()).checks
        try:
            return checks_report(checks)
        except AssertionError as error:
            self._check_failure = error
            raise


@dataclass(slots=True)
class _ScheduledCase:
    task: asyncio.Task[CaseResult | None]
    failure: BaseException | None = None
    reported: bool = False


class _CaseTest(SuiteTest):
    def __init__(self, suite: Suite, case: EvalCase[Any, Any]) -> None:
        super().__init__(case.id, functools.partial(suite._run_case, case))
        self._suite = suite

    async def run(self) -> TestReport:
        __tracebackhide__ = True
        try:
            return await super().run()
        except BaseException as error:
            # The cached task can finish before a cancelled test receives its failure.
            entry = self._suite._pending.get(self.name)
            if entry is not None and entry.failure is error and not entry.reported:
                if self._suite._closed and isinstance(error, Exception):
                    return TestReport("skip", "run aborted")
                entry.reported = True
            raise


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
        self._slots = asyncio.Semaphore(int(min(concurrency, len(self._dataset))))
        self._pending: dict[str, _ScheduledCase] = {}
        self._scheduled = 0
        self._next = 0
        self._aborted = False
        tests: list[SuiteTest] = [_CaseTest(self, case) for case in self._dataset]
        if checked.checks:
            tests.append(_ChecksTest(self))
        self.tests: tuple[SuiteTest, ...] = tuple(tests)

    def new_session(self, reporter: Reporter, *, serial: bool = False) -> Suite:
        """Makes a fresh suite from the same declaration and appends a reporter.

        `serial=True` disables look-ahead; the default preserves the declared concurrency.

        An invalid reporter raises before the new suite starts.
        """
        options = _with_reporters(self._options, (reporter,))
        return Suite(self.name, self._checked, options, 1 if serial else self._limit)

    def _look_ahead(self, run: Run[Any, Any], requested: str) -> None:
        while self._scheduled < self._limit and self._next < len(self._queue):
            case = self._queue[self._next]
            if case.id in self._pending:
                self._next += 1
                continue
            # Keep the last free slot for the runner's request if it is outside the window.
            if (
                self._scheduled + 1 == self._limit
                and case.id != requested
                and requested not in self._pending
            ):
                break
            self._next += 1
            self._schedule(run, case)

    def _schedule(self, run: Run[Any, Any], case: EvalCase[Any, Any]) -> _ScheduledCase:
        self._scheduled += 1
        task = asyncio.create_task(self._run_with_slot(run, case))
        entry = self._pending[case.id] = _ScheduledCase(task)
        task.add_done_callback(self._case_ended)
        return entry

    def _case_ended(self, task: asyncio.Task[CaseResult | None]) -> None:
        self._scheduled -= 1
        if not task.cancelled():
            task.exception()  # The runner may not await a look-ahead failure until later.

    async def _run_with_slot(
        self, run: Run[Any, Any], case: EvalCase[Any, Any]
    ) -> CaseResult | None:
        async with self._slots:
            if self._aborted:
                return None
            task = asyncio.current_task()
            assert task is not None
            self._active_cases.add(task)
            try:
                return await run._run_reported_case(case)
            except BaseException:
                if self._limit != 1 and not self._aborted:
                    self._cancel_pending()
                raise
            finally:
                self._active_cases.discard(task)

    def _cancel_pending(self) -> None:
        self._aborted = True
        current = asyncio.current_task()
        for task in self._active_cases:
            if task is not current:
                task.cancel()

    async def _run_checks(self) -> TestReport:
        __tracebackhide__ = True
        self._checks_started = True
        await asyncio.gather(
            *(entry.task for entry in self._pending.values()), return_exceptions=True
        )
        return await super()._run_checks()

    async def close(
        self, *, interrupted: bool = False, owned: Collection[str] | None = None
    ) -> list[str]:
        """Reports unreported look-ahead failures and close problems.

        Pass `interrupted=True` if the runner was interrupted before all selected cases finished.
        `owned` limits unstarted cases to the IDs assigned to this session and not skipped.
        """
        __tracebackhide__ = True
        self._aborted = True
        lines = await super().close(interrupted=interrupted, owned=owned)
        await asyncio.gather(
            *(entry.task for entry in self._pending.values()), return_exceptions=True
        )
        unreported: list[str] = []
        for case_id, entry in self._pending.items():
            if entry.reported or entry.task.cancelled():
                continue
            try:
                result = entry.task.result()
                if result is not None and result.outcome in ("fail", "error"):
                    case_report(result, self._needs)
            except Exception as error:
                unreported.append(f"{case_id}: {error_message(error)}")
        return unreported + lines

    async def _run_case(self, case: EvalCase[Any, Any]) -> TestReport:
        __tracebackhide__ = True
        if self._closed:
            return TestReport("skip", "run aborted")
        run = await self._started()
        if self._closed:
            return TestReport("skip", "run aborted")
        if self._checks_started:
            raise RuntimeError(_out_of_order(self.name, case.id))
        if not self._aborted and self._limit != 1:
            self._look_ahead(run, case.id)
        entry = self._pending.get(case.id)
        if entry is None:
            if self._aborted:
                return TestReport("skip", "run aborted")
            entry = self._schedule(run, case)
        try:
            result = await entry.task
            if result is None:
                return TestReport("skip", "run aborted")
            return case_report(result, self._needs)
        except BaseException as error:
            entry.failure = error
            if not self._aborted and entry.task.cancelled():
                run._stop("signal")
                if self._limit != 1:
                    self._cancel_pending()
            raise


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
        self.checks: SuiteTest | None = _ChecksTest(self) if checked.checks else None

    def new_session(self, reporter: Reporter) -> EvalSuite:
        """Makes a fresh test-form suite from the same registration and appends a reporter."""
        __tracebackhide__ = True
        return EvalSuite(self._settings, self._checked, _with_reporters(self._options, (reporter,)))

    async def _run_case(self, case: EvalCase[Any, Any], body: Body) -> TestReport:
        __tracebackhide__ = True
        if self._closed:
            return TestReport("skip", "run aborted")
        run = await self._started()
        if self._closed:
            return TestReport("skip", "run aborted")
        if self._checks_started:
            raise RuntimeError(_out_of_order(self.name, case.id))
        settings = self._settings
        program = BodyProgram(
            case=case,
            body=body,
            task=settings.task,
            task_takes_context=settings.task_takes_context,
            assertion_errors=settings.assertion_errors,
            exit_errors=settings.exit_errors,
        )
        try:
            result = await self._case_task(run, case, program)
        except RunnerExit as request:
            raise request.error from None
        return case_report(result, self._needs, test_form=True)


def create_suite(  # noqa: PLR0913 - one keyword for each option of `start_run`, and `name`
    definition: EvalDefinition[Any, Any, Any],
    policy_defaults: TrialPolicy | None = None,
    *,
    name: str | None = None,
    reporters: Sequence[Reporter] | None = (),
    redact: Redact | None = None,
    trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
    run_timeout_ms: int | None = None,
    max_errors: int | None = None,
    concurrency: int | float | None = 1,
    labels: Mapping[str, str] | None = None,
    config: Mapping[str, Any] | None = None,
    filter: CasePredicate | None = None,
    sample: SampleOptions | None = None,
    partial_checks: PartialChecks | None = "skip",
    token_budget: int | None = None,
) -> Suite:
    """Prepares the tests of an eval for a runner: checks the whole eval, starts the run when the
    first test runs, and tells what each test does. The runner adapter declares one test for each
    of `suite.tests`, and a hook that calls `suite.close()` after them.

    The options are those of `start_run`, `name` and `concurrency` (default 1, as in `run_eval`).
    With `sample`, `suite.tests` has a test for each kept case and none for the others.
    The runner supplies its selected test names before the first test starts look-ahead.
    There is no `signal`: cancelling a test cancels the cases that are in flight.
    Pass `policy_defaults` from `resolve_policy` to fill missing definition policy fields.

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
        redact=redact,
        trial_timeout_ms=trial_timeout_ms,
        run_timeout_ms=run_timeout_ms,
        max_errors=max_errors,
        labels=labels,
        config=config,
        filter=filter,
        sample=sample,
        partial_checks=partial_checks,
        token_budget=token_budget,
    )
    checked = check_definition(definition, policy_defaults=policy_defaults, sample=options.sample)
    _reject_checks_test_id(checked)
    return Suite(checked.name if name is None else name, checked, options, limit)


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
    exit_errors: tuple[type[BaseException], ...] = ()


def eval_settings(  # noqa: PLR0913 - one keyword for each option of the eval, as in `describe_eval`
    name: str,
    policy_defaults: TrialPolicy | None = None,
    *,
    task: Task[Any, Any],
    trials: int | None = None,
    verdict: Verdict | None = None,
    early_stop: bool | None = None,
    error_retries: int | None = None,
    checks: Sequence[SetCheck] | None = (),
    reporters: Sequence[Reporter] | None = (),
    redact: Redact | None = None,
    trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
    run_timeout_ms: int | None = None,
    max_errors: int | None = None,
    labels: Mapping[str, str] | None = None,
    config: Mapping[str, Any] | None = None,
    filter: CasePredicate | None = None,
    sample: SampleOptions | None = None,
    partial_checks: PartialChecks | None = "skip",
    token_budget: int | None = None,
    assertion_errors: tuple[type[BaseException], ...] | list[type[BaseException]] | None = (
        AssertionError,
    ),
    exit_errors: tuple[type[BaseException], ...] = (),
) -> EvalSettings:
    """Checks the options of an eval in the test form, as the runner declares the eval.

    The eval has a name, a `task` that each `run(input)` of a test calls (`(input)` or
    `(input, ctx)`, a coroutine function or a plain function), and the options of the definition
    form: the trial policy fields (`trials`, `verdict`, `early_stop` and `error_retries`), `checks`,
    and the options of `create_suite` (`name` is the first argument).
    Each may be `None`: use `policy_defaults`, or the built-in defaults for the policy fields.
    The eval name is also the id of its dataset.

    - `assertion_errors`: a tuple or list of exception classes that mean a body failed.
      An `AssertionError` always counts; `None` uses that default. A runner adds its own,
      for example `pytest.fail.Exception`.
    - `exit_errors`: exception classes that propagate to the runner instead of producing a verdict.

    It raises a `TypeError` for a name, a task, a set check or an option of the wrong kind, and a
    `ValueError` for a number or a word that is out of range, with the messages of `start_run`.
    The cases come later: `create_eval_suite`.
    """
    __tracebackhide__ = True
    takes_context, registered_checks = check_eval(name, task, checks if checks is not None else ())
    policy = resolve_policy(trials, verdict, early_stop, error_retries, policy_defaults)
    require_fixed_trials(registered_checks, policy)
    options = resolve_options(
        reporters=reporters,
        redact=redact,
        trial_timeout_ms=trial_timeout_ms,
        run_timeout_ms=run_timeout_ms,
        max_errors=max_errors,
        labels=labels,
        config=config,
        filter=filter,
        sample=sample,
        partial_checks=partial_checks,
        token_budget=token_budget,
    )
    return EvalSettings(
        name=name,
        task=task,
        task_takes_context=takes_context,
        policy=policy,
        checks=registered_checks,
        options=options,
        assertion_errors=_assertion_errors(assertion_errors),
        exit_errors=_exception_types("exit_errors", exit_errors),
    )


def _assertion_errors(value: object) -> tuple[type[BaseException], ...]:
    errors = () if value is None else _exception_types("assertion_errors", value)
    return (AssertionError, *(item for item in errors if item is not AssertionError))


def _exception_types(name: str, value: object) -> tuple[type[BaseException], ...]:
    """Validate error classes before any body can reach isinstance with them."""
    __tracebackhide__ = True
    if not isinstance(value, tuple | list) or not all(
        isinstance(item, type) and issubclass(item, BaseException) for item in value
    ):
        raise TypeError(
            f"{name} must be a tuple or list of exception classes, got {describe_value(value)}"
        )
    return tuple(value)


def create_eval_suite(
    settings: EvalSettings,
    cases: Sequence[tuple[str, CaseMarks]],
    *,
    reporters: Sequence[Reporter] | None = (),
    case_paths: Sequence[str] | None = None,
) -> EvalSuite:
    """Prepares the tests of an eval in the test form, when the runner knows its cases.

    `cases` is one `(case id, CaseMarks)` for each test, in order. This call hashes those ids
    and marks, not the bodies. `case_paths`, when given, names each row in collection errors.
    The registration owns the config, its hash and the labels. A sequence of `reporters` gets
    the events after the reporters of `settings`; `None` adds none.

    It checks the cases when you call it: each id is a non-empty string that no other case has (and
    not `set checks` when the eval has set checks), the tags are a list or tuple of strings, the
    metadata map strings to strings, finite numbers or booleans, `skip` and `xfail` are strings,
    and there is at least one case, because an eval with no case must not pass. It raises a
    `TypeError` for any of them.
    """
    __tracebackhide__ = True
    if case_paths is not None and (
        not isinstance(case_paths, Sequence)
        or isinstance(case_paths, str | bytes | bytearray)
        or len(case_paths) != len(cases)
        or any(not isinstance(path, str) or not path for path in case_paths)
    ):
        raise TypeError(
            "case_paths must give one non-empty string for each case, "
            f"got {describe_value(case_paths)}"
        )
    declared: list[EvalCase[Any, Any]] = []
    for index, (case_id, marks) in enumerate(cases):
        if not isinstance(marks, CaseMarks):
            path = case_paths[index] if case_paths is not None else f"cases[{index}]"
            raise TypeError(f"{path} must have a CaseMarks, got {marks!r}")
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
    options = settings.options
    sample = snapshot_sample(options.sample)
    dataset = InputlessDataset(cases=declared)
    registration = register_dataset(settings.name, dataset, case_paths)
    # The trials of the test form make the scores themselves, so the eval has no scorers.
    checked = check_cases(
        settings.name,
        settings.task,
        settings.task_takes_context,
        (),
        settings.checks,
        settings.policy,
        dataset,
        registration,
        case_paths=case_paths,
        sample=sample,
    )
    _reject_checks_test_id(checked, case_paths)
    require_real_timers()
    config = options.config
    options = replace(
        options,
        config=snapshot_config(None if config is None else config[0]),
        labels=snapshot_labels(options.labels),
        sample=sample,
    )
    return EvalSuite(settings, checked, _with_reporters(options, reporters))


def _with_reporters(options: RunOptions, reporters: Sequence[Reporter] | None) -> RunOptions:
    __tracebackhide__ = True
    appended = check_reporters(reporters, offset=len(options.reporters))
    if not appended:
        return options
    return replace(options, reporters=(*options.reporters, *appended))


def _reject_checks_test_id(
    checked: CheckedDefinition, case_paths: Sequence[str] | None = None
) -> None:
    """An eval with set checks has a test for them, and a case id must not take its name."""
    __tracebackhide__ = True
    if checked.checks and any(case.id == CHECKS_TEST for case in checked.cases):
        path = ""
        if case_paths is not None:
            index = next(i for i, case in enumerate(checked.cases) if case.id == CHECKS_TEST)
            path = f"{case_paths[index]}: "
        raise TypeError(
            f'{path}dataset "{checked.dataset_id}" has a case with id "{CHECKS_TEST}", the name of '
            "the test for the set checks; rename the case"
        )


class _Once(Generic[T]):
    """Runs `function` on the first call. A later call gets the same result, or the same error."""

    def __init__(self, function: Callable[[], Awaitable[T]]) -> None:
        self._function = function
        self._replay: Callable[[], T] | None = None
        self._pending: asyncio.Future[T] | None = None

    async def __call__(self) -> T:
        __tracebackhide__ = True
        if self._replay is None:
            if self._pending is None:
                self._pending = asyncio.ensure_future(self._function())
            try:
                self._replay = _returns(await self._pending)
            except Exception as error:
                if self._replay is None:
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


def _out_of_order(suite: str, case_id: str) -> str:
    """A random or a changed order can run `set checks`, which ends the run, before a case."""
    return (
        f'{suite} > {case_id} ran after "{CHECKS_TEST}", which ends the run. '
        "The tests of an eval must run in order: do not randomize or reorder them."
    )
