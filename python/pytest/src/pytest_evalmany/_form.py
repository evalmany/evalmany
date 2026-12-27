"""The test form in pytest: the marks, the collection of the cases, and the body as trials.

`describe_eval` marks a module or a class, and each test function in it is one case. This module
reads the marks when pytest has made the items (`pytest_pycollect_makeitem`), groups the cases of
each eval in collection order and adds the `set checks` test (`pytest_collection_modifyitems`),
and runs the body of a test as its trials (`run_item`, which `pytest_pyfunc_call` calls). The
fixtures `eval_run` and `eval_score` find the trial that runs through a context variable. This
module is part of the plugin, so pytest must not rewrite its assertions: PYTEST_DONT_REWRITE
"""

from __future__ import annotations

import contextlib
import contextvars
import inspect
import types
from collections.abc import Awaitable, Callable, Coroutine, Sequence
from dataclasses import dataclass
from typing import Any, Concatenate, NoReturn, TypeGuard, TypeVar, cast, overload
from unittest import TestCase

import pytest

from evalmany.core import EvalCase, Score, Scorer
from evalmany.core.adapter import (
    CHECKS_TEST,
    Body,
    CaseMarks,
    EvalSettings,
    EvalTestContext,
    create_eval_suite,
    misuse,
)
from evalmany.core.util import describe_value
from pytest_evalmany._runs import (
    BINDING,
    Binding,
    Declaration,
    item_location,
    run_of,
    settle,
)

# The marks that `describe_eval` and `eval_case` make. Marks are the way to put data on a module,
# a class or a test in pytest, and `pytest.mark` accepts any name once the plugin registers it.
EVAL_MARK = "evalmany_eval"
CASE_MARK = "evalmany_case"

# The trial that runs in this thread or asyncio task. The body sets it, and `eval_run` and
# `eval_score` read it. A thread of a trial that timed out goes on in the background, and its later
# calls then reach its own ended trial, never the trial that runs now.
CURRENT: contextvars.ContextVar[EvalTestContext] = contextvars.ContextVar("evalmany_trial")


@dataclass(frozen=True, slots=True, eq=False)
class EvalDeclaration:
    """What `describe_eval` puts in its mark: the checked options of the eval and its location."""

    settings: EvalSettings
    # The file and line of the call of `describe_eval`.
    location: tuple[str, int]


@dataclass(frozen=True, slots=True, eq=False)
class Case:
    """A test function of a module or class that `describe_eval` marks."""

    # The module or the class that carries the mark. It is the eval: one eval, one run.
    owner: pytest.Collector
    case_id: str
    marks: CaseMarks


# The place of the `Case` in the stash of a test item of the test form.
CASE = pytest.StashKey[Case]()
# Only the Python collector visits test functions; a doctest module can share its node ID.
TEST_MODULE = pytest.StashKey[bool]()
# The class object pytest gave the collection hook. A synthetic collector name need not name it.
CLASS_SOURCE = pytest.StashKey[type[object]]()
# The unfiltered children of an eval's collector; None means that collection failed.
COLLECTED = pytest.StashKey[tuple[pytest.Item | pytest.Collector, ...] | None]()
# A marked scope's settings and its selectable set-check test, if any.
OWNER = pytest.StashKey[tuple[EvalDeclaration, pytest.Function | None]]()


def eval_mark(settings: EvalSettings, location: tuple[str, int]) -> pytest.MarkDecorator:
    """The mark of `describe_eval`."""
    make: Any = getattr(pytest.mark, EVAL_MARK)
    mark: pytest.MarkDecorator = make(declaration=EvalDeclaration(settings, location))
    return mark


def case_mark(marks: CaseMarks) -> pytest.MarkDecorator:
    """The mark of `eval_case`."""
    make: Any = getattr(pytest.mark, CASE_MARK)
    mark: pytest.MarkDecorator = make(marks=marks)
    return mark


def register_markers(config: pytest.Config) -> None:
    """Tells pytest the marks of the plugin, so that `--strict-markers` accepts them."""
    config.addinivalue_line(
        "markers",
        f"{EVAL_MARK}(declaration): set by describe_eval on a module or class: each test in it is "
        "a case of one eval",
    )
    config.addinivalue_line(
        "markers",
        f"{CASE_MARK}(marks): set by eval_case on a test: the tags, metadata, skip and xfail of "
        "its case",
    )


# --- collection ------------------------------------------------------------------------------


def closest_mark(node: pytest.Collector | pytest.Item, name: str) -> tuple[Any, pytest.Mark] | None:
    """The mark with this name that is closest to the node, and the node that carries it.

    pytest lists the marks of a test from the test up to its class and its module, and the marks
    of one class from its base classes to the class itself. So the closest mark is the last mark
    of the nearest node that has one: a test beats its class, a class beats its module, and a
    class beats the base class that it inherits a mark from.
    """
    found: tuple[Any, pytest.Mark] | None = None
    for carrier, mark in node.iter_markers_with_node(name):
        if found is None or carrier is found[0]:
            found = (carrier, mark)
    return found


def read_marks(collector: pytest.Collector, name: str, obj: object, result: object) -> None:
    """Reads the marks of a test function that a module or class of an eval holds.

    `result` is what pytest made for the name: an item, a list of items, or something else. This
    refuses a mark that does not combine with trials, and a wrong mark, when pytest collects the
    module: the session then stops, as for a module that does not import. A plugin may have
    replaced an item by an item of a subclass of `pytest.Function` (pytest-asyncio does that for a
    coroutine function), so the check is `isinstance`.
    """
    if isinstance(collector, pytest.Module) and TEST_MODULE not in collector.stash:
        collector.stash[TEST_MODULE] = True
    _refuse_on_function(collector, name, obj)
    items = result if isinstance(result, list) else [result]
    for item in items:
        if isinstance(item, pytest.Function):
            _read_marks(collector, item)
        elif isinstance(item, pytest.Class) and isinstance(obj, type):
            item.stash[CLASS_SOURCE] = obj


def check_collected(collector: pytest.Collector, report: pytest.CollectReport) -> None:
    """Capture the native children and expose `set checks` before node-ID matching."""
    if not isinstance(collector, pytest.Module | pytest.Class):
        return
    # Native collectors load their marks during collection. Do not access `obj` for a file
    # that --lf did not collect: that would import the file and mistake it for an empty eval.
    found = closest_mark(collector, EVAL_MARK)
    if found is None:
        return
    if isinstance(collector, pytest.Module):
        if TEST_MODULE not in collector.stash:
            return
    elif not _is_case_class(collector):
        return
    carrier, mark = found
    if report.passed:
        for child in report.result:
            if isinstance(child, pytest.Function) and CASE not in child.stash:
                _fail(
                    report,
                    f"{child.nodeid}: function collected for describe_eval without a case. "
                    "Return the function from pytest_pycollect_makeitem to expose its marks",
                )
                break
        if report.passed and carrier is collector:
            _check_owner(collector, report)
    collector.stash[COLLECTED] = None if report.failed else tuple(report.result)
    if report.passed and carrier is collector:
        declared = cast("EvalDeclaration", mark.kwargs["declaration"])
        checks = _checks_item(collector, declared.location) if declared.settings.checks else None
        collector.stash[OWNER] = (declared, checks)
        if checks is not None:
            report.result.append(checks)


def _is_case_class(collector: pytest.Collector) -> TypeGuard[pytest.Class]:
    return isinstance(collector, pytest.Class) and not issubclass(
        collector.stash.get(CLASS_SOURCE, object), TestCase
    )


def _check_owner(collector: pytest.Module | pytest.Class, report: pytest.CollectReport) -> None:
    """Refuse multiple declarations on the nearest marked scope."""
    marks = _eval_marks(collector.obj)
    if len(marks) > 1:
        _fail(
            report,
            f"describe_eval marks {collector.nodeid} {len(marks)} times. A module or a class is "
            "one eval, so it takes one mark. Put each other eval in a class of its own",
        )


def _fail(report: pytest.CollectReport, message: str) -> None:
    report.outcome = "failed"
    report.longrepr = message


def _eval_marks(obj: object) -> list[Any]:
    """The `describe_eval` marks of the closest place that declares any.

    A module or a function declares its marks in its own `pytestmark`: one mark, or a list. A class
    declares its own, and has the marks of its base classes too. The closest class that declares a
    mark is the one that counts, as in `closest_mark`: a base class with a mark of its own, and a
    derived class that sets another, do not add up.
    """
    for declarer in obj.__mro__ if isinstance(obj, type) else [obj]:
        declared = vars(declarer).get("pytestmark", [])
        marks = [
            mark
            for mark in (declared if isinstance(declared, list) else [declared])
            if getattr(mark, "name", None) == EVAL_MARK
        ]
        if marks:
            return marks
    return []


def _refuse_on_function(collector: pytest.Collector, name: str, obj: object) -> None:
    """`describe_eval` marks a module or a class. A function that carries it is a mistake."""
    if isinstance(obj, types.FunctionType) and _eval_marks(obj):
        raise collector.CollectError(
            f"describe_eval marks a module or a class, and {name} is a function. Put the mark in "
            "`pytestmark` of the module, or on the class that holds the tests"
        )


def _read_marks(collector: pytest.Collector, item: pytest.Function) -> None:
    """Makes a `Case` of the test item when it belongs to an eval, and puts it in the stash."""
    found = closest_mark(collector, EVAL_MARK)
    if found is None:
        return
    node, _ = found
    # The node that carries the mark is a module or a class: they collect tests.
    owner = cast("pytest.Collector", node)
    prefix = f"{owner.nodeid}::"
    case_id = item.nodeid[len(prefix) :] if item.nodeid.startswith(prefix) else item.name
    try:
        marks = _marks_of(item)
    except (TypeError, ValueError) as error:
        raise collector.CollectError(f"{item.nodeid}: {error}") from None
    item.stash[CASE] = Case(owner, case_id, marks)


def native_xfail_message(item: pytest.Item) -> str | None:
    binding = item.stash.get(BINDING, None)
    if binding is None or item.get_closest_marker("xfail") is None:
        return None
    fix = (
        "Remove the xfail mark from set checks"
        if binding.name == CHECKS_TEST
        else 'Use eval_case(xfail="reason") to mark a known failure'
    )
    return f"{item.nodeid}: pytest.mark.xfail does not combine with trials. {fix}"


def _marks_of(item: pytest.Function) -> CaseMarks:
    """The marks of the case of a test: from an `EvalCase` parameter, or from `eval_case`.

    A test has one source. Two sources would need a rule for each field, and a rule that a person
    has to remember is a mistake waiting to happen.
    """
    callspec = getattr(item, "callspec", None)
    params = [] if callspec is None else list(callspec.params.values())
    cases = [value for value in params if isinstance(value, EvalCase)]
    found = closest_mark(item, CASE_MARK)
    if len(cases) > 1:
        raise TypeError(
            "the test has more than one EvalCase parameter; a case has one set of marks"
        )
    if cases and found is not None:
        raise TypeError(
            "the marks come from an EvalCase parameter and from eval_case: give them in one place"
        )
    if found is not None:
        marks: CaseMarks = found[1].kwargs["marks"]
        return marks
    if cases:
        case = cases[0]
        return CaseMarks(case.tags, case.metadata, case.skip, case.xfail)
    return CaseMarks()


def bind_cases(
    scopes: Sequence[pytest.Collector],
    items: list[pytest.Item],
    failed_nodes: set[str],
) -> list[tuple[str, Declaration]]:
    """Bind admitted tests to the checked inventories of scopes pytest visited."""
    declarations: list[tuple[str, Declaration]] = []
    if not scopes:
        return declarations
    admitted = set(items)
    incomplete: set[pytest.Collector] = set()
    sampled_out: list[pytest.Item] = []
    for owner in scopes:
        members = _owned_cases(owner, failed_nodes)
        bound = None if members is None else _bind_owner(owner, members, admitted)
        if bound is None:
            incomplete.add(owner)
        else:
            declarations.append((str(owner.path), bound[0]))
            sampled_out.extend(bound[1])
    if incomplete:
        _deselect_incomplete(items, incomplete)
    _deselect(items, sampled_out)
    return declarations


def _bind_owner(
    owner: pytest.Collector, members: Sequence[pytest.Function], admitted: set[pytest.Item]
) -> tuple[Declaration, list[pytest.Function]] | None:
    """Bind the tests of one eval. Also return the admitted tests that `sample` took out."""
    if not members:
        _report_bad_inventory(
            owner,
            f"describe_eval marks {owner.nodeid}, and it has no case owned by that scope. "
            "Add a test outside separately marked descendants, or remove the outer mark",
        )
        return None
    declared, checks = owner.stash[OWNER]
    settings = declared.settings
    cases = [(member.stash[CASE].case_id, member.stash[CASE].marks) for member in members]
    try:
        suite = create_eval_suite(settings, cases, case_paths=[member.nodeid for member in members])
    except (TypeError, ValueError) as error:
        # pytest.exit() inherits from Exception, so core can wrap it as a metadata read error.
        if isinstance(error.__cause__, pytest.exit.Exception):
            raise error.__cause__ from None
        _report_bad_inventory(owner, str(error))
        return None
    declaration = Declaration(
        name=settings.name,
        eval_name=settings.name,
        labels=settings.options.labels,
        location=declared.location,
        make_suite=suite.new_session,
        redact_labels=suite.diagnostic_labels if settings.options.redact is not None else None,
    )
    kept = {test.name for test in suite.cases}
    sampled_out: list[pytest.Function] = []
    for member in members:
        if member not in admitted:
            continue
        if member.stash[CASE].case_id in kept:
            _bind(member, declaration, member.stash[CASE].case_id)
        else:
            sampled_out.append(member)
    if checks is not None and checks in admitted:
        _bind(checks, declaration, CHECKS_TEST)
    return declaration, sampled_out


def _report_bad_inventory(owner: pytest.Collector, problem: str) -> None:
    owner.ihook.pytest_collectreport(
        report=pytest.CollectReport(owner.nodeid, "failed", problem, [])
    )


def _owned_cases(owner: pytest.Collector, failed_nodes: set[str]) -> list[pytest.Function] | None:
    """Read the owner's native tree, collecting only unopened classes that belong to it."""
    members: list[pytest.Function] = []
    pending: list[pytest.Item | pytest.Collector] = [owner]
    while pending:
        node = pending.pop()
        if isinstance(node, pytest.Function):
            case = node.stash.get(CASE, None)
            if case is not None and case.owner is owner:
                members.append(node)
        elif isinstance(node, pytest.Collector) and (node is owner or _is_case_class(node)):
            if node is not owner and any(mark.name == EVAL_MARK for mark in node.own_markers):
                continue
            if isinstance(node, pytest.Class) and node.nodeid in failed_nodes:
                return None
            if COLLECTED not in node.stash:
                # A separately marked class is not part of the inventory, even when pytest
                # has not opened it and its own_markers are not populated yet.
                source = node.stash.get(CLASS_SOURCE, None)
                if source is not None and _eval_marks(source):
                    continue
                node.ihook.pytest_collectstart(collector=node)
                report = node.ihook.pytest_make_collect_report(collector=node)
                if not report.passed:
                    node.ihook.pytest_collectreport(report=report)
                if report.failed:
                    return None
            children = node.stash.get(COLLECTED, None)
            if children is None:
                return None
            pending.extend(reversed(children))
    return members


def _deselect_incomplete(items: list[pytest.Item], incomplete: set[pytest.Collector]) -> None:
    """Even with --continue-on-collection-errors, do not run a truncated eval."""
    dropped: list[pytest.Item] = []
    for item in items:
        case = item.stash.get(CASE, None)
        owner = case.owner if case is not None else item.parent
        if (
            owner is not None
            and owner in incomplete
            and (case is not None or item is owner.stash[OWNER][1])
        ):
            dropped.append(item)
    _deselect(items, dropped)


def _deselect(items: list[pytest.Item], dropped: Sequence[pytest.Item]) -> None:
    """Remove the tests from the session and report them as deselected, as `-k` does."""
    if dropped:
        gone = set(dropped)
        items[:] = [item for item in items if item not in gone]
        dropped[0].config.hook.pytest_deselected(items=dropped)


def _bind(item: pytest.Function, declaration: Declaration, name: str) -> None:
    function = item.obj
    item.stash[BINDING] = Binding(
        declaration, name, is_async=inspect.iscoroutinefunction(function), function=function
    )


def _checks_item(owner: pytest.Collector, location: tuple[str, int]) -> pytest.Function:
    """The test for the set checks of an eval: a test of its module or class, named `set checks`."""

    def checks() -> None:
        """The set checks of the eval. The plugin runs them: `pytest_pyfunc_call`."""

    # pytest takes the location of a test from the code of its function: the line of the call of
    # `describe_eval`, as for the tests of `eval_suite`.
    filename, lineno = location
    checks.__code__ = checks.__code__.replace(co_filename=filename, co_firstlineno=lineno)
    return pytest.Function.from_parent(owner, name=CHECKS_TEST, callobj=checks)


# --- running ---------------------------------------------------------------------------------


def run_item(item: pytest.Function, binding: Binding) -> None:
    """Runs a test of the test form: the body as its trials, or the set checks."""
    __tracebackhide__ = True
    declaration = binding.declaration
    run = run_of(item.config, declaration)
    if binding.name == CHECKS_TEST:
        settle(run.run_test(CHECKS_TEST), declaration.location)
    else:
        settle(run.run_test(binding.name, body_of(item, binding)), item_location(item))


def body_of(item: pytest.Function, binding: Binding) -> Body:
    """The body of the core for a test function: it calls the function with the fixture values.

    Each trial calls the function again with the same values, as pytest set them up once. The body
    makes the context of its trial current, so that `eval_run` and `eval_score` find it. A
    `pytest.skip` in the function skips the case. An `async def` function runs on the event loop of
    the suite. A `def` function runs in a worker thread, where `eval_run` and `eval_score` block
    it. A `def` function that returns an awaitable (it called an async function and did not await
    it, or a decorator hides that the function is `async def`) ends the trial in `error`: nothing
    would await it.
    """
    function = binding.function
    arguments = {
        parameter.name: item.funcargs[parameter.name]
        for parameter in inspect.signature(function).parameters.values()
        if parameter.kind
        in (inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY)
        and parameter.default is inspect.Parameter.empty
        and parameter.name in item.funcargs
    }
    if binding.is_async:

        async def run_async(context: EvalTestContext) -> None:
            token = CURRENT.set(context)
            try:
                await function(**arguments)
            except pytest.skip.Exception as skipped:
                context.skip(skipped.msg or "")
            except pytest.xfail.Exception:
                raise _body_xfail() from None
            finally:
                # Python 3.11 cannot recover a task's context when forced cleanup closes it.
                with contextlib.suppress(ValueError):
                    CURRENT.reset(token)

        return run_async

    def run_sync(context: EvalTestContext) -> None:
        __tracebackhide__ = True
        token = CURRENT.set(context)
        try:
            result = function(**arguments)
            if inspect.isawaitable(result):
                _refuse_awaitable(binding.name, result)
        except pytest.skip.Exception as skipped:
            context.skip(skipped.msg or "")
        except pytest.xfail.Exception:
            raise _body_xfail() from None
        finally:
            CURRENT.reset(token)

    return run_sync


def _body_xfail() -> TypeError:
    return misuse(
        TypeError('pytest.xfail() is not supported in an eval body; use eval_case(xfail="reason")')
    )


# --- the fixtures ----------------------------------------------------------------------------
#
# `eval_run` and `eval_score` have one form for a `def` test and one for an `async def` test, so
# that a type checker knows what a call gives: a value, or a coroutine that gives it. pytest passes
# a fixture by its name, so the plugin makes the form of the test (`fixture_binding`), and the user
# writes the same form as the type of the parameter. `evalmany.pytest` exports the four classes.


_Input = TypeVar("_Input")
_Output = TypeVar("_Output")


class RunFixture:
    """The fixture `eval_run` in a `def` test: `eval_run(input)` calls the task and blocks.

    It returns the output of the task as the task gives it. The type is `Any`: pytest passes the
    fixture by its name, so no type checker knows the task of the eval. Pass the task to `typed`
    to get its types: `run = eval_run.typed(capital)`, then `run("France")` is a `str`.
    """

    __slots__ = ()

    def __call__(self, input: Any) -> Any:
        __tracebackhide__ = True
        return _current("eval_run").run_from_thread(input)

    @overload
    def typed(
        self, task: Callable[Concatenate[_Input, ...], Awaitable[_Output]]
    ) -> Callable[[_Input], _Output]: ...

    @overload
    def typed(
        self, task: Callable[Concatenate[_Input, ...], _Output | Awaitable[_Output]]
    ) -> Callable[[_Input], _Output]: ...

    def typed(self, task: Callable[..., Any]) -> Callable[[Any], Any]:
        """This fixture with the types of `task`: the input it takes and the output it gives.

        `task` must be the same object as the task of the eval (`is`). The call raises an error
        when it is not, so the types cannot differ from what `eval_run` calls.
        """
        __tracebackhide__ = True
        _require_task_of_eval("eval_run.typed", task)
        return self


class AsyncRunFixture:
    """The fixture `eval_run` in an `async def` test: `eval_run(input)` gives an awaitable.

    Await it: `output = await eval_run("France")`. A call that the test does not await ends the
    trial in `error`. `typed(task)` gives it the types of the task, as for `RunFixture`.
    """

    __slots__ = ()

    def __call__(self, input: Any) -> Coroutine[Any, Any, Any]:
        __tracebackhide__ = True
        return _current("eval_run").run(input)

    @overload
    def typed(
        self, task: Callable[Concatenate[_Input, ...], Awaitable[_Output]]
    ) -> Callable[[_Input], Coroutine[Any, Any, _Output]]: ...

    @overload
    def typed(
        self, task: Callable[Concatenate[_Input, ...], _Output | Awaitable[_Output]]
    ) -> Callable[[_Input], Coroutine[Any, Any, _Output]]: ...

    def typed(self, task: Callable[..., Any]) -> Callable[[Any], Coroutine[Any, Any, Any]]:
        """This fixture with the types of `task`: the input it takes and the output it gives."""
        __tracebackhide__ = True
        _require_task_of_eval("eval_run.typed", task)
        return self


class ScoreFixture:
    """The fixture `eval_score` in a `def` test: `eval_score(scorer, output, expected=None)`.

    It runs one scorer, blocks and returns the score. A score that does not pass raises an
    `AssertionError`, so the trial fails.
    """

    __slots__ = ()

    def __call__(self, scorer: Scorer[Any, Any, Any], output: Any, expected: Any = None) -> Score:
        __tracebackhide__ = True
        return _current("eval_score").score_from_thread(scorer, output, expected)


class AsyncScoreFixture:
    """The fixture `eval_score` in an `async def` test: `eval_score(scorer, output, expected=None)`.

    It runs one scorer and gives a coroutine of the score: `await eval_score(exact, output)`. A
    score that does not pass raises an `AssertionError` when the test awaits it. A call that the
    test does not await ends the trial in `error`.
    """

    __slots__ = ()

    def __call__(
        self, scorer: Scorer[Any, Any, Any], output: Any, expected: Any = None
    ) -> Coroutine[Any, Any, Score]:
        __tracebackhide__ = True
        return _current("eval_score").score(scorer, output, expected)


def _current(call: str) -> EvalTestContext:
    __tracebackhide__ = True
    context = CURRENT.get(None)
    if context is None:
        raise misuse(
            RuntimeError(
                f"{call}: no trial of this thread or task is running. Call it in the test "
                "function, while the test runs. A thread that you start does not get the trial: "
                "run it with `contextvars.copy_context().run(...)`, or use `asyncio.to_thread`"
            )
        )
    return context


def _require_task_of_eval(call: str, task: object) -> None:
    __tracebackhide__ = True
    if task is not _current(call).task:
        raise misuse(
            TypeError(
                f"{call}: {describe_value(task)} is not the task of this eval. "
                "Pass the `task` that `describe_eval` got"
            )
        )


def _refuse_awaitable(name: str, result: Any) -> NoReturn:
    """Ends the trial of a `def` test that returned an awaitable, and closes a coroutine."""
    __tracebackhide__ = True
    if inspect.iscoroutine(result):
        result.close()
    raise misuse(
        TypeError(
            f'the test "{name}" is a `def` function and it returned an awaitable, which nothing '
            "awaits: declare the test with `async def`, and `await eval_run(...)` in it"
        )
    )


def fixture_binding(request: pytest.FixtureRequest, name: str) -> Binding:
    """The binding of the test that asks for the fixture `eval_run` or `eval_score`.

    The fixtures work only in a case of an eval: a test of a module or class that `describe_eval`
    marks. In another test they fail the setup, with a message that says so.
    """
    binding: Binding | None = request.node.stash.get(BINDING, None)
    if binding is None or binding.name == CHECKS_TEST:
        pytest.fail(
            f'the fixture "{name}" works in a test of a module or class that describe_eval marks, '
            f"and {request.node.nodeid} is not one",
            pytrace=False,
        )
    return binding
