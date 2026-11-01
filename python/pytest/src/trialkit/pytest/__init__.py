"""pytest adapter for trialkit: one test for each case of an eval, and one for its set checks."""

from __future__ import annotations

import warnings
from collections.abc import Callable, Mapping, Sequence
from typing import Any

import pytest
from pytest_trialkit.runs import SUITE_ATTRIBUTE, TEST_PARAMETER, run_of
from trialkit.core import CasePredicate, EvalDefinition, PartialChecks, Reporter
from trialkit.core.adapter import DEFAULT_TRIAL_TIMEOUT_MS, TestReport, create_suite

__all__ = ["eval_suite"]


def eval_suite(
    definition: EvalDefinition[Any, Any, Any],
    *,
    name: str | None = None,
    reporters: Sequence[Reporter] = (),
    trial_timeout_ms: int = DEFAULT_TRIAL_TIMEOUT_MS,
    labels: Mapping[str, str] | None = None,
    filter: CasePredicate | None = None,
    partial_checks: PartialChecks = "skip",
    token_budget: int | None = None,
) -> Callable[[str, pytest.Config], None]:
    """Returns the test function of an eval. Assign it to a name that starts with `test` at the
    top level of a test module: `test_triage = eval_suite(definition)`.

    pytest runs it as one test for each case, in dataset order, with the case id as the test id,
    and as a last test, `set checks`, when the eval has set checks. The first test that runs starts
    the run. A hook at the end of the session finishes it. The plugin keeps `set checks` after the
    cases of its suite, also when `--ff` or a plugin for a random order changed the order.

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

    Raises a `TypeError` when the suite name is not a non-empty string, when the dataset has no
    case, and when a case id is not a non-empty string or is not unique (a case id must also differ
    from `set checks` when the eval has set checks). Raises a `TypeError` or a `ValueError` for an
    option that is not valid, as `start_run` does. These errors fail the test module when pytest
    collects it. The rest of the definition is checked when the first test runs.
    """
    suite = create_suite(
        definition,
        name=name,
        reporters=reporters,
        trial_timeout_ms=trial_timeout_ms,
        labels=labels,
        filter=filter,
        partial_checks=partial_checks,
        token_budget=token_budget,
    )

    def run_test(trialkit_test: str, pytestconfig: pytest.Config) -> None:
        # The name of the first parameter is `TEST_PARAMETER`.
        __tracebackhide__ = True
        _settle(run_of(pytestconfig, suite).run_test(trialkit_test))

    run_test.__doc__ = f"A test of the eval suite {suite.name}: one case, or the set checks."
    setattr(run_test, SUITE_ATTRIBUTE, suite)
    ids = [pytest.param(test.name, id=test.name) for test in suite.tests]
    return pytest.mark.parametrize(TEST_PARAMETER, ids)(run_test)


def _hide_unless_skipped(excinfo: pytest.ExceptionInfo[BaseException]) -> bool:
    """Hides a frame of the adapter from the traceback of a failure, so that pytest shows only the
    message. A skip keeps it: `-rs` shows the location of the last frame that is not hidden, and
    without this frame that is a frame inside pytest.
    """
    return not isinstance(excinfo.value, pytest.skip.Exception)


def _settle(report: TestReport) -> None:
    """Maps the report of a test to pytest. `pytest.skip` raises, so nothing follows it."""
    __tracebackhide__ = _hide_unless_skipped
    if report.status == "skip":
        pytest.skip(report.message)
    if report.warning is not None:
        warnings.warn(report.warning, pytest.PytestWarning, stacklevel=2)
