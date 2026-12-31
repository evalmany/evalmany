"""The runs of the eval suites of one pytest session.

A pytest test is a normal function, and the tests of a suite from `evalmany.core.adapter` are
coroutines. `Declaration` is what `eval_suite` records when pytest imports a test module, and what
the plugin builds for a module or class that `describe_eval` marks: the ids of its cases, and the
way to make the suite. It holds no run state. `SuiteRun` makes the suite for one session and
runs its tests on an event loop of its own. `Registry` keeps the runs of one session. This module
is part of the plugin, so pytest must not rewrite its assertions: PYTEST_DONT_REWRITE
"""

from __future__ import annotations

import asyncio
import json
import os
import threading
import warnings
from collections.abc import Callable, Collection, Coroutine, Iterable, Mapping
from dataclasses import dataclass
from types import ModuleType
from typing import Any, TypeVar, cast

import pytest

from evalmany.core import Attachment, Event, Reporter
from evalmany.core.adapter import (
    LOG_ATTACHMENT,
    Body,
    EvalSuite,
    EvalTest,
    RunnerTest,
    Suite,
    SuiteTest,
    TestReport,
    format_logs,
    is_log_entry,
    named_cases,
    trial_counts,
)
from evalmany.core.util import describe_value, error_message

T = TypeVar("T")

# The name of the parameter of the test function of an eval suite: the name of the test to run.
TEST_PARAMETER = "evalmany_test"
# The attribute of the test function of an eval suite that holds its `Declaration`.
DECLARATION_ATTRIBUTE = "evalmany_declaration"


@dataclass(frozen=True, slots=True, eq=False)
class Declaration:
    """What `eval_suite` records when pytest imports a test module.

    It holds the way to make the `Suite`, and no run state. A `Suite`
    runs each test once and keeps the result for ever, and one process can run several pytest
    sessions on one imported module (`pytest.main()` in a script, a notebook). So each session
    makes its own suite with `make_suite`. Declarations are compared by identity: two declarations
    of one eval are two suites. The plugin builds one for each module or class that `describe_eval`
    marks, when pytest has collected its tests, and `make_suite` then makes an `EvalSuite`.
    """

    # The suite name, for messages.
    name: str
    # History identity uses the eval name, not its display name.
    eval_name: str
    labels: Mapping[str, str]
    # The file and line of the call of `eval_suite` or `describe_eval`. pytest reports it as the
    # location of each test of an eval suite, and of the `set checks` test of an eval.
    location: tuple[str, int]
    # Makes the suite of one session. Its argument is a reporter, which gets the events last.
    make_suite: Callable[[Reporter], Suite | EvalSuite]
    # xdist may assign only part of this suite to a worker, so it must not look ahead.
    make_worker_suite: Callable[[Reporter], Suite | EvalSuite] | None = None
    look_ahead: bool = False
    redact_labels: Callable[[], Mapping[str, str]] | None = None


@dataclass(frozen=True, slots=True, eq=False)
class Binding:
    """What the plugin knows about a test of the test form: its eval, its name and its kind.

    `is_async` is true for a test that is a coroutine function: its `eval_run` and `eval_score`
    give awaitables. The fixtures `eval_run` and `eval_score` read it, and find the trial that runs
    through a context variable (see `pytest_evalmany._form`). `function` is the test function as
    pytest collected it. A plugin may replace `item.obj` when the test runs (pytest-asyncio wraps a
    coroutine function in a function that runs it on its own event loop), so the body calls this
    function.
    """

    declaration: Declaration
    # The case id, or `set checks`.
    name: str
    is_async: bool
    function: Callable[..., Any]


# The place of the `Binding` in the stash of a test item of the test form.
BINDING = pytest.StashKey[Binding]()


def test_of(item: pytest.Item) -> tuple[Declaration, str] | None:
    """The declaration of the eval and the name of the test that the item is, or `None` for a test
    of anything else. The name is a case id, or `set checks`.
    """
    binding = item.stash.get(BINDING, None)
    if binding is not None:
        return binding.declaration, binding.name
    if not isinstance(item, pytest.Function):
        return None
    # Only `eval_suite` sets this attribute, and it sets a `Declaration`. It also parametrizes the
    # function by the name of the test.
    declaration: Declaration | None = getattr(item.function, DECLARATION_ATTRIBUTE, None)
    if declaration is None:
        return None
    return declaration, cast("str", item.callspec.params[TEST_PARAMETER])


def check_declarations(entries: Iterable[tuple[str, Declaration]]) -> None:
    """Refuses two suites of one test file that history would merge. A suite counts once."""
    checked: set[tuple[str, Declaration]] = set()
    identities: dict[tuple[str, str, str], Declaration] = {}
    for file, declaration in entries:
        if (file, declaration) in checked:
            continue
        checked.add((file, declaration))
        labels = json.dumps(dict(declaration.labels), sort_keys=True, separators=(",", ":"))
        identity = (file, declaration.eval_name, labels)
        if (first := identities.get(identity)) is not None:
            redact_labels = declaration.redact_labels or first.redact_labels
            if redact_labels is not None:
                labels = json.dumps(dict(redact_labels()), sort_keys=True, separators=(",", ":"))
            raise pytest.UsageError(
                f"eval {describe_value(declaration.eval_name)} has two suites with the same "
                f"labels {labels} in {file}; give each eval a unique name or labels"
            )
        identities[identity] = declaration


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
    """How a case ended: its trial counts."""

    passes: int
    failures: int
    errors: int


class _Outcomes:
    """A reporter that keeps what the closing step must know: which cases ended, and how."""

    def __init__(self) -> None:
        self.cases: dict[str, _Ended] = {}
        self.logs: dict[str, dict[int, list[Attachment]]] = {}

    async def on_event(self, event: Event) -> None:
        if (
            event["type"] == "AttachmentAdded"
            and event["name"] == LOG_ATTACHMENT
            and is_log_entry(event["value"])
        ):
            entries = self.logs.setdefault(event["caseId"], {}).setdefault(event["trial"], [])
            entries.append(Attachment(event["name"], event["value"]))
        if event["type"] == "CaseCompleted":
            self.cases[event["caseId"]] = _Ended(
                event["passes"], event["failures"], event["errors"]
            )
            if event["outcome"] not in ("fail", "error"):
                self.logs.pop(event["caseId"], None)


def _missing_line(counted: Collection[str], missing: Collection[str]) -> str:
    names = [f'"{case_id}"' for case_id in missing]
    return (
        f"set checks are partial: {len(missing)} of {len(counted)} cases did not run in "
        f"this pytest-xdist worker: {named_cases(names)}. Another worker has them. Run "
        "pytest with `--dist loadfile` to keep the eval's cases and checks on one worker."
    )


Partial = tuple[str, dict[str, str | None], list[str]]


class SuiteRun:
    """One run of a suite, in one pytest session.

    It makes the suite from the declaration, so no session shares a suite with another. The run has
    its own event loop. Each test runs on it, and `close` closes it. The loop is not the current
    loop of the thread. A test runs once: a second call, for example when a plugin retries a failed
    test, gets the first result (see `SuiteTest.run`).

    - `selected`: the names of the tests that the session runs. pytest dropped the others on
      purpose: `-k`, a node id, `--lf` and the like. Default: all tests.
    - `skipped`: names that pytest skipped, shared with the registry as reports arrive.
    - `worker`: this session is a worker of pytest-xdist.
    """

    def __init__(
        self,
        declaration: Declaration,
        *,
        selected: Collection[str] | None = None,
        skipped: Collection[str] | None = None,
        worker: bool = False,
        look_ahead: bool | None = None,
    ) -> None:
        self._selected = None if selected is None else frozenset(selected)
        self._skipped = () if skipped is None else skipped
        self._worker = worker
        self._outcomes = _Outcomes()
        factory = declaration.make_suite
        serial = worker if look_ahead is None else not look_ahead
        if serial and declaration.make_worker_suite is not None:
            factory = declaration.make_worker_suite
        self._background = declaration.look_ahead and factory is declaration.make_suite
        self._suite = factory(self._outcomes)
        if selected is not None:
            self._suite.select(tuple(selected))
        tests: tuple[EvalTest | SuiteTest, ...]
        if isinstance(self._suite, EvalSuite):
            checks = () if self._suite.checks is None else (self._suite.checks,)
            tests = (*self._suite.cases, *checks)
        else:
            tests = self._suite.tests
        self._tests = {test.name: test for test in tests}
        self._runner: asyncio.Runner | None = None
        self._loop_thread: threading.Thread | None = None
        self._partial_cases: tuple[list[str], list[str]] = ([], [])

    def run_test(self, name: str, body: Body | None = None) -> TestReport:
        """Runs the test with this name, and returns what it does.

        A test of the test form (a case of `describe_eval`) runs `body` as its trials. It raises
        what the test raises: an `AssertionError` for a failed case or set check (also for an error
        that the task or the body raised and that is no infrastructure problem), an
        `InfrastructureError` for a case that ended in `error` because the task, a scorer or the
        body raised an infrastructure error, an error of the class that core raised when a call was
        wrong (`misuse`), and a `RuntimeError` for a case that runs after `set checks`.
        """
        __tracebackhide__ = True
        test = self._tests[name]
        if isinstance(test, EvalTest):
            if body is None:
                raise TypeError(f'the test "{name}" of an eval runs a body, and got none')
            return self._call(test.run(body))
        return self._call(test.run())

    def set_test_targets(self, items: Iterable[tuple[str, pytest.Item]]) -> None:
        targets: dict[str, RunnerTest] = {}
        for name, item in items:
            file, separator, _ = item.nodeid.partition("::")
            if file and separator:
                targets[name] = {"runner": "pytest", "file": file, "name": item.nodeid}
        self._suite.set_test_targets(targets)

    def trials_of(self, name: str) -> str | None:
        """The trial counts of the case, as `2/3 trials passed`, once it ended and ran a trial."""
        ended = self._outcomes.cases.get(name)
        if ended is None or ended.passes + ended.failures + ended.errors == 0:
            return None
        return trial_counts(ended.passes, ended.failures, ended.errors)

    def logs_of(self, name: str) -> str:
        """Bounded diagnostics for the trials of a case."""
        lines: list[str] = []
        remaining = 4096
        for trial, entries in self._outcomes.logs.get(name, {}).items():
            for text in format_logs(entries):
                line = f"trial {trial}: {text}"
                size = len(line.encode("utf-16-le", "surrogatepass")) // 2 + 1
                if size > remaining:
                    lines.append("More logs omitted; see source JSONL")
                    return "\n".join(lines)
                lines.append(line)
                remaining -= size
        return "\n".join(lines)

    def close(
        self,
        *,
        report_missing: bool = True,
        interrupted: bool = False,
        owned: set[str] | None = None,
    ) -> list[str]:
        """Ends the run, closes the reporters and the event loop, and returns what fails the suite.

        It returns nothing when no test ran. A worker may defer its missing-case line until the
        controller has collected pytest skips from every worker.
        """
        runner = self._runner
        if runner is None:
            return []
        try:
            lines = self._call(self._suite.close(interrupted=interrupted, owned=owned))
            if self._worker:
                self._partial_cases = self._call(self._suite.partial_cases())
            counted, missing = self.missing() if report_missing else ([], [])
            return [*lines, _missing_line(counted, missing)] if missing else lines
        finally:
            if self._loop_thread is not None:
                runner.get_loop().call_soon_threadsafe(runner.get_loop().stop)
                self._loop_thread.join()
                self._loop_thread = None
            self._runner = None
            runner.close()

    def missing(self) -> tuple[list[str], list[str]]:
        """The selected cases and those absent from a worker's partial set check.

        A check over some of its cases is not a pass. With `-k`, a node id and the like the user
        chose the cases, so the check skips and that is all. In a worker of pytest-xdist the cases
        that this worker did not run are no choice: another worker has them. `Suite.close` cannot
        see them, because a case that did not run has no result. It has the line for a case that
        skipped while it ran. A suite without a skipped set check has no partial check. Cases that
        the dataset marks `skip` never count; pytest skips are also a choice, not a worker split.
        """
        if not self._worker:
            return [], []
        counted = [
            case_id
            for case_id in self._partial_cases[0]
            if (
                (self._selected is None or case_id in self._selected)
                and case_id not in self._skipped
            )
        ]
        counted_ids = set(counted)
        missing = [case_id for case_id in self._partial_cases[1] if case_id in counted_ids]
        return counted, missing

    def _call(self, coroutine: Coroutine[Any, Any, T]) -> T:
        __tracebackhide__ = True
        if self._runner is None:
            # `loop_factory` keeps the runner from making its loop the current loop of the thread.
            self._runner = asyncio.Runner(loop_factory=asyncio.new_event_loop)
            if self._background:
                self._loop_thread = threading.Thread(
                    target=self._runner.get_loop().run_forever,
                    name="evalmany-suite-loop",
                    daemon=True,
                )
                self._loop_thread.start()
        # An error leaves the loop as a value and is raised here, so that its traceback does not
        # show the frames of `asyncio`: pytest shows the message of a failed test, and nothing else.
        if self._loop_thread is None:
            outcome = self._runner.run(_attempt(coroutine))
        else:
            future = asyncio.run_coroutine_threadsafe(_attempt(coroutine), self._runner.get_loop())
            try:
                outcome = future.result()
            except BaseException:
                future.cancel()
                raise
        if isinstance(outcome, _Raised):
            raise outcome.error
        return outcome


def _custom_setup(config: pytest.Config) -> bool:
    """Only pytest's and evalmany's setup hooks have admission covered by our mark checks."""
    for implementation in config.pluginmanager.hook.pytest_runtest_setup.get_hookimpls():
        plugin = implementation.plugin
        module = plugin.__name__ if isinstance(plugin, ModuleType) else type(plugin).__module__
        if module != "pytest_evalmany" and not module.startswith(("_pytest.", "pytest_evalmany.")):
            return True
    return False


class Registry:
    """The runs of the suites of one pytest session, and the problems that closing them found.

    `worker` is true when the session is a worker of pytest-xdist.
    """

    def __init__(self, *, worker: bool, grouped_files: bool = False) -> None:
        self.runs: dict[Declaration, SuiteRun] = {}
        self.problems: list[str] = []
        self._worker = worker
        self._grouped_files = grouped_files
        self.assigned: set[str] | None = set() if worker and not grouped_files else None
        self._selected: dict[Declaration, list[tuple[str, pytest.Item]]] = {}
        self._skipped: dict[Declaration, set[str]] = {}
        self.skipped_nodes: set[str] = set()
        self.partials: list[Partial] = []
        self._worker_partials: list[tuple[str, Partial]] = []
        self._has_custom_setup: bool | None = None

    def select(self, items: Iterable[pytest.Item]) -> None:
        """Keep the admitted candidates in order without reading marks during collection."""
        for item in items:
            found = test_of(item)
            if found is not None:
                declaration, name = found
                self._selected.setdefault(declaration, []).append((name, item))

    def _selection(self, declaration: Declaration) -> tuple[list[str] | None, bool]:
        """Read final marks when an admitted test first starts its suite."""
        items = self._selected.get(declaration)
        look_ahead = not self._worker or self._grouped_files
        if items is None:
            return None, look_ahead
        if look_ahead and self._has_custom_setup is None:
            self._has_custom_setup = _custom_setup(items[0][1].config)
        look_ahead = look_ahead and not self._has_custom_setup
        names: list[str] = []
        for name, item in items:
            if item.get_closest_marker("skip") is not None:
                continue
            names.append(name)
            if not look_ahead or not isinstance(item, pytest.Function):
                continue
            if (
                item.get_closest_marker("skipif") is not None
                or item.get_closest_marker("xfail") is not None
                or set(item.fixturenames) - {TEST_PARAMETER, "pytestconfig", "request"}
            ):
                look_ahead = False
        return names, look_ahead

    def skip(self, declaration: Declaration, name: str, nodeid: str) -> None:
        """Records a case that pytest skipped before it could reach a verdict."""
        self._skipped.setdefault(declaration, set()).add(name)
        self.skipped_nodes.add(nodeid)

    def run_of(self, declaration: Declaration) -> SuiteRun:
        """The run of the declared suite in this session. The first call makes it, and its suite."""
        run = self.runs.get(declaration)
        if run is None:
            selected, look_ahead = self._selection(declaration)
            run = self.runs[declaration] = SuiteRun(
                declaration,
                selected=selected,
                skipped=self._skipped.setdefault(declaration, set()),
                worker=self._worker,
                look_ahead=look_ahead,
            )
            run.set_test_targets(self._selected.get(declaration, ()))
        return run

    def close(self, *, interrupted: bool = False) -> None:
        """Finishes every run, also a run whose `set checks` test did not run (for example after
        `-k` or `-x`), and records what fails each suite. A run that cannot close fails its suite.
        """
        runs, self.runs = self.runs, {}
        for declaration, run in runs.items():
            try:
                owned = None
                if interrupted:
                    owned = {
                        name
                        for name, item in self._selected.get(declaration, ())
                        if item.nodeid not in self.skipped_nodes
                        and (self.assigned is None or item.nodeid in self.assigned)
                    }
                lines = run.close(
                    report_missing=not self._worker, interrupted=interrupted, owned=owned
                )
                if self._worker:
                    counted, missing = run.missing()
                    if missing:
                        nodeids = {
                            name: item.nodeid for name, item in self._selected.get(declaration, ())
                        }
                        self.partials.append(
                            (
                                declaration.name,
                                {name: nodeids.get(name) for name in counted},
                                missing,
                            )
                        )
            except Exception as error:
                lines = [f"the run did not close: {type(error).__name__}: {error_message(error)}"]
            self.problems.extend(f"{declaration.name}: {line}" for line in lines)

    def receive_worker(
        self, worker: str, skipped: Iterable[str], partials: Iterable[Partial]
    ) -> None:
        """Collects worker skips before deciding whether any partial check signals a split."""
        self.skipped_nodes.update(skipped)
        self._worker_partials.extend((worker, partial) for partial in partials)

    def resolve_partials(self) -> None:
        """Reports missing cases after excluding the pytest skips of every worker."""
        for worker, (name, nodes, missing) in self._worker_partials:
            counted = [
                case_id for case_id, nodeid in nodes.items() if nodeid not in self.skipped_nodes
            ]
            remaining = [case_id for case_id in missing if nodes[case_id] not in self.skipped_nodes]
            if remaining:
                self.problems.append(f"[{worker}] {name}: {_missing_line(counted, remaining)}")
        self._worker_partials.clear()


REGISTRY = pytest.StashKey[Registry]()


def run_of(config: pytest.Config, declaration: Declaration) -> SuiteRun:
    """The run of the declared suite in the session of `config`. The test of a suite calls it."""
    __tracebackhide__ = True
    registry = config.stash.get(REGISTRY, None)
    if registry is None:
        raise RuntimeError(
            "the evalmany pytest plugin is not loaded, so no hook can finish the run of the eval "
            "suite. Do not block it (-p no:evalmany). When the environment variable "
            "PYTEST_DISABLE_PLUGIN_AUTOLOAD is set, load it with -p pytest_evalmany."
        )
    return registry.run_of(declaration)


def settle(report: TestReport, location: tuple[str, int]) -> None:
    """Maps the report of a test to pytest. `pytest.skip` raises, so nothing follows it.

    A warning gets the location that the caller gives: `stacklevel` would name a line of the
    adapter, which is not a line of the test or of its declaration. The frame is hidden, so that a
    warning that the user turns into an error shows its message and no frame of the plugin. A skip
    gets its location from `pytest_runtest_makereport`.
    """
    __tracebackhide__ = True
    if report.status == "skip":
        pytest.skip(report.message)
    if report.warning is not None:
        warnings.warn_explicit(report.warning, pytest.PytestWarning, *location)


def item_location(item: pytest.Item) -> tuple[str, int]:
    """The file and the line, counted from 1, where the test of the item is defined."""
    path, line, _ = item.reportinfo()
    return os.fspath(path), (line or 0) + 1
