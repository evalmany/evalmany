"""The runs of the eval suites of one pytest session.

A pytest test is a normal function, and the tests of a suite from `trialkit.core.adapter` are
coroutines. `SuiteRun` runs the tests of one suite on an event loop of its own. `Registry` keeps the
runs of one session. This module is part of the plugin, so pytest must not rewrite its assertions:
PYTEST_DONT_REWRITE
"""

from __future__ import annotations

import asyncio
from collections.abc import Coroutine
from dataclasses import dataclass
from typing import Any, TypeVar

import pytest

from trialkit.core.adapter import Suite, TestReport
from trialkit.core.util import error_message

T = TypeVar("T")

# The name of the parameter of the test function of an eval suite: the name of the test to run.
TEST_PARAMETER = "trialkit_test"
# The attribute of the test function of an eval suite that holds its `Suite`.
SUITE_ATTRIBUTE = "trialkit_suite"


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


class SuiteRun:
    """One run of a suite, in one pytest session.

    The run has its own event loop. Each test runs on it, and `close` closes it. The loop is not the
    current loop of the thread. A test runs once: a second call, for example when a plugin retries
    a failed test, gets the first result (see `SuiteTest.run`).
    """

    def __init__(self, suite: Suite) -> None:
        self._suite = suite
        self._tests = {test.name: test for test in suite.tests}
        self._runner: asyncio.Runner | None = None

    def run_test(self, name: str) -> TestReport:
        """Runs the test with this name, and returns what it does.

        It raises what the test raises: an `AssertionError` for a failed case or set check, an
        `InfrastructureError` for a case that ended in `error`, a `RuntimeError` for a case that
        runs after `set checks`, and the error of `start_run` when the definition is not valid.
        """
        __tracebackhide__ = True
        return self._call(self._tests[name].run())

    def close(self) -> list[str]:
        """Ends the run, closes the reporters and the event loop, and returns what fails the suite.

        It returns nothing when no test ran. See `Suite.close` for the lines.
        """
        if self._runner is None:
            return []
        try:
            return self._call(self._suite.close())
        finally:
            runner, self._runner = self._runner, None
            if runner is not None:
                runner.close()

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
    """The runs of the suites of one pytest session, and the problems that closing them found."""

    def __init__(self) -> None:
        self.runs: dict[Suite, SuiteRun] = {}
        self.problems: list[str] = []

    def run_of(self, suite: Suite) -> SuiteRun:
        """The run of the suite in this session. The first call makes it."""
        run = self.runs.get(suite)
        if run is None:
            run = self.runs[suite] = SuiteRun(suite)
        return run

    def close(self) -> None:
        """Finishes every run, also a run whose `set checks` test did not run (for example after
        `-k` or `-x`), and records what fails each suite. A run that cannot close fails its suite.
        """
        runs, self.runs = self.runs, {}
        for suite, run in runs.items():
            try:
                lines = run.close()
            except Exception as error:
                lines = [f"the run did not close: {type(error).__name__}: {error_message(error)}"]
            self.problems.extend(f"{suite.name}: {line}" for line in lines)


REGISTRY = pytest.StashKey[Registry]()


def run_of(config: pytest.Config, suite: Suite) -> SuiteRun:
    """The run of the suite in the session of `config`. The test of an eval suite calls it."""
    registry = config.stash.get(REGISTRY, None)
    if registry is None:
        raise RuntimeError(
            "the trialkit pytest plugin is not loaded, so no hook can finish the run of the eval "
            "suite. Do not block it (-p no:trialkit). When the environment variable "
            "PYTEST_DISABLE_PLUGIN_AUTOLOAD is set, load it with -p pytest_trialkit."
        )
    return registry.run_of(suite)
