"""The pytest plugin of trialkit-pytest.

pytest loads this module through the `pytest11` entry point `trialkit`. It keeps the runs of the
eval suites of one session. It keeps the `set checks` test of each suite after the cases of that
suite. At the end of the session it finishes every run that started, and it fails the session when
a run has a problem that no test can report: a reporter that raised, or a run that stopped early.

The module is a top-level package, and not `trialkit.pytest.plugin`, on purpose. pytest finds the
modules of a plugin for assertion rewriting from the file list of its distribution. For a namespace
package such as `trialkit.pytest` it reads the name `pytest`, which is already imported, and it
warns on every run of a non-editable install (`PytestAssertRewriteWarning: Module already imported
so cannot be rewritten; pytest`). A package at the top level of the distribution gives it the right
name. The marker below keeps pytest from rewriting this module:
PYTEST_DONT_REWRITE
"""

from __future__ import annotations

from collections.abc import Generator
from typing import Any

import pytest

from pytest_trialkit.runs import REGISTRY, SUITE_ATTRIBUTE, TEST_PARAMETER, Registry
from trialkit.core.adapter import CHECKS_TEST, Suite

# The key of the problems of a pytest-xdist worker in `config.workeroutput`.
_WORKER_PROBLEMS = "trialkit_problems"


class _KeepSetChecksLast:
    """Moves the `set checks` test of a suite after the last case of that suite.

    The `set checks` test ends the run, so every case must run before it. Other plugins change the
    order of the tests: `--ff` and `--lf` of pytest, and plugins for a random order. This wrapper
    works when the other implementations of the hook are done, so it sees the final order.
    """

    @pytest.hookimpl(wrapper=True, tryfirst=True)
    def pytest_collection_modifyitems(
        self, items: list[pytest.Item]
    ) -> Generator[None, object, object]:
        result = yield
        _set_checks_last(items)
        return result


def _suite_of(item: pytest.Item) -> Suite | None:
    """The suite that the test item belongs to, or `None` for a test of anything else."""
    if not isinstance(item, pytest.Function):
        return None
    suite = getattr(item.function, SUITE_ATTRIBUTE, None)
    return suite if isinstance(suite, Suite) else None


def _is_set_checks(item: pytest.Item) -> bool:
    callspec = getattr(item, "callspec", None)
    return callspec is not None and callspec.params.get(TEST_PARAMETER) == CHECKS_TEST


def _set_checks_last(items: list[pytest.Item]) -> None:
    """Moves each `set checks` test that precedes a case of its suite to just after the last case.

    It changes nothing else. The other tests keep their order, a `set checks` test that follows
    the cases of its suite keeps its place, and so does one that has no case of its suite.
    """
    # The positions of the `set checks` test and of the last case of each suite.
    checks: dict[Suite, int] = {}
    last_case: dict[Suite, int] = {}
    for position, item in enumerate(items):
        suite = _suite_of(item)
        if suite is None:
            continue
        if _is_set_checks(item):
            checks[suite] = position
        else:
            last_case[suite] = position
    misplaced = [
        suite for suite in checks if suite in last_case and checks[suite] < last_case[suite]
    ]
    if not misplaced:
        return
    moving = {checks[suite] for suite in misplaced}
    # The position of a last case, and the `set checks` test that goes after it.
    follower = {last_case[suite]: items[checks[suite]] for suite in misplaced}
    ordered: list[pytest.Item] = []
    for position, item in enumerate(items):
        if position in moving:
            continue
        ordered.append(item)
        if position in follower:
            ordered.append(follower[position])
    items[:] = ordered


@pytest.hookimpl(trylast=True)
def pytest_configure(config: pytest.Config) -> None:
    config.stash[REGISTRY] = Registry()
    # The wrapper that keeps `set checks` last must register after the plugins that reorder the
    # tests (`--ff`, `--lf` and `--nf` register in the `pytest_configure` of cacheprovider, which
    # runs before this one). Of two wrappers with one priority the later one is the outer one, and
    # the outer wrapper finishes last.
    config.pluginmanager.register(_KeepSetChecksLast(), "trialkit-order")


@pytest.hookimpl(tryfirst=True)
def pytest_sessionfinish(session: pytest.Session) -> None:
    """Ends the runs, and fails a session that passed when a run has a problem."""
    registry = session.config.stash.get(REGISTRY, None)
    if registry is None:
        return
    registry.close()
    # A pytest-xdist worker is a session of its own, and the controller does not take its exit
    # status. The worker gives the problems to the controller, which fails its own session.
    worker_output = getattr(session.config, "workeroutput", None)
    if worker_output is not None:
        worker_output[_WORKER_PROBLEMS] = list(registry.problems)
    if registry.problems and session.exitstatus == pytest.ExitCode.OK:
        session.exitstatus = pytest.ExitCode.TESTS_FAILED


@pytest.hookimpl(optionalhook=True)
def pytest_testnodedown(node: Any, error: object) -> None:
    """A hook of pytest-xdist, for its controller: a worker is done. Takes its problems."""
    registry = node.config.stash.get(REGISTRY, None)
    lines = getattr(node, "workeroutput", {}).get(_WORKER_PROBLEMS, [])
    if registry is not None:
        registry.problems.extend(f"[{node.gateway.id}] {line}" for line in lines)


def pytest_terminal_summary(
    terminalreporter: pytest.TerminalReporter, config: pytest.Config
) -> None:
    registry = config.stash.get(REGISTRY, None)
    if registry is None or not registry.problems:
        return
    terminalreporter.section("trialkit", red=True, bold=True)
    for line in registry.problems:
        terminalreporter.line(line, red=True)
