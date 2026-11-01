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

from trialkit.core.definitions import CasePredicate, EvalCase, EvalDefinition, PartialChecks
from trialkit.core.errors import InfrastructureError
from trialkit.core.events import Reporter
from trialkit.core.results import (
    CaseOutcome,
    CaseResult,
    CheckOutcome,
    CheckResult,
    RunResult,
    TrialResult,
)
from trialkit.core.run import Run, begin_run
from trialkit.core.util import js_number
from trialkit.core.validate import (
    DEFAULT_TRIAL_TIMEOUT_MS,
    CheckedDefinition,
    check_definition,
    require_text,
    resolve_options,
)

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

# The outcomes of a case that has a verdict. A case that skipped, or ended in `error`, has none.
_VERDICTS: tuple[CaseOutcome, ...] = ("pass", "fail", "xfail", "xpass")
_NO_VERDICT = "no case ran to a verdict"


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
        `filter` when they raise. To stop a case, cancel the asyncio task that awaits `run`: the
        asyncio task of the trial is cancelled, and the cancellation propagates.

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
        upload when it closes. The lines are, in this order:

        - `reporter error: <name>: <message>` for each error that a reporter raised.
        - `run stopped early by <cause>: not every case ran to a verdict`, when `summary.stopped_by`
          is set. The cases that did not run skipped, and no skipped test fails.
        - `no case ran to a verdict`, when the run is `ok`, at least one case ran, and no case ended
          in `pass`, `fail`, `xfail` or `xpass`: every case skipped, for example with `ctx.skip` or
          with a `filter` that drops each case. The set checks skip then, so nothing was checked.
          When the runner selected the `set checks` test only, no case ran, and there is no line.

        It returns no line when no test ran, or when `start_run` raised: the tests reported that
        error.
        """
        if self._run is None:
            return []
        return _problems(await self._run.finish())

    async def _start_run(self) -> Run[Any, Any]:
        __tracebackhide__ = True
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
    reporters: Sequence[Reporter] | None = (),
    trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
    labels: Mapping[str, str] | None = None,
    filter: CasePredicate | None = None,
    partial_checks: PartialChecks | None = "skip",
    token_budget: int | None = None,
) -> Suite:
    """Prepares the tests of an eval for a runner: checks the whole eval, starts the run when the
    first test runs, and tells what each test does. The runner adapter declares one test for each
    of `suite.tests`, and a hook that calls `suite.close()` after them.

    The options are those of `start_run`, and `name`. Each of them may be `None`: that is its
    default. The cases of a suite run one after another, so there is no `concurrency`. There is no
    `signal` either: the runner cancels the task that awaits a test.

    - `name`: the suite name. Default: the eval name. Set it when one module runs the same eval
      several times, for example once for each model, so that each suite has its own name in the
      test output.

    It makes every check of `start_run` when you call it, so that a wrong eval or option fails the
    test module at once, with the line of your code in the traceback, and not each of its tests. It
    raises a `TypeError` for a suite name that is not a non-empty string (the `name` option, or
    else the name of the eval), for a part of the wrong kind (a `task` that is not a function,
    `scorers` that are not a list, a scorer without `score`, a set check without `evaluate`, for
    example `rate(...)` without `.at_least(...)`, a case that is not an `EvalCase`), for a dataset
    with no case, for a value of `input`, `expected` or `metadata` that is not JSON, for a case id
    that is not a non-empty string or that another case has, and, when the eval has set checks, for
    a case with the id `set checks`. A suite with no case has no test that could report the
    problem, and a runner needs each case id as the name of a test. It raises a `ValueError` for a
    number or a word that is out of range, as `start_run` does.
    """
    __tracebackhide__ = True
    if name is not None:
        require_text("name", name)
    options = resolve_options(
        reporters=reporters,
        trial_timeout_ms=trial_timeout_ms,
        labels=labels,
        filter=filter,
        partial_checks=partial_checks,
        token_budget=token_budget,
    )
    checked = check_definition(definition)
    evaluated = checked.definition
    has_checks = len(evaluated.checks) > 0
    if has_checks:
        _reject_checks_test_id(checked)
    return Suite(
        evaluated.name if name is None else name,
        evaluated.dataset.cases,
        has_checks=has_checks,
        start=functools.partial(begin_run, checked, options),
    )


def _reject_checks_test_id(checked: CheckedDefinition) -> None:
    """The test for the set checks has a name that a case id must not take."""
    __tracebackhide__ = True
    if any(case.id == CHECKS_TEST for case in checked.definition.dataset.cases):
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


def _problems(result: RunResult) -> list[str]:
    """What fails the suite after its tests.

    The lines are, in this order: the errors of reporters, a run that stopped early, and a run that
    is `ok` only because no case that ran came to a verdict: every case skipped. A skipped test does
    not fail, so without this line a run that checked nothing would look like a pass. A run in which
    no case ran at all (the runner selected the set checks only, with a name filter) is not a
    problem of the eval, so it has no line.
    """
    lines = [f"reporter error: {error.name}: {error.message}" for error in result.reporter_errors]
    summary = result.summary
    if summary.stopped_by is not None:
        lines.append(f"run stopped early by {summary.stopped_by}: not every case ran to a verdict")
    ran = sum(summary.cases.values())
    if summary.ok and ran > 0 and not any(summary.cases[outcome] for outcome in _VERDICTS):
        lines.append(_NO_VERDICT)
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
