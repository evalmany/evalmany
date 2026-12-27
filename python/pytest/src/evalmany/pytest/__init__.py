"""pytest adapter for evalmany.

The test form: `describe_eval` marks a module or a class, each test function in it is one case, and
its body runs as the trials of the case. The tests call the task through the fixture `eval_run`
and score its output with the fixture `eval_score`. Annotate them with `RunFixture` and
`ScoreFixture` in a `def` test, and with `AsyncRunFixture` and `AsyncScoreFixture` in an
`async def` test. The definition form: `eval_suite` makes one test for each case of an
`EvalDefinition`, and a last test for its set checks. A suite that gets no `reporters` writes one
JSON Lines file for each run to `eval-results/`.
"""

from __future__ import annotations

import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import pytest
from evalmany.core import (
    CasePredicate,
    EvalDefinition,
    PartialChecks,
    Redact,
    Reporter,
    SampleOptions,
    SetCheck,
    Task,
    Verdict,
    jsonl_file,
)
from evalmany.core.adapter import (
    DEFAULT_TRIAL_TIMEOUT_MS,
    CaseMarks,
    Metadata,
    Suite,
    TrialPolicy,
    check_case_marks,
    create_suite,
    eval_settings,
    resolve_policy,
)
from evalmany.core.util import is_plain_object
from pytest_evalmany._form import (
    AsyncRunFixture,
    AsyncScoreFixture,
    RunFixture,
    ScoreFixture,
    case_mark,
    eval_mark,
)
from pytest_evalmany._runs import (
    DECLARATION_ATTRIBUTE,
    TEST_PARAMETER,
    Declaration,
    run_of,
    settle,
)

__all__ = [
    "AsyncRunFixture",
    "AsyncScoreFixture",
    "RunFixture",
    "ScoreFixture",
    "describe_eval",
    "eval_case",
    "eval_suite",
    "with_defaults",
]


def _recorded(reporters: Sequence[Reporter] | None) -> Sequence[Reporter]:
    """The reporters of a suite: those given, or a JSON Lines file for each run in `eval-results/`
    when none are given (`None`). `[]` records nothing.
    """
    return [jsonl_file(dir="eval-results")] if reporters is None else reporters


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


@dataclass(frozen=True, slots=True)
class _EvalDeclarations:
    _policy: TrialPolicy | None = None

    def describe_eval(  # noqa: PLR0913 - the options of the eval: one keyword for each
        self,
        name: str,
        *,
        task: Task[Any, Any],
        trials: int | None = None,
        verdict: Verdict | None = None,
        early_stop: bool | None = None,
        error_retries: int | None = None,
        checks: Sequence[SetCheck] | None = (),
        reporters: Sequence[Reporter] | None = None,
        redact: Redact | None = None,
        trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
        run_timeout_ms: int | None = None,
        max_errors: int | None = None,
        labels: Mapping[str, str] | None = None,
        config: Mapping[str, Any] | None = None,
        filter: CasePredicate | None = None,
        sample: SampleOptions | None = None,
        partial_checks: PartialChecks | None = "skip",
        token_budget: int | None = None,
    ) -> pytest.MarkDecorator:
        """Returns the mark of an eval in the test form: one module or class, one eval, one run.

        Put it in `pytestmark` of a module or on a class. Each test function is one case, and its
        body runs as the trials of that case. `eval_run` calls `task`, a plain or async function
        of `(input)` or `(input, ctx)`. The eval name is also the dataset id.

        Policy fields use the bound defaults, or one trial, verdict `"all"`, early stop and no
        retries. `checks` adds a last test, `set checks`. `reporters=None` writes a JSON Lines file
        to `eval-results/`; `[]` records nothing. `redact` replaces private data before any
        reporter or the test report sees it (`omit_passing_outputs()` is ready to use); see
        `evalmany.core.start_run`. The other options are those of `start_run`.
        With `sample`, pytest collects only the kept cases, and the run records the rule.

        Options are checked at declaration. The plugin validates the tests at collection and
        builds fresh run state for each session.
        """
        __tracebackhide__ = True
        # The file and line of this call: the location of the `set checks` test.
        caller = sys._getframe(1)
        settings = eval_settings(
            name,
            self._policy,
            task=task,
            trials=trials,
            verdict=verdict,
            early_stop=early_stop,
            error_retries=error_retries,
            checks=checks,
            reporters=_recorded(reporters),
            redact=redact,
            trial_timeout_ms=trial_timeout_ms,
            run_timeout_ms=run_timeout_ms,
            max_errors=max_errors,
            labels=labels,
            config=config,
            filter=filter,
            sample=sample,
            partial_checks=partial_checks,
            token_budget=token_budget,
            # `pytest.fail()` is a failed test: an assertion, not an infrastructure problem.
            assertion_errors=(pytest.fail.Exception,),
            exit_errors=(pytest.exit.Exception,),
        )
        return eval_mark(settings, (caller.f_code.co_filename, caller.f_lineno))

    def eval_suite(  # noqa: PLR0913 - the options of the suite: one keyword for each
        self,
        definition: EvalDefinition[Any, Any, Any],
        *,
        name: str | None = None,
        reporters: Sequence[Reporter] | None = None,
        redact: Redact | None = None,
        trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
        run_timeout_ms: int | None = None,
        max_errors: int | None = None,
        concurrency: int | float | None = 1,
        labels: Mapping[str, str] | None = None,
        config: Mapping[str, Any] | None = None,
        filter: CasePredicate | None = None,
        sample: SampleOptions | None = None,
        partial_checks: PartialChecks | None = "skip",
        token_budget: int | None = None,
    ) -> Callable[[str, pytest.Config], None]:
        """Returns the test function of an eval. Assign it to a top-level name starting with `test`.

        pytest collects a test for each case and a final `set checks` test when checks exist.
        Each pytest session makes a fresh suite. pytest reports the declaration line as the
        location of the generated tests.

        The options are those of `create_suite`; `reporters=None` writes a JSON Lines file to
        `eval-results/`, and `[]` records nothing. `redact` replaces private data before any
        reporter or the test report sees it (`omit_passing_outputs()` is ready to use). Definition
        policy fields set to `None` use the bound defaults. With `sample`, pytest collects only the
        kept cases. Validation happens at declaration.
        """
        __tracebackhide__ = True
        # The file and line of this call: the location that pytest reports for each test.
        caller = sys._getframe(1)
        recording = _recorded(reporters)
        # Copy labels once for collection and sessions. Leave invalid values for validation.
        if labels is None:
            labels = {}
        elif is_plain_object(labels):
            labels = dict(labels)
        names = create_suite(
            definition,
            self._policy,
            name=name,
            reporters=recording,
            redact=redact,
            trial_timeout_ms=trial_timeout_ms,
            run_timeout_ms=run_timeout_ms,
            max_errors=max_errors,
            concurrency=concurrency,
            labels=labels,
            config=config,
            filter=filter,
            sample=sample,
            partial_checks=partial_checks,
            token_budget=token_budget,
        )

        # Validation and row registration happen once. A session or worker gets fresh run state.
        def make_suite(outcomes: Reporter) -> Suite:
            return names.new_session(outcomes)

        def make_worker_suite(outcomes: Reporter) -> Suite:
            return names.new_session(outcomes, serial=True)

        declaration = Declaration(
            name=names.name,
            eval_name=definition.name,
            labels=labels,
            location=(caller.f_code.co_filename, caller.f_lineno),
            make_suite=make_suite,
            make_worker_suite=make_worker_suite,
            look_ahead=concurrency is not None and concurrency != 1,
            redact_labels=names.diagnostic_labels if redact is not None else None,
        )

        def run_test(evalmany_test: str, pytestconfig: pytest.Config) -> None:
            # The name of the first parameter is `TEST_PARAMETER`.
            __tracebackhide__ = True
            settle(run_of(pytestconfig, declaration).run_test(evalmany_test), declaration.location)

        run_test.__doc__ = (
            f"A test of the eval suite {declaration.name}: one case, or the set checks."
        )
        # pytest takes a test's location from its function code, not the call that declared it.
        filename, lineno = declaration.location
        run_test.__code__ = run_test.__code__.replace(co_filename=filename, co_firstlineno=lineno)
        setattr(run_test, DECLARATION_ATTRIBUTE, declaration)
        ids = [pytest.param(test.name, id=test.name) for test in names.tests]
        return pytest.mark.parametrize(TEST_PARAMETER, ids)(run_test)


_unbound = _EvalDeclarations()
describe_eval = _unbound.describe_eval
eval_suite = _unbound.eval_suite


def with_defaults(
    *,
    trials: int | None = None,
    verdict: Verdict | None = None,
    early_stop: bool | None = None,
    error_retries: int | None = None,
) -> _EvalDeclarations:
    """Validates a trial policy and returns bound `describe_eval` and `eval_suite` methods."""
    __tracebackhide__ = True
    return _EvalDeclarations(resolve_policy(trials, verdict, early_stop, error_retries))
