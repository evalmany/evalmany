"""Runs an eval: the trials of each case, the verdicts, the set checks, and the events."""

from __future__ import annotations

import asyncio
import functools
import math
import time
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from typing import Any, Generic

from evalmany.core._checks import CheckCoverage, CloseCoverage, evaluate_check
from evalmany.core._definitions import (
    CasePredicate,
    EvalCase,
    EvalDefinition,
    ExpectedT,
    InputlessDataset,
    InputT,
    OutputT,
    PartialChecks,
)
from evalmany.core._errors import SuiteEnded, to_error_info
from evalmany.core._events import (
    EventBus,
    Reporter,
    RunnerTest,
    error_event,
    policy_event,
    summary_event,
    trial_event_fields,
)
from evalmany.core._hashing import dataset_digest
from evalmany.core._jsontext import describe_value, js_number
from evalmany.core._policy import TrialPolicy, decide, required_passes
from evalmany.core._redaction import (
    REDACTION_MARKER,
    Redact,
    RunRedaction,
    classification_of,
    error_from,
    error_info,
    shown_trial,
)
from evalmany.core._results import (
    Attachment,
    CaseOutcome,
    CaseResult,
    CheckOutcome,
    CheckResult,
    ErrorInfo,
    RunError,
    RunResult,
    RunSummary,
    StoppedBy,
    TokenUsage,
    TrialResult,
    UsageBy,
    detach,
)
from evalmany.core._sampling import SampleOptions
from evalmany.core._trial import (
    CaseProgram,
    DefinitionProgram,
    RunnerExit,
    TrialEnd,
    _RunGuard,
    run_trial,
)
from evalmany.core._usage import UsageCounter
from evalmany.core._util import call_in_thread, hint_keywords, plain_result, require_real_timers
from evalmany.core._validate import (
    DEFAULT_TRIAL_TIMEOUT_MS,
    CheckedDefinition,
    RunOptions,
    check_definition,
    resolve_concurrency,
    resolve_options,
)
from evalmany.core._version import VERSION


@dataclass(slots=True)
class _CaseState:
    """The trials of a case while it runs."""

    trials: list[TrialResult] = field(default_factory=list)
    passes: int = 0
    failures: int = 0
    errors: int = 0
    # The number of trials that started, also the ones that ended in `ctx.skip`.
    started: int = 0
    # The trials as the recorded events show them, in the order of `trials`. Only a run with
    # `redact` fills it.
    shown: list[TrialResult] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class _Ending:
    """How a case ended: its result and the state that holds the trials of the result."""

    result: CaseResult
    state: _CaseState
    # The policy wanted another trial, and a stop kept it from starting.
    wanted: bool = False


@dataclass(frozen=True, slots=True)
class _Ran:
    """A case that ran: its result, and the result as the recorded events show it.

    Without `redact` both are the same object.
    """

    result: CaseResult
    shown: CaseResult


@dataclass(frozen=True, slots=True)
class _Diagnostics:
    """What a runner adapter reports at the end of a run that redacts: the set checks and the
    reporter errors, as the recorded events show them.
    """

    checks: tuple[CheckResult, ...]
    reporter_errors: tuple[ErrorInfo, ...]


class Run(Generic[InputT, ExpectedT]):
    """A started run. A runner adapter calls `run_case` once per test and `finish` once at the end.

    Stop a run by cancelling the asyncio task that awaits `run_case`: the asyncio task of the trial
    is cancelled and the cancellation propagates. The run records nothing for a case that was
    cancelled, and it is not `ok`: `summary.stopped_by` is `"signal"` unless a run guard already
    cut the trial.
    """

    def __init__(  # noqa: PLR0913 - what `begin_run` hands over: one keyword for each
        self,
        checked: CheckedDefinition,
        options: RunOptions,
        *,
        run_id: str,
        bus: EventBus,
        in_suite: bool = False,
        redact: RunRedaction | None = None,
        case_context: Mapping[str, Mapping[str, Any]] | None = None,
    ) -> None:
        self._checked = checked
        self._id = run_id
        self._policy = checked.policy
        self._bus = bus
        self._timeout_ms = options.trial_timeout_ms
        self._filter = options.filter
        self._partial_checks = options.partial_checks
        self._budget = options.token_budget
        self._sampled = options.sample is not None
        self._results: dict[str, CaseResult] = {}
        self._in_suite = in_suite
        self._redact = redact
        # The read-only `expected` and `metadata` that the hook gets with each case record.
        self._case_context = case_context or {}
        # The cases that skipped, as the recorded events show them.
        self._shown_skips: dict[str, CaseResult] = {}
        self._diagnostics: _Diagnostics | None = None
        self._test_targets: Mapping[str, RunnerTest] | None = None
        # The ids that `run_case` took, also of the cases that still run: `_results` has only the
        # ones that ended.
        self._started_ids: set[str] = set()
        self._open_case_ids: dict[str, None] | None = {} if bus.has_reporters else None
        self._clock = time.perf_counter
        self._started = self._clock()
        self._selected_by_id = checked.selected_by_id
        self._usage = UsageCounter()
        self._task_usage = UsageCounter()
        self._scorer_usage = UsageCounter()
        # The first cause that cut or kept work from starting. A run that used its budget up
        # exactly is complete: it has no cause.
        self._stopped_by: StoppedBy | None = None
        self._finished: asyncio.Future[RunResult] | None = None
        self._coverage = CloseCoverage()
        self._guard = _RunGuard(started=self._started, timeout_ms=options.run_timeout_ms)
        self._max_errors = options.max_errors
        self._error_trials = 0
        self._run_timer = (
            self._guard.signal.get_loop().call_later(
                options.run_timeout_ms / 1000, self._wake_run_deadline
            )
            if options.run_timeout_ms is not None
            else None
        )

    @property
    def id(self) -> str:
        return self._id

    @property
    def cases(self) -> Sequence[EvalCase[InputT, ExpectedT]]:
        """The cases that this run keeps, in dataset order. Without `sample`, all of them.

        Pass these cases to `run_case`: a case that `sample` took out is not in the run.
        """
        return self._checked.selected

    async def run_case(
        self, case: EvalCase[InputT, ExpectedT], *, program: CaseProgram | None = None
    ) -> CaseResult:
        """Runs one case, emits its events, and returns a detached view of its evidence.

        Raises a `RuntimeError` when the run is finished, the case id is not in `cases`,
        or a call for this case id started before, also when that case still runs. Raises the
        error of `filter` too: the run then ends with `stopped_by` set to `"error"`. When the
        task that awaits `run_case` is cancelled, the cancellation propagates, and the case has no
        result. The run records `"signal"` unless a run guard already cut the trial.

        `program` is what each trial of the case runs. Default: the task on the input of the case,
        then the scorers. Only the test form of `evalmany.core.adapter` gives another one.
        """
        return detach((await self._run_case(case, program=program)).result)

    async def _run_reported_case(
        self, case: EvalCase[InputT, ExpectedT], *, program: CaseProgram | None = None
    ) -> CaseResult:
        """`run_case` for a runner adapter: the result that the recorded events show.

        With `redact` that is the result with the replaced evidence, so no test report holds the
        original data. Without it, it is the result of `run_case`.
        """
        return (await self._run_case(case, program=program)).shown

    async def _run_case(
        self, case: EvalCase[InputT, ExpectedT], *, program: CaseProgram | None = None
    ) -> _Ran:
        if self._guard.closed:
            raise RuntimeError(f"run {self._id} is finished; start a new run")
        case_id = case.id
        registered = self._selected_by_id.get(case_id) if type(case_id) is str else None
        if registered is None:
            where = (
                f"dataset of run {self._id}"
                if self._selected_by_id is self._checked.by_id
                else f"sampled case list of run {self._id}; use run.cases"
            )
            raise RuntimeError(f"case {describe_value(case_id)} is not in the {where}")
        # The id is taken when the call starts, not when the case ends: a second call for the same
        # case can start while the first one still runs, and the results do not have the case yet.
        if case_id in self._started_ids:
            raise RuntimeError(f"case {describe_value(case_id)} already started in run {self._id}")
        self._started_ids.add(case_id)
        case = registered
        try:
            skip_reason = self._skip_reason_for(case)
            if skip_reason is None:
                program = program or DefinitionProgram(self._checked, case)
                ending = await self._run_trials(case, program)
            else:
                state = _CaseState()
                ending = _Ending(_case_result(case, state, "skip", skip_reason), state)
            return self._record_case(case, ending)
        except asyncio.CancelledError as error:
            # Only the explicit internal reason denotes suite close; caller messages do not.
            if not (error.args and isinstance(error.args[0], SuiteEnded)):
                self._stop("signal")
            raise
        except RunnerExit:
            self._stop("error")
            raise
        except Exception as error:
            # A callback (`filter`) raised, so the case has no result: the run did not run
            # everything. A trial never gets here, because its errors end in its result. The caller
            # gets the error.
            self._stop("error")
            if self._redact is None or not self._in_suite:
                raise
            shown = self._redacted_error(error)
        raise shown from None

    def _redacted_error(self, error: Exception) -> BaseException:
        """The error of `filter` as a runner may see it: its text after the hook, with its class."""
        assert self._redact is not None
        diagnostic = self._redact.record(
            {"type": "Diagnostic", "error": error_event(to_error_info(error))}
        )
        return error_from(error_info(diagnostic["error"]), classification_of(error))

    def _record_case(self, case: EvalCase[Any, Any], ending: _Ending) -> _Ran:
        """Records a case that ended, and emits its event.

        A case that ends after finish() (for example, when run_eval stopped on an error) is not
        recorded.
        """
        result, redact = ending.result, self._redact
        if redact is None:
            if not self._guard.closed:
                self._commit_case(result, self._case_event(result))
            return _Ran(result, result)
        shown = self._display_case(case, ending)
        if self._guard.closed:
            return _Ran(result, shown)
        event = redact.record(self._case_event(shown), context=self._case_context.get(case.id))
        shown = replace(shown, reason=event.get("reason"))
        if shown.outcome == "skip":
            self._shown_skips[case.id] = shown
        self._commit_case(result, event)
        return _Ran(result, shown)

    def _commit_case(self, result: CaseResult, event: Mapping[str, Any]) -> None:
        self._results[result.case_id] = result
        if self._open_case_ids is not None:
            self._open_case_ids.pop(result.case_id, None)
        self._bus.emit(event)

    def _case_event(self, result: CaseResult) -> dict[str, Any]:
        started = self._open_case_ids is not None and result.case_id in self._open_case_ids
        completed: dict[str, Any] = {
            "type": "CaseCompleted",
            "caseId": result.case_id,
            "outcome": result.outcome,
        }
        if result.reason is not None:
            completed["reason"] = result.reason
        completed.update(passes=result.passes, failures=result.failures, errors=result.errors)
        # A reader needs the tags of a selected case that skipped before `CaseStarted` for its gate.
        if self._sampled and not started and result.tags:
            completed["tags"] = list(result.tags)
        if result.input_hash is not None:
            completed["inputHash"] = result.input_hash
        test = None if self._test_targets is None else self._test_targets.get(result.case_id)
        if test is not None:
            completed["test"] = test
        return completed

    def _display_case(self, case: EvalCase[Any, Any], ending: _Ending) -> CaseResult:
        """The case with the trials as the events show them, and the reason that follows from them.

        A reason that comes from a mark or from `ctx.skip` is not a trial's evidence: the hook of
        the case event replaces it.
        """
        result = ending.result
        shown = replace(ending.state, trials=ending.state.shown)
        reason = result.reason
        if result.outcome == "fail":
            reason = _verdict(case, shown, self._policy, wanted=False)[1]
        elif result.outcome == "error":
            reason = _reason_without_verdict(shown, wanted=ending.wanted)
        elif reason is not None and self._guard.closed:
            reason = "run finished before recording the case"
        return replace(result, trials=tuple(shown.trials), reason=reason)

    async def finish(self) -> RunResult:
        """Runs the set checks and closes reporters once; gives each caller its own result.

        Active trials keep their own deadlines. Once `finish()` starts, their later evidence does
        not affect the run, and no new trial starts.
        """
        return detach(await self._finish_once())

    async def _finish_reported(self) -> RunResult:
        """`finish` for a runner adapter: the checks and reporter errors as the events show them.

        With `redact` in a suite, the checks hold the replaced evidence, and a reporter error has
        a fixed message. Otherwise it is the result of `finish`, before `detach`.
        """
        result = await self._finish_once()
        diagnostics = self._diagnostics
        if diagnostics is None:
            return result
        return replace(
            result, checks=diagnostics.checks, reporter_errors=diagnostics.reporter_errors
        )

    async def _finish_once(self) -> RunResult:
        if self._finished is None:
            with self._guard.lock:
                self._bus.finish_work()
                self._guard.close()
            if self._run_timer is not None:
                self._run_timer.cancel()
            self._finished = asyncio.ensure_future(self._finish())
        return await asyncio.shield(self._finished)

    def _stop(self, cause: StoppedBy) -> None:
        with self._guard.lock:
            if self._stopped_by is None and not self._guard.closed:
                self._stopped_by = cause

    def _budget_reached(self) -> bool:
        budget = self._budget
        if budget is None:
            return False
        return float(self._usage.input_tokens) + float(self._usage.output_tokens) >= float(budget)

    def _budget_reason(self) -> str:
        return f"token budget of {self._budget} reached"

    def _wake_run_deadline(self) -> None:
        with self._guard.lock:
            deadline = self._guard.deadline
            if deadline is None or self._guard.cut is not None:
                return
            now = self._clock()
            self._guard.expire(now)
            if self._guard.cut is None:
                self._run_timer = self._guard.signal.get_loop().call_later(
                    max(deadline - now, 0.001), self._wake_run_deadline
                )

    def _guard_cut(self) -> None:
        if (cut := self._guard.cut) is not None:
            self._stop(cut[0])

    def _skip_reason_for(self, case: EvalCase[InputT, ExpectedT]) -> str | None:
        """Why the case does not run, or `None` when it runs."""
        if case.skip is not None:
            return case.skip
        if self._filter is not None and not plain_result(
            "filter", self._filter(self._checked.case_view(case))
        ):
            return "filtered out"
        self._guard.expire(self._clock())
        if (cut := self._guard.cut) is not None:
            self._stop(cut[0])
            return cut[1].message
        if not self._budget_reached():
            return None
        self._stop("tokenBudget")
        return self._budget_reason()

    async def _run_trials(self, case: EvalCase[InputT, ExpectedT], program: CaseProgram) -> _Ending:
        if self._open_case_ids is not None and not self._guard.closed:
            self._open_case_ids[case.id] = None
        self._bus.emit({"type": "CaseStarted", "caseId": case.id, "tags": list(case.tags)})
        state = _CaseState()
        # After finish() no trial starts: nobody records it, and its model calls still cost money.
        while (
            not self._guard.closed
            and self._guard.cut is None
            and not self._budget_reached()
            and self._should_continue(state)
        ):
            self._guard.expire(self._clock())
            if self._guard.cut is not None:
                break
            number = len(state.trials) + 1
            origin = self._clock()
            self._bus.emit(
                {"type": "TrialStarted", "caseId": case.id, "trial": number}, origin=origin
            )
            state.started += 1
            end = await run_trial(
                case_id=case.id,
                program=program,
                trial=number,
                timeout_ms=self._timeout_ms,
                bus=self._bus,
                guard=self._guard,
                on_stop=self._guard_cut,
                origin=origin,
                retain_exception=self._in_suite,
                redact=self._redact,
                clock=self._clock,
            )
            if not self._record_trial(case, state, end, origin):
                result = _case_result(
                    case, state, "error", _reason_without_verdict(state, wanted=False), program
                )
                return _Ending(result, state)
            if end.skip is not None:
                return _Ending(_skipped(case, state, end.skip, self._policy, program), state)
        return self._settle(case, state, program)

    def _settle(
        self, case: EvalCase[InputT, ExpectedT], state: _CaseState, program: CaseProgram
    ) -> _Ending:
        """The case result once no more trials start.

        When the policy wanted another trial but the budget did not let it start, that is why the
        run stopped.
        """
        wanted = self._should_continue(state)
        guard_cut = self._guard.cut
        stopped: StoppedBy | None = None
        if wanted:
            if guard_cut is not None:
                stopped = guard_cut[0]
            elif self._budget_reached():
                stopped = "tokenBudget"
        if stopped is not None:
            self._stop(stopped)
        outcome, reason = _verdict(case, state, self._policy, wanted=wanted)
        # The budget stopped the trials before the verdict: the case did not finish. That is not
        # an error.
        if outcome == "error" and stopped is not None:
            cause = self._budget_reason() if guard_cut is None else guard_cut[1].message
            reason = f"{cause} before the verdict"
            return _Ending(_case_result(case, state, "skip", reason, program), state)
        return _Ending(_case_result(case, state, outcome, reason, program), state, wanted)

    def _should_continue(self, state: _CaseState) -> bool:
        """A decided verdict stops trials only with early stop; count and retry limits apply."""
        counted = state.passes + state.failures
        if counted >= self._policy.trials or state.errors > self._policy.error_retries:
            return False
        return not (self._policy.early_stop and decide(state.passes, counted, self._policy))

    def _add_usage(self, usage: TokenUsage | None, by: UsageBy | None) -> None:
        total = self._usage.prepare(usage)
        task = self._task_usage.prepare(usage if by is None else by.task)
        scorers = self._scorer_usage.prepare(by.scorers if by is not None else None)
        self._usage.commit(total)
        self._task_usage.commit(task)
        self._scorer_usage.commit(scorers)

    def _record_trial(
        self,
        case: EvalCase[InputT, ExpectedT],
        state: _CaseState,
        end: TrialEnd,
        origin: float,
    ) -> bool:
        if self._guard.closed:
            # The caller still receives the trial; only the run stopped accepting evidence.
            if end.skip is None:
                _collect_trial(state, end.result)
            return True
        trial = end.result
        accepted = True
        try:
            self._add_usage(end.usage, trial.usage_by)
        except ValueError as error:
            accepted = False
            info = to_error_info(error)
            recorded = ErrorInfo(info.name, info.message) if self._in_suite else None
            duration = trial.duration_ms
            if end.skip is not None:
                duration = max(0.0, (self._clock() - origin) * 1000)
            trial = replace(
                trial,
                outcome="error",
                error_class="misuse",
                error=info,
                scores=(),
                duration_ms=duration,
                usage=None,
                usage_by=None,
                exception=recorded,
                _original_exception=error if self._in_suite else None,
            )
            self._guard.halt("error", "run stopped after usage overflow")
        skipped = accepted and end.skip is not None
        shown = self._publish_trial(case.id, trial, end.settle_attachments, skipped=skipped)
        if skipped:
            return True
        _collect_trial(state, trial)
        if shown is not None:
            state.shown.append(shown)
        self._error_trials += trial.outcome == "error"
        if self._max_errors is not None and self._error_trials >= self._max_errors:
            self._guard.halt("maxErrors", f"error limit of {self._max_errors} reached")
        if not accepted and self._should_continue(state):
            self._guard_cut()
        return accepted

    def _publish_trial(
        self,
        case_id: str,
        trial: TrialResult,
        settle_attachments: Callable[[str], Sequence[Attachment]] | None,
        *,
        skipped: bool,
    ) -> TrialResult | None:
        """Emits the task-call attachments, then the trial completion unless it skipped."""
        redact = self._redact
        if redact is None:
            if self._bus.has_reporters and not skipped:
                self._bus.emit(
                    {"type": "TrialCompleted", "caseId": case_id, **trial_event_fields(trial)}
                )
            return None
        attachments = (
            ()
            if settle_attachments is None
            else settle_attachments("skip" if skipped else trial.outcome)
        )
        if skipped:
            return None
        completed = redact.record(
            {"type": "TrialCompleted", "caseId": case_id, **trial_event_fields(trial)}
        )
        self._bus.emit(completed)
        return shown_trial(trial, completed, attachments)

    async def _finish(self) -> RunResult:
        self._bus.flush_pending()
        registered = self._checked.selected
        coverage = CheckCoverage(self._partial_checks, self._policy.trials)
        # A check runs user code (`where`, `evaluate`), so it runs in a worker thread: a check that
        # blocks does not block the event loop, and so not the reporters.
        results: list[CheckResult] = []
        for set_check in self._checked.checks:
            evaluate = functools.partial(
                evaluate_check,
                set_check,
                registered,
                self._results,
                coverage,
                self._checked.case_view,
            )
            results.append(await call_in_thread(evaluate))
        checks = tuple(results)
        cases, self._coverage = coverage.in_dataset_order(registered, self._results)
        if self._redact is not None:
            self._coverage = self._with_shown_skips(self._coverage)
        shown_checks = self._record_checks(checks)
        partial = bool(self._coverage.skipped or self._coverage.trials)
        summary = self._summarize(cases, checks, partial=partial)
        terminal: dict[str, Any] = {"type": "RunCompleted", "summary": summary_event(summary)}
        if self._open_case_ids:
            terminal["openCaseIds"] = list(self._open_case_ids)
        self._bus.emit(terminal)
        reporter_errors = await self._bus.close(max(self._timeout_ms, 120_000))
        if self._redact is not None and self._in_suite:
            self._diagnostics = _Diagnostics(
                shown_checks,
                tuple(ErrorInfo("Error", "reporter delivery failed") for _ in reporter_errors),
            )
        return RunResult(
            run_id=self._id,
            eval_name=self._checked.name,
            dataset_id=self._checked.dataset_id,
            dataset_hash=self._checked.digest,
            cases=cases,
            checks=checks,
            summary=summary,
            reporter_errors=reporter_errors,
        )

    def _with_shown_skips(self, coverage: CloseCoverage) -> CloseCoverage:
        """The coverage with the reasons of the skipped cases as the events show them."""
        skipped = []
        for case_id, reason in coverage.skipped:
            shown = self._shown_skips.get(case_id)
            skipped.append((case_id, reason if shown is None else shown.reason))
        return replace(coverage, skipped=tuple(skipped))

    def _record_checks(self, checks: Sequence[CheckResult]) -> tuple[CheckResult, ...]:
        """Emits the set checks, through the hook with `redact`. Returns them as the events show."""
        shown: list[CheckResult] = []
        for check in checks:
            event: dict[str, Any] = {
                "type": "CheckCompleted",
                "name": check.name,
                "outcome": check.outcome,
            }
            if check.value is not None:
                event["value"] = check.value
            if check.reason is not None:
                event["reason"] = check.reason
            if check.error_class is not None:
                event["errorClass"] = check.error_class
            if check.data is not None:
                event["data"] = check.data
            if self._redact is not None:
                event = self._redact.record(event)
                check = replace(check, reason=event.get("reason"), data=event.get("data"))
            self._bus.emit(event)
            shown.append(check)
        return tuple(shown)

    def _summarize(
        self, cases: Sequence[CaseResult], checks: Sequence[CheckResult], *, partial: bool
    ) -> RunSummary:
        """The summary of a run. `ok` is false when:

        - a case or a set check ended in `fail` or `error`,
        - the run stopped early,
        - no case came to a verdict (`pass`, `fail`, `xfail` or `xpass`), even if
          set checks ran, or
        - `partial` is true: a set check skipped because a case skipped while it ran, so the check
          covered only some of the cases, or
        - a `redact` hook failed (`error`). That changes no case or check outcome.

        An unselected case alone does not stop a run that has a verdict.
        """
        case_counts: dict[CaseOutcome, int] = {
            "pass": 0,
            "fail": 0,
            "error": 0,
            "skip": 0,
            "xfail": 0,
            "xpass": 0,
        }
        check_counts: dict[CheckOutcome, int] = {"pass": 0, "fail": 0, "error": 0, "skip": 0}
        for case in cases:
            case_counts[case.outcome] += 1
        for check in checks:
            check_counts[check.outcome] += 1
        failed = (
            case_counts["fail"]
            + case_counts["error"]
            + check_counts["fail"]
            + check_counts["error"]
        )
        verdicts = (
            case_counts["pass"] + case_counts["fail"] + case_counts["xfail"] + case_counts["xpass"]
        )
        stopped_by = self._stopped_by
        redaction_failed = self._redact is not None and self._redact.failed
        return RunSummary(
            cases=case_counts,
            checks=check_counts,
            ok=failed == 0
            and stopped_by is None
            and verdicts > 0
            and not partial
            and not redaction_failed,
            duration_ms=(time.perf_counter() - self._started) * 1000,
            usage=self._usage.snapshot(),
            usage_by=UsageBy(
                task=self._task_usage.snapshot() if self._task_usage.recorded else None,
                scorers=self._scorer_usage.snapshot(),
            )
            if self._scorer_usage.recorded
            else None,
            stopped_by=stopped_by,
            error=RunError("misuse", REDACTION_MARKER) if redaction_failed else None,
        )


async def start_run(  # noqa: PLR0913 - the options of a run: one keyword for each
    definition: EvalDefinition[InputT, OutputT, ExpectedT],
    *,
    reporters: Sequence[Reporter] | None = (),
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
) -> Run[InputT, ExpectedT]:
    """Starts a run: checks the input, hashes the dataset and emits `RunStarted`.

    Each option may be `None`: that is its default, as `undefined` is in TypeScript. A whole `float`
    such as `60.0 * 1000` counts as the `int`.

    - `reporters`: a list or tuple of reporters. They receive the events. Default: none.
    - `redact`: a synchronous function that replaces the private data of each recorded event before
      any reporter sees it: `redact(record) -> record`. Tasks, scorers and set checks still see the
      original data, and the result of the run holds it. `omit_passing_outputs()` is a ready-made
      hook. Default: off. See `spec/redaction.md` for the records and what a bad hook does.
    - `trial_timeout_ms`: cancels a trial that takes longer; the trial ends in `error`. An integer
      from 1 to 2147483647. Default: 120000 (2 minutes).
    - `run_timeout_ms`: a deadline for the whole run, in milliseconds: an integer from 1 to
      2147483647. When it passes, the running trials end in `error` and no new trial starts; the set
      checks and the closing of the reporters still run. Default: no deadline.
    - `max_errors`: stops the work after this many trials that ended in `error`, retries included.
      A positive integer. Default: no limit.
    - `labels`: free-form labels for the run, for example the git commit. Each value is a string.
    - `config`: the settings that the run tests: a dict of JSON values, for example the model, the
      effort, the system prompt and the response schema. `RunStarted` records a copy as `config`,
      with `configHash`, the `sha256:` hash of its canonical JSON, so that a report groups runs by
      config. evalmany does not store or change it. Default: none, and `RunStarted` has neither
      field. A value that is not JSON raises a `TypeError`.
    - `filter`: a function of a case. A case that does not match gets the outcome `skip`. When
      `filter` raises, the case does not run, `run_case` raises the error, and the run ends with
      `stopped_by` set to `"error"` (`ok` is false).
    - `sample`: `{"cases": n, "seed": s}` keeps at most `n` cases and drops the others before they
      run. `s` is a non-empty string. The same seed keeps the same cases of the same dataset, in
      Python and in TypeScript, spread over the tag sets of the cases. A dropped case has no events
      and no result, and `filter` and the set checks never see it. `RunStarted` records the rule,
      the size of the dataset and the kept ids. `run.cases` lists the kept cases. Default: none.
    - `partial_checks`: the outcome of a set check when some of its cases did not run: `"skip"`
      (default) or `"fail"`.
    - `token_budget`: stops the run when its trials have used this many tokens. A positive integer.

    Raises a `TypeError` for a definition or an option of the wrong kind, and a `ValueError` for a
    number or a word that is out of range. Each message names the part, for example
    `dataset.cases[2].input must be a JSON value: ...`. A runner adapter uses `start_run`; use
    `run_eval` to run every case.
    """
    __tracebackhide__ = True
    options = resolve_options(
        reporters=reporters,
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
    )
    checked = check_definition(
        definition,
        sample=options.sample,
        snapshot_expected=options.redact is not None and bool(options.reporters),
    )
    return await begin_run(checked, options)


async def begin_run(
    checked: CheckedDefinition,
    options: RunOptions,
    *,
    in_suite: bool = False,
    test_targets: Mapping[str, RunnerTest] | None = None,
) -> Run[Any, Any]:
    """Starts the run of a definition and options that passed their checks: emits `RunStarted`.

    `start_run` checks its input and calls this. `create_suite` checks its input when the test
    module is collected, and calls this when the first test runs.
    """
    __tracebackhide__ = True
    require_real_timers()
    # Suite declarations validate once. Their live payloads may change before a session starts.
    if in_suite and not isinstance(checked.dataset, InputlessDataset):
        expected: dict[str, Any] | None = {} if options.redact is not None else None
        digest = dataset_digest(checked.dataset, expected_snapshot=expected)
        checked = replace(checked, digest=digest, expected_snapshot=expected)
    started: dict[str, Any] = {
        "type": "RunStarted",
        "form": "test" if isinstance(checked.dataset, InputlessDataset) else "definition",
        "evalName": checked.name,
        "dataset": {
            "id": checked.dataset_id,
            "hash": checked.digest,
            "size": len(checked.cases),
        },
        "library": {"name": "evalmany-core", "version": VERSION},
        "policy": policy_event(checked.policy),
        "labels": dict(options.labels),
    }
    if options.sample is not None:
        started["sample"] = {
            **options.sample,
            "total": len(checked.cases),
            "ids": [case.id for case in checked.selected],
        }
    if options.config is not None:
        started["config"], started["configHash"] = options.config
    run_id = str(uuid.uuid4())
    bus = EventBus(run_id, options.reporters)
    # A suite redacts for its runner even when no reporter listens; a bare run only for reporters.
    redact = (
        RunRedaction(options.redact)
        if options.redact is not None and (bus.has_reporters or in_suite)
        else None
    )
    run: Run[Any, Any] = Run(
        checked,
        options,
        run_id=run_id,
        bus=bus,
        in_suite=in_suite,
        redact=redact,
        case_context=None if redact is None else _case_contexts(checked),
    )
    run._test_targets = test_targets
    bus.emit(started if redact is None else redact.record(started))
    return run


def _case_contexts(checked: CheckedDefinition) -> dict[str, dict[str, Any]]:
    """The `expected` and `metadata` of each case, as the hook reads them next to its case record.

    They are copies of the registered cases. The hook never gets a caller's object.
    """
    contexts: dict[str, dict[str, Any]] = {}
    expected = checked.expected_snapshot or {}
    for case in checked.cases:
        context: dict[str, Any] = {}
        if case.id in expected:
            context["expected"] = expected[case.id]
        if case.metadata:
            context["metadata"] = dict(case.metadata)
        if context:
            contexts[case.id] = context
    return contexts


@hint_keywords
async def run_eval(  # noqa: PLR0913 - the options of `start_run` and `concurrency`: one keyword for each
    definition: EvalDefinition[InputT, OutputT, ExpectedT],
    *,
    reporters: Sequence[Reporter] | None = (),
    redact: Redact | None = None,
    concurrency: int | float | None = 1,
    trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
    run_timeout_ms: int | None = None,
    max_errors: int | None = None,
    labels: Mapping[str, str] | None = None,
    config: Mapping[str, Any] | None = None,
    filter: CasePredicate | None = None,
    sample: SampleOptions | None = None,
    partial_checks: PartialChecks | None = "skip",
    token_budget: int | None = None,
) -> RunResult:
    """Runs every case of the eval, or the cases that `sample` keeps, then its set checks.

    `concurrency` is the number of cases that run at the same time: an integer >= 1, or `math.inf`.
    Default: 1. The trials of one case always run in sequence. A task that is a plain function runs
    in a worker thread, so a case that blocks does not stop the others. The other options are the
    options of `start_run`, and `None` is the default for each of them, `concurrency` included.

    The run always finishes. When `filter` raises, the workers stop taking cases, the run emits
    `RunCompleted` (`ok` is false and `stoppedBy` is `"error"`) and closes its reporters, and then
    `run_eval` raises the error again. When the asyncio task that runs `run_eval` is cancelled, the
    asyncio tasks of the trials are cancelled, and the run emits `RunCompleted` (`ok` is false and
    `stoppedBy` is `"signal"` unless a prior run guard cut work). On either path `run_eval` first
    waits for the bounded cleanup of the cases that it cut short (up to 0.25 seconds each), then
    raises the error or lets the cancellation propagate. An exception from a set check's `evaluate`
    is `fail`, unless it is infrastructure or misuse (`error`).
    The exception does not propagate from `run_eval`.
    """
    __tracebackhide__ = True
    limit = resolve_concurrency(concurrency)
    run = await start_run(
        definition,
        reporters=reporters,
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
    )
    cases = run.cases
    remaining = iter(cases)

    async def worker() -> None:
        for case in remaining:
            await run._run_case(case)

    count = len(cases) if limit == math.inf else min(int(limit), len(cases))
    workers = [asyncio.ensure_future(worker()) for _ in range(count)]
    try:
        await asyncio.gather(*workers)
    except BaseException:
        # A worker raised (`filter` did), or the task of `run_eval` was cancelled. Cancel the
        # workers that still run: `run_case` records why each case that it cut short stopped, and
        # a worker never takes a new case after it was cancelled.
        for task in workers:
            task.cancel()
        await run._finish_once()
        # Each worker waits for the bounded cleanup of its trial (`run_trial`). Shielded, so that a
        # second cancellation does not cut it short.
        await asyncio.shield(asyncio.gather(*workers, return_exceptions=True))
        raise
    return await run.finish()


def _collect_trial(state: _CaseState, trial: TrialResult) -> None:
    state.trials.append(trial)
    state.passes += trial.outcome == "pass"
    state.failures += trial.outcome == "fail"
    state.errors += trial.outcome == "error"


def _case_result(
    case: EvalCase[Any, Any],
    state: _CaseState,
    outcome: CaseOutcome,
    reason: str | None,
    program: CaseProgram | None = None,
) -> CaseResult:
    """The result of a case. `program` is the one that ran it: a case that did not run has none."""
    return CaseResult(
        case_id=case.id,
        tags=tuple(case.tags),
        outcome=outcome,
        trials=tuple(state.trials),
        passes=state.passes,
        failures=state.failures,
        errors=state.errors,
        reason=reason,
        input_hash=program.input_hash() if program is not None and state.started > 0 else None,
    )


def _skipped(
    case: EvalCase[Any, Any],
    state: _CaseState,
    skip: str,
    policy: TrialPolicy,
    program: CaseProgram,
) -> CaseResult:
    """The result of a case whose trial called `ctx.skip`.

    A skip while the verdict is open ends the case in `skip`: the case cannot say how it turns out.
    A skip after the counted trials decided the verdict keeps the verdict, as the early stop would
    have: the trials after it could not change it, so a case does not become `skip` only because
    `early_stop` is off. The skipped trial has no result, so it is not in `trials`.
    """
    if decide(state.passes, state.passes + state.failures, policy) is None:
        return _case_result(case, state, "skip", skip, program)
    outcome, reason = _verdict(case, state, policy, wanted=False)
    return _case_result(case, state, outcome, reason, program)


def _reason_without_verdict(state: _CaseState, *, wanted: bool) -> str:
    """Why a case that no trial decided ends in `error`.

    The errors used up the retries: the reason is the error of the last trial, which erred. Or the
    policy wanted another trial, and `finish()` did not let it start: the reason says so, and adds
    the error of the last trial when that trial erred. An earlier error that a later trial
    superseded is not the reason.
    """
    last = state.trials[-1] if state.trials else None
    error = last.error if last is not None and last.outcome == "error" else None
    shown = None if error is None else f"{error.name}: {error.message}"
    if not wanted and shown is not None:
        return shown
    reason = "run finished before the verdict"
    return reason if shown is None else f"{reason}; last error: {shown}"


def _verdict(
    case: EvalCase[Any, Any], state: _CaseState, policy: TrialPolicy, *, wanted: bool
) -> tuple[CaseOutcome, str | None]:
    """The case outcome and its reason. `wanted` says that the policy wanted another trial.

    When errors ended the trials before the verdict was decided, the outcome is `error`: an error
    trial never turns into a fail. A trial that failed because the task raised an error that is no
    infrastructure problem has that error, and its name and message are the reason of the case.
    """
    counted = state.passes + state.failures
    verdict = decide(state.passes, counted, policy)
    if verdict is None:
        return "error", _reason_without_verdict(state, wanted=wanted)
    if case.xfail is not None:
        if verdict == "fail":
            return "xfail", case.xfail
        return "xpass", f"marked xfail ({case.xfail}) but passed; remove the mark"
    if verdict == "pass":
        return "pass", None
    last_failed = next((t for t in reversed(state.trials) if t.outcome == "fail"), None)
    failed = next((s for s in last_failed.scores if not s.passed), None) if last_failed else None
    detail = ""
    if failed is not None:
        reason = failed.reason if failed.reason is not None else f"value {js_number(failed.value)}"
        detail = f"; {failed.name}: {reason}"
    elif last_failed is not None and last_failed.error is not None:
        detail = f"; {last_failed.error.name}: {last_failed.error.message}"
    early = "; earlyStop ended the case" if policy.early_stop and counted < policy.trials else ""
    return (
        "fail",
        f"{state.passes} of {counted} trials passed, needs {required_passes(policy)}"
        f"{early}{detail}",
    )
