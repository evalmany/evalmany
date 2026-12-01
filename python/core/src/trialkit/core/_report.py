"""What a runner adapter does with the results of a run: the report of each test, and the lines that
fail the suite when it closes.

`Suite` and `EvalSuite` use them; the engine does not. They are in their own module so that a shared
fixture can test them without a run (`spec/fixtures/adapter-reports.json`). This module is the twin
of `test-report.ts` in TypeScript. `trialkit.core.adapter` exports `TestReport`, `trial_counts` and
`named_cases`.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal, NoReturn

from trialkit.core._checks import skipped_while_running, trial_sample_reason
from trialkit.core._definitions import EvalCase
from trialkit.core._errors import InfrastructureError, is_misuse, misuse
from trialkit.core._jsontext import js_number
from trialkit.core._results import (
    CaseOutcome,
    CaseResult,
    CheckOutcome,
    CheckResult,
    RunResult,
    RunSummary,
    Score,
    TrialResult,
)
from trialkit.core._testform import ASSERT_SCORE

_CHECK_MARKS: dict[CheckOutcome, str] = {"pass": "✓", "fail": "✗", "error": "!", "skip": "-"}

# The outcomes of a case that has a verdict. A case that skipped, or ended in `error`, has none.
_VERDICTS: tuple[CaseOutcome, ...] = ("pass", "fail", "xfail", "xpass")
_NO_VERDICT = "no case ran to a verdict"
_NO_USAGE = "token_budget set but the task reported no usage: call ctx.add_usage"

# A line of `close` names at most this many cases, and says how many more there are.
_LISTED_CASES = 5


@dataclass(frozen=True, slots=True)
class TestReport:
    """What the runner does with a test that did not fail.

    - `pass`: the test passes. A `warning` is a note for the person who reads the result.
    - `skip`: the test skips, with `message` as the reason. A runner that cannot skip a test that is
      running passes it and shows the note instead.
    """

    # pytest collects a class whose name starts with `Test` from the module that imports it.
    __test__ = False

    status: Literal["pass", "skip"]
    message: str = ""
    warning: str | None = None


def trial_counts(passes: int, failures: int, errors: int = 0, needs: int | None = None) -> str:
    """The trial counts of a case, as a runner shows them: `2/3 trials passed`.

    The trials are the counted ones, `passes` and `failures`. `, <n> error` or `, <n> errors`
    follows when some trials ended in `error`, and `, needs <k>` when `needs` is given: the passes
    that the verdict needs. `spec/fixtures/trial-counts.json` pins the text in both languages.
    """
    text = f"{passes}/{passes + failures} trials passed"
    if errors > 0:
        text += f", {errors} error{'' if errors == 1 else 's'}"
    if needs is not None:
        text += f", needs {needs}"
    return text


def case_report(result: CaseResult, needs: int, *, test_form: bool = False) -> TestReport:
    """What the test of a case does with its result.

    A case that failed or ended in `error` makes the test raise. An `error` always fails: an
    infrastructure problem must not look like a pass or a skip. It is an `InfrastructureError` when
    the task, a scorer or the body raised an infrastructure error, and an error of the class that
    core raised when the call was wrong (`misuse`). `needs` is the number of passes that the
    verdict needs, for the message. `test_form` says that the trials ran a body.
    """
    __tracebackhide__ = True
    reason = result.reason if result.reason is not None else result.outcome
    match result.outcome:
        case "pass":
            return TestReport("pass")
        case "xpass":
            return TestReport("pass", warning=reason)
        case "fail":
            if test_form:
                _raise_body_failure(result, needs)
            # The error that the task raised, when that is why the trial failed: a runner shows its
            # traceback as the cause, with the frames of the task.
            raise AssertionError(_failed_message(result, needs)) from _last_failed_exception(
                result.trials
            )
        case "error":
            message = _errored_message(result, reason, needs)
            last = _exception_of_the_last_trial(result.trials)
            if last is not None and is_misuse(last):
                raise _misuse_error(last, message) from last.__cause__
            raise InfrastructureError(message) from last
        case "xfail":
            return TestReport("skip", f"xfail: {reason}")
        case "skip":
            return TestReport("skip", reason)


def checks_report(checks: Sequence[CheckResult]) -> TestReport:
    """What the test of the set checks does with their results.

    It raises when a check failed or errored, and skips when every check skipped. When only some
    checks skipped (some of their cases did not run), it passes with a warning that lists them.
    """
    __tracebackhide__ = True
    failed = [check for check in checks if check.outcome in ("fail", "error")]
    if failed:
        head = f"{len(failed)} of {len(checks)} set checks failed"
        raise AssertionError("\n".join([head, *map(_check_line, checks)]))
    skipped = [check for check in checks if check.outcome == "skip"]
    if not skipped:
        return TestReport("pass")
    lines = "; ".join(map(_check_line, skipped))
    if len(skipped) == len(checks):
        return TestReport("skip", lines)
    return TestReport("pass", warning=lines)


def problems(
    result: RunResult,
    dataset: Sequence[EvalCase[Any, Any]] = (),
    token_budget: int | None = None,
    *,
    checks_started: bool = True,
) -> list[str]:
    """What fails the suite after its tests: the lines of `close`, in the order that it lists.

    A skipped test does not fail, so without these lines a run that checked nothing, or only some
    of its cases, would look like a pass. A run in which no case ran at all (the runner selected the
    set checks only, with a name filter) is not a problem of the eval, so it has no such line.
    `dataset` holds the cases that the eval declares, for the `skip` marks, and `token_budget` is
    the option of the run.
    """
    lines = [f"reporter error: {error.name}: {error.message}" for error in result.reporter_errors]
    summary = result.summary
    if summary.stopped_by is not None:
        lines.append(f"run stopped early by {summary.stopped_by}: not every case ran to a verdict")
    failed = (
        summary.cases["fail"]
        + summary.cases["error"]
        + summary.checks["fail"]
        + summary.checks["error"]
    )
    ran = sum(summary.cases.values())
    verdicts = sum(summary.cases[outcome] for outcome in _VERDICTS)
    if failed == 0 and summary.stopped_by is None and ran > 0 and verdicts == 0:
        lines.append(_NO_VERDICT)
    if not checks_started:
        lines.extend(
            _check_line(check) for check in result.checks if check.outcome in ("fail", "error")
        )
    lines.extend(
        f'set check "{check.name}" has an incomplete trial sample: '
        f"{trial_sample_reason(*check._incomplete_trials)}. "
        "Run every requested trial."
        for check in result.checks
        if check.outcome == "skip" and check._incomplete_trials is not None
    )
    lines.extend(_partial_lines(result, dataset))
    if token_budget is not None and _reported_no_usage(summary):
        lines.append(_NO_USAGE)
    return lines


def named_cases(names: Sequence[str]) -> str:
    """The first names, joined by `, `, and how many more there are: `a, b, c and 2 more`."""
    listed = ", ".join(names[:_LISTED_CASES])
    more = len(names) - _LISTED_CASES
    return listed if more <= 0 else f"{listed} and {more} more"


def _partial_lines(result: RunResult, dataset: Sequence[EvalCase[Any, Any]]) -> list[str]:
    """The line for set checks that are partial because a case skipped while it ran, or none.

    A set check that skipped, and a case that skipped, are no problem alone: a name filter of the
    runner drops cases on purpose, and a check that skips over them says so. A case that started
    and then skipped (`ctx.skip`, `filter`, the token budget) is no choice of the person who ran
    the tests, so a set check over part of the cases must not pass. Cases with a `skip` mark never
    count.
    """
    partial = skipped_while_running(result.cases, result.checks, dataset)
    if partial is None:
        return []
    skipped, counted = partial
    names = [
        f'"{case.case_id}" ({case.reason})' if case.reason else f'"{case.case_id}"'
        for case in skipped
    ]
    return [
        f"set checks are partial: {len(skipped)} of {counted} cases skipped while they ran: "
        f"{named_cases(names)}. A set check over part of the cases is not a pass. "
        "Make the cases run, or mark them `skip` in the dataset."
    ]


def _reported_no_usage(summary: RunSummary) -> bool:
    """True when a case ran a trial, and no trial reported a token."""
    ran_a_trial = any(summary.cases[outcome] for outcome in summary.cases if outcome != "skip")
    return (
        ran_a_trial and (summary.usage.input_tokens or 0) + (summary.usage.output_tokens or 0) == 0
    )


def _check_line(check: CheckResult) -> str:
    reason = f" — {check.reason}" if check.reason else ""
    return f"{_CHECK_MARKS[check.outcome]} {check.name}: {check.outcome}{reason}"


def _counts(result: CaseResult, needs: int) -> str:
    return trial_counts(result.passes, result.failures, result.errors, needs)


def _score_text(score: Score) -> str:
    """`<name>: <reason>` of a score, or `<name>: value <v>` when it has no reason."""
    detail = score.reason if score.reason is not None else f"value {js_number(score.value)}"
    return f"{score.name}: {detail}"


def _failed_message(result: CaseResult, needs: int) -> str:
    """The trial counts, the reason of the last failing trial, then each trial's failures.

    The reason is the failing score, or else the error that the task raised. Each failing score and
    each error of each trial has a line of its own.
    """
    head = _counts(result, needs)
    last = next((trial for trial in reversed(result.trials) if trial.outcome == "fail"), None)
    failed = next((score for score in last.scores if not score.passed), None) if last else None
    if failed is not None:
        head = f"{head}; {_score_text(failed)}"
    elif last is not None and last.error is not None:
        head = f"{head}; {last.error.name}: {last.error.message}"
    lines: list[str] = []
    for trial in result.trials:
        lines.extend(
            f"trial {trial.trial}: {_score_text(score)}"
            for score in trial.scores
            if not score.passed
        )
        if trial.error is not None:
            lines.append(f"trial {trial.trial}: {trial.error.name}: {trial.error.message}")
    return "\n".join([head, *(f"  {line}" for line in lines)])


def _trial_message(trial: TrialResult) -> str:
    """Why a trial of the test form failed: the message of its assertion error, or a score.

    A body that fails records the message of its error as the reason of the score `assert@1`. A
    body that caught the failure of a `score` call and returned has the failing score of that call.
    """
    implicit = next(
        (s for s in trial.scores if s.name == ASSERT_SCORE and not s.passed and s.reason), None
    )
    if implicit is not None and implicit.reason is not None:
        return implicit.reason
    score = next((score for score in trial.scores if not score.passed), None)
    return _score_text(score) if score is not None else ""


def _first_line(text: str) -> str:
    return text.split("\n", 1)[0]


def _raise_body_failure(result: CaseResult, needs: int) -> NoReturn:
    """Raises the failure of a case of the test form: an `AssertionError` that points at the body.

    The message has the trial counts and the verdict, the message of the last failing trial, and a
    line for each other trial that did not pass. The error has the traceback of the assertion error
    of the last failing trial, so that the runner shows the line of the body that failed.
    """
    __tracebackhide__ = True
    last = next((trial for trial in reversed(result.trials) if trial.outcome == "fail"), None)
    original = last._original_exception if last is not None else None
    if last is None or original is None:
        # The body returned, and a score that it caught did not pass: no line of the body failed.
        raise AssertionError(_failed_message(result, needs))
    lines: list[str] = []
    for trial in result.trials:
        if trial is last:
            continue
        if trial.outcome == "fail":
            text = _trial_message(trial)
        elif trial.error is not None:
            text = f"{trial.error.name}: {trial.error.message}"
        else:
            continue
        lines.append(f"trial {trial.trial}: {_first_line(text)}")
    head = f"{_counts(result, needs)}; {_trial_message(last)}"
    error = AssertionError("\n".join([head, *(f"  {line}" for line in lines)]))
    raise error.with_traceback(original.__traceback__) from original.__cause__


def _exception_of_the_last_trial(trials: Sequence[TrialResult]) -> BaseException | None:
    """The exception of the last trial, when that trial ended in `error` and the run kept it.

    An earlier error that a later trial superseded is not the reason of the case, so it is not the
    cause of the test error either.
    """
    last = trials[-1] if trials else None
    return last._original_exception if last is not None and last.outcome == "error" else None


def _last_failed_exception(trials: Sequence[TrialResult]) -> BaseException | None:
    """The exception of the last trial that failed because the task raised it, if any."""
    last = next((trial for trial in reversed(trials) if trial.outcome == "fail"), None)
    return last._original_exception if last is not None else None


def _misuse_error(original: BaseException, message: str) -> BaseException:
    """The test error for a case that ended in `error` because a call was wrong.

    It has the class of the error that core raised (a `TypeError`), the one-line message of an
    errored case, and the traceback of that error, so that the runner points at the line of the
    body that made the call. It carries the brand too: it is not an `InfrastructureError`.
    """
    try:
        error = type(original)(message)
    except Exception:
        error = TypeError(message)
    return misuse(error).with_traceback(original.__traceback__)


def _errored_message(result: CaseResult, reason: str, needs: int) -> str:
    """One line: the trial counts, then the case reason.

    The traceback of the error is not in the message. It is the `__cause__` of the error that the
    test raises, so a runner shows it once, with the frames of the task.
    """
    return f"{_counts(result, needs)}; {reason}"
