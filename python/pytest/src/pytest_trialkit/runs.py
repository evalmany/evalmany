"""The runs of the eval suites of one pytest session.

A pytest test is a normal function, and the tests of a suite from `trialkit.core.adapter` are
coroutines. `Declaration` is what `eval_suite` records when pytest imports a test module, and what
the plugin builds for a module or class that `describe_eval` marks: the names of the tests, and
the way to make the suite. It holds no run state. `SuiteRun` makes the suite for one session and
runs its tests on an event loop of its own. `Registry` keeps the runs of one session. This module
is part of the plugin, so pytest must not rewrite its assertions: PYTEST_DONT_REWRITE
"""

from __future__ import annotations

import asyncio
import os
import warnings
from collections.abc import Callable, Collection, Coroutine, Iterable
from dataclasses import dataclass
from typing import Any, TypeVar

import pytest

from trialkit.core import Event, Reporter
from trialkit.core.adapter import (
    Body,
    EvalSuite,
    EvalTest,
    Suite,
    SuiteTest,
    TestReport,
    trial_counts,
)
from trialkit.core.util import error_message

T = TypeVar("T")

# The name of the parameter of the test function of an eval suite: the name of the test to run.
TEST_PARAMETER = "trialkit_test"
# The attribute of the test function of an eval suite that holds its `Declaration`.
DECLARATION_ATTRIBUTE = "trialkit_declaration"

# A message names at most this many cases, and says how many more there are.
_LISTED = 5


@dataclass(frozen=True, slots=True, eq=False)
class Declaration:
    """What `eval_suite` records when pytest imports a test module.

    It holds the names of the tests and the way to make the `Suite`, and no run state. A `Suite`
    runs each test once and keeps the result for ever, and one process can run several pytest
    sessions on one imported module (`pytest.main()` in a script, a notebook). So each session
    makes its own suite with `make_suite`. Declarations are compared by identity: two declarations
    of one eval are two suites. The plugin builds one for each module or class that `describe_eval`
    marks, when pytest has collected its tests, and `make_suite` then makes an `EvalSuite`.
    """

    # The suite name, for messages.
    name: str
    # The names of the tests, in order: each case id, then `set checks` if the eval has set checks.
    tests: tuple[str, ...]
    # The ids of the cases that a set check counts, in dataset order: the cases without a `skip`.
    cases: tuple[str, ...]
    # The file and line of the call of `eval_suite` or `describe_eval`. pytest reports it as the
    # location of each test of an eval suite, and of the `set checks` test of an eval.
    location: tuple[str, int]
    # Makes the suite of one session. Its argument is a reporter, which gets the events last.
    make_suite: Callable[[Reporter], Suite | EvalSuite]


@dataclass(frozen=True, slots=True, eq=False)
class Binding:
    """What the plugin knows about a test of the test form: its eval, its name and its kind.

    `is_async` is true for a test that is a coroutine function: its `run` and `score` give
    awaitables. The fixtures `run` and `score` read it, and find the trial that runs through a
    context variable (see `pytest_trialkit.form`).
    """

    declaration: Declaration
    # The case id, or `set checks`.
    name: str
    is_async: bool


# The place of the `Binding` in the stash of a test item of the test form.
BINDING = pytest.StashKey[Binding]()


def declaration_of(item: pytest.Item) -> Declaration | None:
    """The declaration that the test item belongs to, or `None` for a test of anything else."""
    binding = item.stash.get(BINDING, None)
    if binding is not None:
        return binding.declaration
    if not isinstance(item, pytest.Function):
        return None
    declaration = getattr(item.function, DECLARATION_ATTRIBUTE, None)
    return declaration if isinstance(declaration, Declaration) else None


def name_of(item: pytest.Item) -> str | None:
    """The name of the test of the item (a case id, or `set checks`), or `None` for any other."""
    binding = item.stash.get(BINDING, None)
    if binding is not None:
        return binding.name
    callspec = getattr(item, "callspec", None)
    name = None if callspec is None else callspec.params.get(TEST_PARAMETER)
    return name if isinstance(name, str) else None


@dataclass(frozen=True, slots=True)
class _Raised:
    """An error that a test raised on the event loop."""

    error: Exception


async def _attempt(coroutine: Coroutine[Any, Any, T]) -> T | _Raised:
    """Awaits the coroutine, and gives an error that it raises as a value.

    A cancellation, and a `KeyboardInterrupt`, are not errors: they pass through, so that Ctrl+C
    still cancels the case that runs.
    """
    __tracebackhide__ = True
    try:
        return await coroutine
    except Exception as error:
        return _Raised(error)


@dataclass(frozen=True, slots=True)
class _Ended:
    """How a case ended: its outcome, its reason and its trial counts."""

    outcome: str
    reason: str | None
    passes: int
    failures: int
    errors: int


class _Outcomes:
    """A reporter that keeps what the closing step must know: how each case and set check ended."""

    def __init__(self) -> None:
        self.cases: dict[str, _Ended] = {}
        self.checks: list[str] = []

    def on_event(self, event: Event) -> None:
        if event["type"] == "CaseCompleted":
            self.cases[event["caseId"]] = _Ended(
                event["outcome"],
                event.get("reason"),
                event["passes"],
                event["failures"],
                event["errors"],
            )
        elif event["type"] == "CheckCompleted":
            self.checks.append(event["outcome"])


def _named(names: list[str]) -> str:
    """The first names, and how many more there are."""
    listed = ", ".join(names[:_LISTED])
    return listed if len(names) <= _LISTED else f"{listed} and {len(names) - _LISTED} more"


class SuiteRun:
    """One run of a suite, in one pytest session.

    It makes the suite from the declaration, so no session shares a suite with another. The run has
    its own event loop. Each test runs on it, and `close` closes it. The loop is not the current
    loop of the thread. A test runs once: a second call, for example when a plugin retries a failed
    test, gets the first result (see `SuiteTest.run`).

    - `selected`: the names of the tests that the session runs. pytest dropped the others on
      purpose: `-k`, a node id, `--lf` and the like. Default: all tests.
    - `worker`: this session is a worker of pytest-xdist.
    """

    def __init__(
        self,
        declaration: Declaration,
        *,
        selected: Collection[str] | None = None,
        worker: bool = False,
    ) -> None:
        self._declaration = declaration
        self._selected = None if selected is None else frozenset(selected)
        self._worker = worker
        self._outcomes = _Outcomes()
        self._suite = declaration.make_suite(self._outcomes)
        tests: tuple[EvalTest | SuiteTest, ...]
        if isinstance(self._suite, EvalSuite):
            checks = () if self._suite.checks is None else (self._suite.checks,)
            tests = (*self._suite.cases, *checks)
        else:
            tests = self._suite.tests
        self._tests = {test.name: test for test in tests}
        self._runner: asyncio.Runner | None = None

    def run_test(self, name: str, body: Body | None = None) -> TestReport:
        """Runs the test with this name, and returns what it does.

        A test of the test form (a case of `describe_eval`) runs `body` as its trials. It raises
        what the test raises: an `AssertionError` for a failed case or set check, an
        `InfrastructureError` for a case that ended in `error`, and a `RuntimeError` for a case that
        runs after `set checks`.
        """
        __tracebackhide__ = True
        test = self._tests[name]
        if isinstance(test, EvalTest):
            if body is None:
                raise TypeError(f'the test "{name}" of an eval runs a body, and got none')
            return self._call(test.run(body))
        return self._call(test.run())

    def trials_of(self, name: str) -> str | None:
        """The trial counts of the case, as `2/3 trials passed`, once it ended and ran a trial."""
        ended = self._outcomes.cases.get(name)
        if ended is None or ended.passes + ended.failures + ended.errors == 0:
            return None
        return trial_counts(ended.passes, ended.failures, ended.errors)

    def close(self) -> list[str]:
        """Ends the run, closes the reporters and the event loop, and returns what fails the suite.

        It returns nothing when no test ran. See `Suite.close` for the lines of the suite. The
        lines of the plugin follow them: see `_partial`.
        """
        if self._runner is None:
            return []
        try:
            lines = self._call(self._suite.close())
            return [*lines, *self._partial()]
        finally:
            runner, self._runner = self._runner, None
            if runner is not None:
                runner.close()

    def _partial(self) -> list[str]:
        """Says why a set check is partial, unless pytest dropped the cases on purpose.

        A check over some of its cases is not a pass. With `-k`, a node id and the like the user
        chose the cases, so the check skips and that is all. Two causes are no choice, so they fail
        the session: a case that skipped while it ran (`ctx.skip`, `filter`), and a case that no
        pytest-xdist worker ran in this session. A suite without a skipped set check has no partial
        check. The cases that the dataset marks `skip` never count.
        """
        declaration = self._declaration
        if "skip" not in self._outcomes.checks:
            return []
        counted = [
            case_id
            for case_id in declaration.cases
            if self._selected is None or case_id in self._selected
        ]
        skipped: list[str] = []
        missing: list[str] = []
        for case_id in counted:
            ended = self._outcomes.cases.get(case_id)
            if ended is None:
                # Outside of xdist the case did not run for a reason that is not a result: `-x`,
                # Ctrl+C, or a mark. The session says so by itself, or the user chose it.
                if self._worker:
                    missing.append(f'"{case_id}"')
            elif ended.outcome == "skip":
                reason = f" ({ended.reason})" if ended.reason else ""
                skipped.append(f'"{case_id}"{reason}')
        lines: list[str] = []
        if skipped:
            lines.append(
                f"set checks are partial: {len(skipped)} of {len(counted)} cases skipped while "
                f"they ran: {_named(skipped)}. A set check over part of the cases is not a pass. "
                "Make the cases run, or mark them `skip` in the dataset."
            )
        if missing:
            lines.append(
                f"set checks are partial: {len(missing)} of {len(counted)} cases did not run in "
                f"this pytest-xdist worker: {_named(missing)}. Another worker has them. Run pytest "
                "with `--dist loadfile`, so that one worker runs all the tests of a module."
            )
        return lines

    def _call(self, coroutine: Coroutine[Any, Any, T]) -> T:
        __tracebackhide__ = True
        if self._runner is None:
            # `loop_factory` keeps the runner from making its loop the current loop of the thread.
            self._runner = asyncio.Runner(loop_factory=asyncio.new_event_loop)
        # An error leaves the loop as a value and is raised here, so that its traceback does not
        # show the frames of `asyncio`: pytest shows the message of a failed test, and nothing else.
        outcome = self._runner.run(_attempt(coroutine))
        if isinstance(outcome, _Raised):
            raise outcome.error
        return outcome


class Registry:
    """The runs of the suites of one pytest session, and the problems that closing them found.

    `worker` is true when the session is a worker of pytest-xdist.
    """

    def __init__(self, *, worker: bool = False) -> None:
        self.runs: dict[Declaration, SuiteRun] = {}
        self.problems: list[str] = []
        self._worker = worker
        self._selected: dict[Declaration, set[str]] = {}

    def select(self, items: Iterable[pytest.Item]) -> None:
        """Takes the tests that the session will run. pytest has dropped the others on purpose."""
        for item in items:
            declaration, name = declaration_of(item), name_of(item)
            if declaration is not None and name is not None:
                self._selected.setdefault(declaration, set()).add(name)

    def run_of(self, declaration: Declaration) -> SuiteRun:
        """The run of the declared suite in this session. The first call makes it, and its suite."""
        __tracebackhide__ = True
        run = self.runs.get(declaration)
        if run is None:
            run = self.runs[declaration] = SuiteRun(
                declaration, selected=self._selected.get(declaration), worker=self._worker
            )
        return run

    def close(self) -> None:
        """Finishes every run, also a run whose `set checks` test did not run (for example after
        `-k` or `-x`), and records what fails each suite. A run that cannot close fails its suite.
        """
        runs, self.runs = self.runs, {}
        for declaration, run in runs.items():
            try:
                lines = run.close()
            except Exception as error:
                lines = [f"the run did not close: {type(error).__name__}: {error_message(error)}"]
            self.problems.extend(f"{declaration.name}: {line}" for line in lines)


REGISTRY = pytest.StashKey[Registry]()


def run_of(config: pytest.Config, declaration: Declaration) -> SuiteRun:
    """The run of the declared suite in the session of `config`. The test of a suite calls it."""
    __tracebackhide__ = True
    registry = config.stash.get(REGISTRY, None)
    if registry is None:
        raise RuntimeError(
            "the trialkit pytest plugin is not loaded, so no hook can finish the run of the eval "
            "suite. Do not block it (-p no:trialkit). When the environment variable "
            "PYTEST_DISABLE_PLUGIN_AUTOLOAD is set, load it with -p pytest_trialkit."
        )
    return registry.run_of(declaration)


def _hide_unless_skipped(excinfo: pytest.ExceptionInfo[BaseException]) -> bool:
    """Hides a frame of the adapter from the traceback of a failure, so that pytest shows only the
    message. A skip keeps it: `-rs` shows the location of the last frame that is not hidden, and
    without this frame that is a frame inside pytest.
    """
    return not isinstance(excinfo.value, pytest.skip.Exception)


def settle(report: TestReport, location: tuple[str, int]) -> None:
    """Maps the report of a test to pytest. `pytest.skip` raises, so nothing follows it.

    A warning gets the location that the caller gives: `stacklevel` would name a line of the
    adapter, which is not a line of the test or of its declaration.
    """
    __tracebackhide__ = _hide_unless_skipped
    if report.status == "skip":
        pytest.skip(report.message)
    if report.warning is not None:
        warnings.warn_explicit(report.warning, pytest.PytestWarning, *location)


def item_location(item: pytest.Item) -> tuple[str, int]:
    """The file and the line, counted from 1, where the test of the item is defined."""
    path, line, _ = item.reportinfo()
    return os.fspath(path), (line or 0) + 1
