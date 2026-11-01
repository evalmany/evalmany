"""The pytest plugin of trialkit-pytest.

pytest loads this module through the `pytest11` entry point `trialkit`. It keeps the runs of the
eval suites of one session. It keeps the `set checks` test of each suite after the cases of that
suite. It gives a skipped test the location of its declaration, and it turns `pytest-timeout` off
for the tests of an eval. At the end of the session it finishes every run that started, and it
fails the session when a run has a problem that no test can report: a reporter that raised, a run
that stopped early, or a set check that is partial for a reason that is no choice of the user.

The module is a top-level package, and not `trialkit.pytest.plugin`, on purpose. pytest finds the
modules of a plugin for assertion rewriting from the file list of its distribution. For a namespace
package such as `trialkit.pytest` it reads the name `pytest`, which is already imported, and it
warns on every run of a non-editable install (`PytestAssertRewriteWarning: Module already imported
so cannot be rewritten; pytest`). A package at the top level of the distribution gives it the right
name. The marker below keeps pytest from rewriting this module:
PYTEST_DONT_REWRITE
"""

from __future__ import annotations

import os
from collections.abc import Generator
from typing import Any

import pytest

from pytest_trialkit.runs import REGISTRY, Declaration, Registry, declaration_of, name_of
from trialkit.core.adapter import CHECKS_TEST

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


def _is_set_checks(item: pytest.Item) -> bool:
    return name_of(item) == CHECKS_TEST


def _set_checks_last(items: list[pytest.Item]) -> None:
    """Moves each `set checks` test that precedes a case of its suite to just after the last case.

    It changes nothing else. The other tests keep their order, a `set checks` test that follows
    the cases of its suite keeps its place, and so does one that has no case of its suite.
    """
    # The positions of the `set checks` test and of the last case of each suite.
    checks: dict[Declaration, int] = {}
    last_case: dict[Declaration, int] = {}
    for position, item in enumerate(items):
        declaration = declaration_of(item)
        if declaration is None:
            continue
        if _is_set_checks(item):
            checks[declaration] = position
        else:
            last_case[declaration] = position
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
    # A pytest-xdist worker has `workerinput`, set before this hook runs.
    config.stash[REGISTRY] = Registry(worker=hasattr(config, "workerinput"))
    # The wrapper that keeps `set checks` last must register after the plugins that reorder the
    # tests (`--ff`, `--lf` and `--nf` register in the `pytest_configure` of cacheprovider, which
    # runs before this one). Of two wrappers with one priority the later one is the outer one, and
    # the outer wrapper finishes last.
    config.pluginmanager.register(_KeepSetChecksLast(), "trialkit-order")


@pytest.hookimpl(trylast=True)
def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    """Turns `pytest-timeout` off for the tests of an eval, unless the user marks them.

    The timeout of that plugin ends a test in the middle of a case. With its `thread` method it
    ends the whole process, so no closing step runs and the record of the run has no
    `RunCompleted`. An eval has its own limit: `trial_timeout_ms`. A `timeout` mark of the user, on
    the test or on its module, keeps its meaning. This hook runs last, so it sees the marks that
    other hooks added.
    """
    # The entry point of pytest-timeout registers it as `timeout`, and `-p pytest_timeout` as
    # `pytest_timeout`. A blocked plugin (`-p no:timeout`) has no `timeout` mark to use.
    pluginmanager = config.pluginmanager
    if not (pluginmanager.has_plugin("timeout") or pluginmanager.has_plugin("pytest_timeout")):
        return
    for item in items:
        if declaration_of(item) is not None and item.get_closest_marker("timeout") is None:
            item.add_marker(pytest.mark.timeout(0))


def pytest_collection_finish(session: pytest.Session) -> None:
    """Takes the tests that the session runs. The closing step tells a test that pytest dropped on
    purpose (`-k`, a node id, `--lf`) from a case that did not run.
    """
    registry = session.config.stash.get(REGISTRY, None)
    if registry is not None:
        registry.select(session.items)


@pytest.hookimpl(wrapper=True)
def pytest_runtest_makereport(
    item: pytest.Item,
) -> Generator[None, pytest.TestReport, pytest.TestReport]:
    """Gives a skipped test of an eval the location of its declaration, as a skip mark does.

    Without it, `-rs` and the JUnit report name the line of the adapter that skipped the test.
    """
    report = yield
    if report.skipped and isinstance(report.longrepr, tuple) and declaration_of(item) is not None:
        path, line, _ = item.reportinfo()
        if line is not None:
            report.longrepr = (os.fspath(path), line + 1, report.longrepr[2])
    return report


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
