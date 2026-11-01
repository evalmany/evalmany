"""pytest adapter for trialkit: one test for each case of an eval, and one for its set checks."""

from __future__ import annotations

import functools
import sys
import warnings
from collections.abc import Callable, Mapping, Sequence
from typing import Any

import pytest
from pytest_trialkit.runs import DECLARATION_ATTRIBUTE, TEST_PARAMETER, Declaration, run_of
from trialkit.core import CasePredicate, EvalDefinition, PartialChecks, Reporter
from trialkit.core.adapter import DEFAULT_TRIAL_TIMEOUT_MS, Suite, TestReport, create_suite

__all__ = ["eval_suite"]


def eval_suite(
    definition: EvalDefinition[Any, Any, Any],
    *,
    name: str | None = None,
    reporters: Sequence[Reporter] | None = (),
    trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
    labels: Mapping[str, str] | None = None,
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
    - `reporters`: receive the events of the run. Default: none.
    - `trial_timeout_ms`: cancels a trial that takes longer; the trial ends in `error`. An integer
      from 1 to 2147483647. Default: 120000 (2 minutes).
    - `labels`: free-form labels for the run, for example the git commit. Each value is a string.
      Default: none.
    - `filter`: a case that does not match gets the outcome `skip`. Default: all cases run.
    - `partial_checks`: the outcome of a set check when some of its cases did not run: `"skip"`
      (default) or `"fail"`.
    - `token_budget`: stops the run when its trials have used this many tokens. A positive integer.
      Default: no budget.

    Raises what `create_suite` of `trialkit.core.adapter` raises, so that a wrong eval or option
    fails the test module when pytest collects it, with the line of your code in the traceback, and
    not each of its tests. See `create_suite` for the list.
    """
    __tracebackhide__ = True
    # The file and line of this call: the location that pytest reports for each test.
    caller = sys._getframe(1)
    build = functools.partial(
        create_suite,
        definition,
        name=name,
        trial_timeout_ms=trial_timeout_ms,
        labels=labels,
        filter=filter,
        partial_checks=partial_checks,
        token_budget=token_budget,
    )
    # This call checks the definition and the options, so that a wrong declaration fails the test
    # module when pytest collects it. Its suite only gives the names of the tests, and nothing keeps
    # it: the declaration has no run state, and each pytest session makes its own suite.
    names = build(reporters=reporters)

    def make_suite(outcomes: Reporter) -> Suite:
        return build(reporters=[*(reporters or ()), outcomes])

    declaration = Declaration(
        name=names.name,
        tests=tuple(test.name for test in names.tests),
        cases=tuple(case.id for case in definition.dataset.cases if case.skip is None),
        location=(caller.f_code.co_filename, caller.f_lineno),
        make_suite=make_suite,
    )

    def run_test(trialkit_test: str, pytestconfig: pytest.Config) -> None:
        # The name of the first parameter is `TEST_PARAMETER`.
        __tracebackhide__ = True
        _settle(run_of(pytestconfig, declaration).run_test(trialkit_test), declaration.location)

    run_test.__doc__ = f"A test of the eval suite {declaration.name}: one case, or the set checks."
    # pytest takes the location of a test from the code of its function. Without this, the location
    # of each test is the line of `run_test` in this file: `-rs`, JUnit and an IDE show that line.
    filename, lineno = declaration.location
    run_test.__code__ = run_test.__code__.replace(co_filename=filename, co_firstlineno=lineno)
    setattr(run_test, DECLARATION_ATTRIBUTE, declaration)
    ids = [pytest.param(test, id=test) for test in declaration.tests]
    return pytest.mark.parametrize(TEST_PARAMETER, ids)(run_test)


def _hide_unless_skipped(excinfo: pytest.ExceptionInfo[BaseException]) -> bool:
    """Hides a frame of the adapter from the traceback of a failure, so that pytest shows only the
    message. A skip keeps it: `-rs` shows the location of the last frame that is not hidden, and
    without this frame that is a frame inside pytest.
    """
    return not isinstance(excinfo.value, pytest.skip.Exception)


def _settle(report: TestReport, location: tuple[str, int]) -> None:
    """Maps the report of a test to pytest. `pytest.skip` raises, so nothing follows it.

    A warning gets the location of the declaration too: `stacklevel` would name a line of
    `run_test`, which is some lines after the declaration.
    """
    __tracebackhide__ = _hide_unless_skipped
    if report.status == "skip":
        pytest.skip(report.message)
    if report.warning is not None:
        warnings.warn_explicit(report.warning, pytest.PytestWarning, *location)
