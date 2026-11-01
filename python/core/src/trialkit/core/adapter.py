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

All the tests and `close` of a suite must run on one event loop.
"""

from __future__ import annotations

import functools
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from types import TracebackType
from typing import Any, Generic, Literal, NoReturn, TypeVar

from trialkit.core.definitions import CasePredicate, EvalCase, EvalDefinition
from trialkit.core.errors import InfrastructureError
from trialkit.core.events import Reporter
from trialkit.core.results import CaseResult, CheckOutcome, CheckResult, RunResult, TrialResult
from trialkit.core.run import (
    DEFAULT_TRIAL_TIMEOUT_MS,
    PartialChecks,
    Run,
    require_text,
    start_run,
    validate_options,
)
from trialkit.core.util import js_number

__all__ = [
    "CHECKS_TEST",
    "DEFAULT_TRIAL_TIMEOUT_MS",
    "Suite",
    "SuiteTest",
    "TestReport",
    "create_suite",
]

T = TypeVar("T")

# The name of the last test of a suite, the one for the set checks.
CHECKS_TEST = "set checks"

_CHECK_MARKS: dict[CheckOutcome, str] = {"pass": "✓", "fail": "✗", "error": "!", "skip": "-"}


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


class SuiteTest:
    """One test of a suite: a case, or the set checks. `name` is the case id, or `set checks`."""

    def __init__(self, name: str, execute: Callable[[], Awaitable[TestReport]]) -> None:
        self.name = name
        self._once = _Once(execute)

    async def run(self) -> TestReport:
        """Runs the test and returns what the runner does with it.

        It raises when the test fails, so that the runner fails the test: an `AssertionError` for a
        case that failed or a set check that failed, and an `InfrastructureError` for a case that
        ended in `error` (its message has the traceback of the trial error). It raises a
        `RuntimeError` for a case that runs after `set checks`, and the error of `start_run` or of
        `filter` when they raise. To stop a case, cancel the task that awaits `run`: the subject
        is cancelled, and the cancellation propagates.

        A test runs once. A second call, for example when the runner retries the test, gets the
        first result, or raises the first error again.
        """
        __tracebackhide__ = True
        return await self._once()


class Suite:
    """The tests of one eval, for a runner. `create_suite` makes it: do not call the constructor.

    - `name`: the suite name: the `name` option, or else the eval name.
    - `tests`: one test for each case, in dataset order, and `set checks` after them when the eval
      has set checks.
    """

    def __init__(
        self,
        name: str,
        cases: Sequence[EvalCase[Any, Any]],
        *,
        has_checks: bool,
        start: Callable[[], Awaitable[Run[Any, Any]]],
    ) -> None:
        self.name = name
        self._start = start
        self._run: Run[Any, Any] | None = None
        # The run ends with the `set checks` test, so every case must run before it.
        self._checks_started = False
        # The first test that runs starts the run. Thus a name filter works, and an invalid
        # definition fails the tests that run.
        self._started = _Once(self._start_run)
        tests = [SuiteTest(case.id, functools.partial(self._run_case, case)) for case in cases]
        if has_checks:
            tests.append(SuiteTest(CHECKS_TEST, self._run_checks))
        self.tests: tuple[SuiteTest, ...] = tuple(tests)

    async def close(self) -> list[str]:
        """Ends the run, closes the reporters, and returns what fails the suite, one line each.

        Call it once, from a hook that runs after the tests and has no timeout: a reporter may
        upload when it closes. The lines are each error that a reporter raised (`reporter error:
        <name>: <message>`), and a run that stopped early (`summary.stopped_by` is set): the cases
        that did not run skipped, and no skipped test fails. It returns no line when no test ran,
        or when `start_run` raised: the tests reported that error.
        """
        if self._run is None:
            return []
        return _problems(await self._run.finish())

    async def _start_run(self) -> Run[Any, Any]:
        self._run = await self._start()
        return self._run

    async def _run_case(self, case: EvalCase[Any, Any]) -> TestReport:
        __tracebackhide__ = True
        run = await self._started()
        if self._checks_started:
            raise RuntimeError(_out_of_order(self.name, case.id))
        return _case_report(await run.run_case(case))

    async def _run_checks(self) -> TestReport:
        __tracebackhide__ = True
        self._checks_started = True
        return _checks_report((await (await self._started()).finish()).checks)


def create_suite(
    definition: EvalDefinition[Any, Any, Any],
    *,
    name: str | None = None,
    reporters: Sequence[Reporter] = (),
    trial_timeout_ms: int = DEFAULT_TRIAL_TIMEOUT_MS,
    labels: Mapping[str, str] | None = None,
    filter: CasePredicate | None = None,
    partial_checks: PartialChecks = "skip",
    token_budget: int | None = None,
) -> Suite:
    """Prepares the tests of an eval for a runner: validates, starts the run when the first test
    runs, and tells what each test does. The runner adapter declares one test for each of
    `suite.tests`, and a hook that calls `suite.close()` after them.

    The options are those of `start_run`, and `name`. The cases of a suite run one after another,
    so there is no `concurrency`. There is no `signal` either: the runner cancels the task that
    awaits a test.

    - `name`: the suite name. Default: the eval name. Set it when one module runs the same eval
      several times, for example once for each model, so that each suite has its own name in the
      test output.

    It raises when you call it, so that a wrong option fails the test module at once, not its first
    test. It raises a `TypeError` for a suite name that is not a non-empty string (the `name`
    option, or else the name of the eval), for a dataset with no case, for a case id that is not a
    non-empty string or that another case has, and, when the eval has set checks, for a case with
    the id `set checks`. A suite with no case has no test that could report the problem, and a
    runner needs each case id as the name of a test. It raises a `TypeError` or a `ValueError` for
    an option that is not valid, as `start_run` does. It does not check the rest of the
    definition: `start_run` does that when the first test runs, and the tests fail with its error.
    """
    suite_name = definition.name if name is None else name
    require_text("name", suite_name)
    validate_options(trial_timeout_ms, labels, partial_checks, token_budget)
    has_checks = len(definition.checks) > 0
    _check_cases(definition, has_checks=has_checks)
    return Suite(
        suite_name,
        definition.dataset.cases,
        has_checks=has_checks,
        start=functools.partial(
            start_run,
            definition,
            reporters=reporters,
            trial_timeout_ms=trial_timeout_ms,
            labels=labels,
            filter=filter,
            partial_checks=partial_checks,
            token_budget=token_budget,
        ),
    )


def _check_cases(definition: EvalDefinition[Any, Any, Any], *, has_checks: bool) -> None:
    dataset = definition.dataset
    if len(dataset.cases) == 0:
        raise TypeError(f'dataset "{dataset.id}" has no cases')
    ids: set[str] = set()
    for index, case in enumerate(dataset.cases):
        require_text(f"dataset.cases[{index}].id", case.id)
        if case.id in ids:
            raise TypeError(f'dataset "{dataset.id}" has two cases with id "{case.id}"')
        if has_checks and case.id == CHECKS_TEST:
            raise TypeError(
                f'dataset "{dataset.id}" has a case with id "{CHECKS_TEST}", the name of the '
                "test for the set checks; rename the case"
            )
        ids.add(case.id)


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


def _problems(result: RunResult) -> list[str]:
    """What fails the suite after its tests: reporter errors, and a run that stopped early."""
    lines = [f"reporter error: {error.name}: {error.message}" for error in result.reporter_errors]
    if result.summary.stopped_by is not None:
        lines.append(
            f"run stopped early by {result.summary.stopped_by}: not every case ran to a verdict"
        )
    return lines


def _out_of_order(suite: str, case_id: str) -> str:
    """A random or a changed order can run `set checks`, which ends the run, before a case."""
    return (
        f'{suite} > {case_id} ran after "{CHECKS_TEST}", which ends the run. '
        "The tests of an eval must run in order: do not randomize or reorder them."
    )


def _case_report(result: CaseResult) -> TestReport:
    """What the test of a case does with its result.

    A case that failed or ended in `error` makes the test raise. An `error` always fails: an
    infrastructure problem must not look like a pass or a skip.
    """
    __tracebackhide__ = True
    reason = result.reason if result.reason is not None else result.outcome
    match result.outcome:
        case "pass":
            return TestReport("pass")
        case "xpass":
            return TestReport("pass", warning=reason)
        case "fail":
            raise AssertionError(_failed_message(reason, result.trials))
        case "error":
            raise InfrastructureError(_errored_message(reason, result.trials))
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


def _failed_message(reason: str, trials: Sequence[TrialResult]) -> str:
    """The case reason, then the failing scores and the error of each trial, one for each line."""
    lines: list[str] = []
    for trial in trials:
        for score in trial.scores:
            if not score.passed:
                detail = (
                    score.reason if score.reason is not None else f"value {js_number(score.value)}"
                )
                lines.append(f"trial {trial.attempt}: {score.name}: {detail}")
        if trial.error is not None:
            lines.append(f"trial {trial.attempt}: {trial.error.name}: {trial.error.message}")
    return "\n".join([reason, *(f"  {line}" for line in lines)])


def _errored_message(reason: str, trials: Sequence[TrialResult]) -> str:
    """The case reason. The traceback of the last trial error follows after a blank line.

    A Python traceback has the whole chain of the error (`__cause__` and `__context__`). When the
    error has no traceback, the causes that it records follow as `Caused by:` lines instead.
    """
    error = next((trial.error for trial in reversed(trials) if trial.error is not None), None)
    if error is None:
        return reason
    if error.stack is not None:
        return f"{reason}\n\n{error.stack.rstrip()}"
    causes: list[str] = []
    cause = error.cause
    while cause is not None:
        causes.append(f"Caused by: {cause.name}: {cause.message}")
        cause = cause.cause
    return "\n".join([reason, "", *causes]) if causes else reason
