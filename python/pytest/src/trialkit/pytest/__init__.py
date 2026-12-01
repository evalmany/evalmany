"""pytest adapter for trialkit.

The test form: `describe_eval` marks a module or a class, each test function in it is one case, and
its body runs as the trials of the case. The tests call the task through the fixture `eval_run`
and score its output with the fixture `eval_score`. Annotate them with `RunFixture` and
`ScoreFixture` in a `def` test, and with `AsyncRunFixture` and `AsyncScoreFixture` in an
`async def` test. The definition form: `eval_suite` makes one test for each case of an
`EvalDefinition`, and a last test for its set checks. A suite that gets no `reporters` writes one
JSON Lines file for each run to `eval-results/`.
"""

from __future__ import annotations

import functools
import sys
from collections.abc import Callable, Mapping, Sequence
from typing import Any

import pytest
from pytest_trialkit._form import (
    AsyncRunFixture,
    AsyncScoreFixture,
    RunFixture,
    ScoreFixture,
    case_mark,
    eval_mark,
)
from pytest_trialkit._runs import (
    DECLARATION_ATTRIBUTE,
    TEST_PARAMETER,
    Declaration,
    run_of,
    settle,
)
from trialkit.core import (
    CasePredicate,
    EvalDefinition,
    PartialChecks,
    Reporter,
    SetCheck,
    Task,
    Verdict,
    jsonl_file,
)
from trialkit.core.adapter import (
    DEFAULT_TRIAL_TIMEOUT_MS,
    CaseMarks,
    Metadata,
    Suite,
    check_case_marks,
    create_suite,
    eval_settings,
)
from trialkit.core.util import is_plain_object

__all__ = [
    "AsyncRunFixture",
    "AsyncScoreFixture",
    "RunFixture",
    "ScoreFixture",
    "describe_eval",
    "eval_case",
    "eval_suite",
]


def _recorded(reporters: Sequence[Reporter] | None) -> Sequence[Reporter]:
    """The reporters of a suite: those given, or a JSON Lines file for each run in `eval-results/`
    when none are given (`None`). `[]` records nothing.
    """
    return [jsonl_file(dir="eval-results")] if reporters is None else reporters


def describe_eval(  # noqa: PLR0913 - the options of the eval: one keyword for each
    name: str,
    *,
    task: Task[Any, Any],
    trials: int | None = 1,
    verdict: Verdict | None = "all",
    early_stop: bool | None = True,
    error_retries: int | None = 0,
    checks: Sequence[SetCheck] | None = (),
    reporters: Sequence[Reporter] | None = None,
    trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
    run_timeout_ms: int | None = None,
    max_errors: int | None = None,
    labels: Mapping[str, str] | None = None,
    config: Mapping[str, Any] | None = None,
    filter: CasePredicate | None = None,
    partial_checks: PartialChecks | None = "skip",
    token_budget: int | None = None,
) -> pytest.MarkDecorator:
    """Returns the mark of an eval in the test form: one module or one class, one eval, one run.

    Put it in `pytestmark` of a test module, or on a test class as a decorator. Each test function
    of the module or class is one case, in the order of collection, and the body of the test runs as
    the trials of its case. The test calls the task with the fixture `eval_run`:

    ```python
    pytestmark = describe_eval("classify", task=classify, trials=3, verdict="majority")


    def test_double_charge(eval_run):
        assert eval_run("I was charged twice.") == "billing"
    ```

    `name` is the eval name, and it is also the id of the dataset. Each option may be `None`: that
    is its default.

    - `task`: the function that `eval_run(input)` calls: `(input)` or `(input, ctx)`, a plain
      or a coroutine function. It is the entry of your app, so it needs no wrapper.
    - `trials`, `verdict`, `early_stop` and `error_retries`: the trial policy, with the names and
      the defaults of the fields of `EvalDefinition`: one trial, verdict `"all"`, early stop, no
      retry of an error. `error_retries` retries only trials that ended in `error`.
    - `checks`: set checks over the cases, for example `rate("pass rate").at_least(0.9)`. Each name
      is unique. They give the eval a last test, `set checks`.
    - `reporters`: receive the events of the run. Default: a JSON Lines file for each run in
      `eval-results/`, as `jsonl_file(dir="eval-results")` writes it. Reporters that you give
      replace that file, and `[]` records nothing.
    - `trial_timeout_ms`, `run_timeout_ms`, `max_errors`, `labels`, `config`, `filter`,
      `partial_checks` and `token_budget`: the options of `start_run`, with the same meaning and
      defaults.

    It checks its options when you call it, so that a wrong option fails the test module when
    pytest imports it, with the line of your code in the traceback. It raises a `TypeError` or a
    `ValueError` as `eval_suite` does. It builds no run state: the plugin makes a run in each pytest
    session. The plugin checks the tests when pytest collects them: the mark on a function, a
    second `describe_eval` on one module or class, a `pytest.mark.xfail` and a wrong mark of a case
    fail the collection of the module.
    """
    __tracebackhide__ = True
    # The file and line of this call: the location that pytest reports for the `set checks` test.
    caller = sys._getframe(1)
    settings = eval_settings(
        name,
        task=task,
        trials=trials,
        verdict=verdict,
        early_stop=early_stop,
        error_retries=error_retries,
        checks=checks,
        reporters=_recorded(reporters),
        trial_timeout_ms=trial_timeout_ms,
        run_timeout_ms=run_timeout_ms,
        max_errors=max_errors,
        labels=labels,
        config=config,
        filter=filter,
        partial_checks=partial_checks,
        token_budget=token_budget,
        # `pytest.fail()` is a failed test: an assertion, not an infrastructure problem.
        assertion_errors=(pytest.fail.Exception,),
    )
    return eval_mark(settings, (caller.f_code.co_filename, caller.f_lineno))


def eval_case(
    *,
    tags: Sequence[str] | None = None,
    metadata: Metadata | None = None,
    skip: str | None = None,
    xfail: str | None = None,
) -> pytest.MarkDecorator:
    """Returns the mark that gives the tags, metadata, `skip` and `xfail` to the case of a test.

    ```python
    @eval_case(tags=["regression"])
    async def test_crash(eval_run):
        assert await eval_run("I see an error on upload.") == "bug"
    ```

    The test must be in a module or class that `describe_eval` marks. The marks are those of
    `EvalCase`, and each may be `None`: that is not given.

    - `tags`: a list or tuple of strings. A set check selects cases by tag.
    - `metadata`: a dict of string, finite-number or boolean values, checked at collection.
    - `skip`: a reason, a non-empty string. The case does not run: its outcome is `skip`, and no set
      check covers it.
    - `xfail`: a reason, a non-empty string. The case is known to fail. A fail becomes `xfail`, and
      the test skips with `xfail: <reason>`. A pass becomes `xpass`: the test passes with a warning
      that tells you to remove the mark. Use it, and not `pytest.mark.xfail`: pytest would invert
      the result after the verdict, which a test with trials cannot do.

    On a class or a module the mark applies to each test in it, and the closest mark wins: it
    replaces the marks that are farther away, and does not merge with them. A parameter of the test
    that is an `EvalCase` gives its marks to its case too. A test gets its marks from one of the
    two, and not from both. The mark checks tags and reasons when called. Metadata is checked at
    collection, when the error can name the test.
    """
    __tracebackhide__ = True
    check_case_marks(tags, None, skip, xfail, "eval_case")
    marks = CaseMarks(
        tags=() if tags is None else tags,
        metadata={} if metadata is None else metadata,
        skip=skip,
        xfail=xfail,
    )
    return case_mark(marks)


def eval_suite(  # noqa: PLR0913 - the options of the suite: one keyword for each
    definition: EvalDefinition[Any, Any, Any],
    *,
    name: str | None = None,
    reporters: Sequence[Reporter] | None = None,
    trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
    run_timeout_ms: int | None = None,
    max_errors: int | None = None,
    concurrency: int | float | None = 1,
    labels: Mapping[str, str] | None = None,
    config: Mapping[str, Any] | None = None,
    filter: CasePredicate | None = None,
    partial_checks: PartialChecks | None = "skip",
    token_budget: int | None = None,
) -> Callable[[str, pytest.Config], None]:
    """Returns the test function of an eval. Assign it to a name that starts with `test` at the
    top level of a test module: `test_triage = eval_suite(definition)`.

    pytest runs it as one test for each case, in dataset order, with the case id as the test id,
    and as a last test, `set checks`, when the eval has set checks. Each pytest session makes its
    own suite: the first test that runs starts its run, and a hook at the end of the session
    finishes it. The plugin keeps `set checks` after the cases of its suite, also when `--ff` or a
    plugin for a random order changed the order. pytest reports the line of this call as the
    location of each test.

    Each option may be `None`: that is its default.

    - `name`: the suite name, in the messages of the adapter. Default: the eval name.
    - `reporters`: receive the events of the run. Default: a JSON Lines file for each run in
      `eval-results/`, as `jsonl_file(dir="eval-results")` writes it. Reporters that you give
      replace that file, and `[]` records nothing.
    - `concurrency`: the number of cases that run at the same time, as in `run_eval`. Default: 1.
    - `trial_timeout_ms`, `run_timeout_ms`, `max_errors`, `labels`, `config`, `filter`,
      `partial_checks` and `token_budget`: the options of `start_run`, with the same meaning and
      defaults.

    Raises what `create_suite` of `trialkit.core.adapter` raises, so that a wrong eval or option
    fails the test module when pytest collects it, with the line of your code in the traceback, and
    not each of its tests. See `create_suite` for the list.
    """
    __tracebackhide__ = True
    # The file and line of this call: the location that pytest reports for each test.
    caller = sys._getframe(1)
    recording = _recorded(reporters)
    # Use one copy for collection and both run factories. Leave invalid containers for validation.
    if labels is None:
        labels = {}
    elif is_plain_object(labels):
        labels = dict(labels)
    build = functools.partial(
        create_suite,
        definition,
        name=name,
        trial_timeout_ms=trial_timeout_ms,
        run_timeout_ms=run_timeout_ms,
        max_errors=max_errors,
        concurrency=concurrency,
        labels=labels,
        config=config,
        filter=filter,
        partial_checks=partial_checks,
        token_budget=token_budget,
    )
    # This call checks the definition and the options, so that a wrong declaration fails the test
    # module when pytest collects it. Its suite only gives the names of the tests, and nothing keeps
    # it: the declaration has no run state, and each pytest session makes its own suite.
    names = build(reporters=recording)

    def make_suite(outcomes: Reporter) -> Suite:
        return build(reporters=[*recording, outcomes])

    def make_worker_suite(outcomes: Reporter) -> Suite:
        return build(concurrency=1, reporters=[*recording, outcomes])

    declaration = Declaration(
        name=names.name,
        eval_name=definition.name,
        labels=labels,
        cases=tuple(case.id for case in definition.dataset.cases if case.skip is None),
        location=(caller.f_code.co_filename, caller.f_lineno),
        make_suite=make_suite,
        make_worker_suite=make_worker_suite,
        look_ahead=concurrency is not None and concurrency != 1,
    )

    def run_test(trialkit_test: str, pytestconfig: pytest.Config) -> None:
        # The name of the first parameter is `TEST_PARAMETER`.
        __tracebackhide__ = True
        settle(run_of(pytestconfig, declaration).run_test(trialkit_test), declaration.location)

    run_test.__doc__ = f"A test of the eval suite {declaration.name}: one case, or the set checks."
    # pytest takes the location of a test from the code of its function. Without this, the location
    # of each test is the line of `run_test` in this file: `-rs`, JUnit and an IDE show that line.
    filename, lineno = declaration.location
    run_test.__code__ = run_test.__code__.replace(co_filename=filename, co_firstlineno=lineno)
    setattr(run_test, DECLARATION_ATTRIBUTE, declaration)
    ids = [pytest.param(test.name, id=test.name) for test in names.tests]
    return pytest.mark.parametrize(TEST_PARAMETER, ids)(run_test)
