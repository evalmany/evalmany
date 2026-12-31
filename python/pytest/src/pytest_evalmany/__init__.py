"""The pytest plugin of pytest-evalmany.

pytest loads this module through the `pytest11` entry point `evalmany`. It keeps the runs of the
evals of one session: the suites of `eval_suite`, and the modules and classes that `describe_eval`
marks. For the second kind it reads the marks when pytest collects the tests, adds the `set checks`
test, runs the body of each test as the trials of its case (`pytest_pyfunc_call`), and gives the
tests the fixtures `eval_run` and `eval_score`. It keeps the `set checks` test of each eval after
the cases of that eval. It gives a skipped test the location of its declaration, shows the trial
counts of a case, and it turns `pytest-timeout` off for the tests of an eval. At the end of the
session it finishes every run that started, and it fails the session when a run has a problem that
no test can report: a reporter that raised, a run that stopped early, or a set check that is
partial for a reason that is no choice of the user.

The module is a top-level package, and not `evalmany.pytest.plugin`, on purpose. pytest finds the
modules of a plugin for assertion rewriting from the file list of its distribution. For a namespace
package such as `evalmany.pytest` it reads the name `pytest`, which is already imported, and it
warns on every run of a non-editable install (`PytestAssertRewriteWarning: Module already imported
so cannot be rewritten; pytest`). A package at the top level of the distribution gives it the right
name. The marker below keeps pytest from rewriting this module:
PYTEST_DONT_REWRITE
"""

from __future__ import annotations

from collections.abc import Generator
from itertools import chain
from typing import Any

import pytest

from evalmany.core import EvalCase
from evalmany.core.adapter import CHECKS_TEST
from pytest_evalmany import _form as form
from pytest_evalmany._runs import (
    BINDING,
    REGISTRY,
    Declaration,
    Registry,
    check_declarations,
    item_location,
    test_of,
)

# The key of the problems of a pytest-xdist worker in `config.workeroutput`.
_WORKER_PROBLEMS = "evalmany_problems"
_WORKER_SKIPPED = "evalmany_skipped"
_WORKER_PARTIALS = "evalmany_partials"
_WORKER_DIST = "evalmany_dist"
# The name of the property of a test that has the trial counts of its case: `2/3 trials passed`.
_TRIALS = "trials"
# A successful teardown must not report a second refusal for the same test.
_XFAIL_REFUSED = pytest.StashKey[bool]()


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


def _set_checks_last(items: list[pytest.Item]) -> None:
    """Moves each `set checks` test that precedes a case of its suite to just after the last case.

    It changes nothing else. The other tests keep their order, a `set checks` test that follows
    the cases of its suite keeps its place, and so does one that has no case of its suite.
    """
    # The positions of the `set checks` test and of the last case of each suite.
    checks: dict[Declaration, int] = {}
    last_case: dict[Declaration, int] = {}
    for position, item in enumerate(items):
        found = test_of(item)
        if found is None:
            continue
        declaration, name = found
        if name == CHECKS_TEST:
            checks[declaration] = position
        else:
            last_case[declaration] = position
    misplaced = [
        suite for suite in checks if suite in last_case and checks[suite] < last_case[suite]
    ]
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


class _BindCases:
    """Groups the tests of each module or class that `describe_eval` marks into one eval.

    pytest can match a node ID before this hook. Bind from the saved collection, not from the
    tests that matched. Other implementations of this hook can then deselect or reorder tests.
    """

    def __init__(self) -> None:
        self.failed_nodes: set[str] = set()
        self.owners: dict[pytest.Collector, None] = {}
        self.definitions: dict[tuple[str, Declaration], None] = {}

    @pytest.hookimpl(wrapper=True, trylast=True)
    def pytest_make_collect_report(
        self, collector: pytest.Collector
    ) -> Generator[None, pytest.CollectReport, pytest.CollectReport]:
        """Capture the declarations before node matching and last-failed wrappers trim them."""
        report = yield
        form.check_collected(collector, report)
        if report.passed:
            if form.OWNER in collector.stash:
                self.owners[collector] = None
            for item in report.result:
                if (
                    isinstance(item, pytest.Item)
                    and form.CASE not in item.stash
                    and (found := test_of(item)) is not None
                ):
                    self.definitions[(str(item.path), found[0])] = None
        return report

    def pytest_collectreport(self, report: pytest.CollectReport) -> None:
        # Other wrappers can reject a report after the inventory snapshot.
        if report.failed:
            self.failed_nodes.add(report.nodeid)

    @pytest.hookimpl(tryfirst=True)
    def pytest_collection_modifyitems(self, items: list[pytest.Item]) -> None:
        scopes = form.bind_cases(tuple(self.owners), items, self.failed_nodes)
        check_declarations(chain(self.definitions, scopes))


@pytest.hookimpl(trylast=True)
def pytest_configure(config: pytest.Config) -> None:
    form.register_markers(config)
    # A pytest-xdist worker has `workerinput`, set before this hook runs.
    workerinput = getattr(config, "workerinput", None)
    config.stash[REGISTRY] = Registry(
        worker=workerinput is not None,
        grouped_files=workerinput is not None and workerinput.get(_WORKER_DIST) == "loadfile",
    )
    config.pluginmanager.register(_BindCases(), "evalmany-cases")
    # The wrapper that keeps `set checks` last must register after the plugins that reorder the
    # tests (`--ff`, `--lf` and `--nf` register in the `pytest_configure` of cacheprovider, which
    # runs before this one). Of two wrappers with one priority the later one is the outer one, and
    # the outer wrapper finishes last.
    config.pluginmanager.register(_KeepSetChecksLast(), "evalmany-order")


@pytest.hookimpl(optionalhook=True)
def pytest_configure_node(node: Any) -> None:
    """Tells a worker whether xdist sends all tests of a file to one worker."""
    node.workerinput[_WORKER_DIST] = node.config.getoption("dist")


@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_pycollect_makemodule() -> Generator[None, pytest.Module | None, pytest.Module | None]:
    """Identify Python test modules, which can share a node ID with a doctest module."""
    module = yield
    if module is not None:
        module.stash[form.TEST_MODULE] = True
    return module


@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_pycollect_makeitem(
    collector: pytest.Module | pytest.Class, name: str, obj: object
) -> Generator[None, Any, Any]:
    """Reads the marks of the tests of a module or class that `describe_eval` marks.

    This is the outermost wrapper of the hook, so it sees the items that the other wrappers made
    of the ones that pytest made: pytest-asyncio replaces the item of a coroutine function by a new
    item, and the plugin would lose what it read from the old one.
    """
    result = yield
    form.read_marks(collector, name, obj, result)
    return result


def pytest_make_parametrize_id(config: pytest.Config, val: object, argname: str) -> str | None:
    """Names the test of an `EvalCase` parameter by the id of the case.

    `@pytest.mark.parametrize("ticket", TICKETS)` then gives `test_ticket[refund-1]`, where pytest
    gives `test_ticket[ticket0]`. The id of a test is the id of its case, so a position as the id
    would rename each case after a new one, and `evalmany compare` would take them for other cases.
    `ids=` and `pytest.param(id=...)` still win. The id is escaped as pytest escapes an id that you
    give it, unless this ini option is set:
    `disable_test_id_escaping_and_forfeit_all_rights_to_community_support`. Any other value gets
    the id that pytest makes.
    """
    if not isinstance(val, EvalCase) or not isinstance(val.id, str) or val.id == "":
        return None
    if config.getini("disable_test_id_escaping_and_forfeit_all_rights_to_community_support"):
        return val.id
    return val.id.encode("unicode_escape").decode("ascii")


@pytest.hookimpl(tryfirst=True)
def pytest_pyfunc_call(pyfuncitem: pytest.Function) -> bool | None:
    """Runs the body of a test of the test form as the trials of its case.

    It returns a result, so that the default implementation of pytest does not call the function
    again, and does not warn for a test that is a coroutine function.
    """
    __tracebackhide__ = True
    binding = pyfuncitem.stash.get(BINDING, None)
    if binding is None:
        return None
    form.run_item(pyfuncitem, binding)
    return True


@pytest.fixture
def eval_run(request: pytest.FixtureRequest) -> form.RunFixture | form.AsyncRunFixture:
    """`eval_run(input)`: calls the task of the eval with the input, and gives its output.

    It works in a test of a module or class that `describe_eval` marks. In a `def` test it is a
    `RunFixture`, which returns the output. In an `async def` test it is an `AsyncRunFixture`,
    which returns an awaitable of the output.
    """
    if form.fixture_binding(request, "eval_run").is_async:
        return form.AsyncRunFixture()
    return form.RunFixture()


@pytest.fixture
def eval_score(request: pytest.FixtureRequest) -> form.ScoreFixture | form.AsyncScoreFixture:
    """`eval_score(scorer, output, expected=None)`: runs one scorer, and records its score.

    It works in a test of a module or class that `describe_eval` marks. In a `def` test it is a
    `ScoreFixture`, which returns the score. In an `async def` test it is an `AsyncScoreFixture`,
    which returns an awaitable of the score. A score that does not pass raises an
    `AssertionError`, so that the trial fails.
    """
    if form.fixture_binding(request, "eval_score").is_async:
        return form.AsyncScoreFixture()
    return form.ScoreFixture()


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
        if test_of(item) is not None and item.get_closest_marker("timeout") is None:
            item.add_marker(pytest.mark.timeout(0))


@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_collection_finish(session: pytest.Session) -> Generator[None, None, None]:
    """Remember which tests pytest selected after the collection hooks finish."""
    yield
    session.config.stash[REGISTRY].select(session.items)


@pytest.hookimpl(tryfirst=True)
def pytest_runtest_protocol(item: pytest.Item, nextitem: pytest.Item | None) -> None:
    """The current and next test are assigned to this worker, not merely collected by it."""
    assigned = item.config.stash[REGISTRY].assigned
    if assigned is not None:
        assigned.add(item.nodeid)
        if nextitem is not None:
            assigned.add(nextitem.nodeid)


@pytest.hookimpl(tryfirst=True)
def pytest_runtest_setup(item: pytest.Item) -> None:
    """Refuse native xfail before pytest starts fixtures."""
    __tracebackhide__ = True
    if (message := form.native_xfail_message(item)) is not None:
        pytest.fail(message, pytrace=False)


@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_runtest_makereport(
    item: pytest.Item,
) -> Generator[None, pytest.TestReport, pytest.TestReport]:
    """Records pytest skips and gives an eval's skipped test the declaration's location.

    Without the location change, `-rs` and JUnit name the adapter that skipped the test.
    Reject native xfail in any phase without hiding the original traceback.
    """
    report = yield
    if (message := form.native_xfail_message(item)) is not None and (
        report.when != "teardown" or not report.passed or _XFAIL_REFUSED not in item.stash
    ):
        report.outcome = "failed"
        # JUnit requires a failure representation even when the original report passed.
        if report.longrepr is None:
            report.longrepr = message
        report.sections.append(("evalmany", message))
        if hasattr(report, "wasxfail"):
            del report.wasxfail
        item.stash[_XFAIL_REFUSED] = True
    if report.when == "teardown" and _XFAIL_REFUSED in item.stash:
        del item.stash[_XFAIL_REFUSED]
    found = test_of(item)
    if report.skipped and found is not None:
        declaration, name = found
        if report.when == "setup":
            item.config.stash[REGISTRY].skip(declaration, name, item.nodeid)
        if isinstance(report.longrepr, tuple):
            path, line = item_location(item)
            report.longrepr = (path, line, report.longrepr[2])
    if report.when == "call" and report.failed and found is not None:
        declaration, name = found
        run = item.config.stash[REGISTRY].runs.get(declaration)
        text = "" if run is None else run.logs_of(name)
        if text:
            report.sections.append(("evalmany logs", text))
    return report


@pytest.hookimpl(wrapper=True)
def pytest_runtest_call(item: pytest.Item) -> Generator[None, None, None]:
    """Records the trial counts of a case as the property `trials` of its test, when it is done.

    The verbose word of the test and the JUnit report (`user_properties`) show it. It is there
    also when the test failed: the message of the failure starts with the same counts.
    """
    __tracebackhide__ = True
    try:
        return (yield)
    finally:
        _record_trials(item)


def _record_trials(item: pytest.Item) -> None:
    found = test_of(item)
    if found is None or found[1] == CHECKS_TEST:
        return
    declaration, name = found
    run = item.config.stash[REGISTRY].runs.get(declaration)
    # A plugin that runs the test again calls this hook again: keep one property.
    item.user_properties[:] = [pair for pair in item.user_properties if pair[0] != _TRIALS]
    trials = None if run is None else run.trials_of(name)
    if trials is not None:
        item.user_properties.append((_TRIALS, trials))


@pytest.hookimpl(wrapper=True)
def pytest_report_teststatus(
    report: pytest.CollectReport | pytest.TestReport, config: pytest.Config
) -> Generator[None, Any, Any]:
    """Adds the trial counts to the verbose word of a case that passed.

    `test_classify.py::test_crash PASSED (2/3 trials passed)`: a case that passed 2 of 3 trials does
    not look like one that passed 3 of 3. The message of a failed case starts with the same counts.
    """
    status = yield
    if not isinstance(report, pytest.TestReport) or report.when != "call" or not report.passed:
        return status
    trials = dict(report.user_properties).get(_TRIALS)
    if isinstance(trials, str) and isinstance(status[2], str) and status[2]:
        return status[0], status[1], f"{status[2]} ({trials})"
    return status


@pytest.hookimpl(tryfirst=True)
def pytest_sessionfinish(session: pytest.Session) -> None:
    """Ends the runs, and fails a session that passed when a run has a problem."""
    registry = session.config.stash[REGISTRY]
    registry.close(interrupted=session.exitstatus == pytest.ExitCode.INTERRUPTED)
    # A pytest-xdist worker is a session of its own, and the controller does not take its exit
    # status. The worker gives the problems to the controller, which fails its own session.
    worker_output = getattr(session.config, "workeroutput", None)
    if worker_output is not None:
        worker_output[_WORKER_PROBLEMS] = list(registry.problems)
        worker_output[_WORKER_SKIPPED] = list(registry.skipped_nodes)
        worker_output[_WORKER_PARTIALS] = registry.partials
    else:
        registry.resolve_partials()
    if registry.problems and session.exitstatus == pytest.ExitCode.OK:
        session.exitstatus = pytest.ExitCode.TESTS_FAILED


@pytest.hookimpl(optionalhook=True)
def pytest_testnodedown(node: Any, error: object) -> None:
    output = getattr(node, "workeroutput", {})
    registry = node.config.stash[REGISTRY]
    registry.problems.extend(
        f"[{node.gateway.id}] {line}" for line in output.get(_WORKER_PROBLEMS, [])
    )
    registry.receive_worker(
        node.gateway.id, output.get(_WORKER_SKIPPED, []), output.get(_WORKER_PARTIALS, [])
    )


def pytest_terminal_summary(
    terminalreporter: pytest.TerminalReporter, config: pytest.Config
) -> None:
    problems = config.stash[REGISTRY].problems
    if not problems:
        return
    terminalreporter.section("evalmany", red=True, bold=True)
    for line in problems:
        terminalreporter.line(line, red=True)
