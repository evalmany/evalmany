"""Runs an eval: the trials of each case, the verdicts, the set checks, and the events."""

from __future__ import annotations

import asyncio
import functools
import json
import math
import time
import uuid
from collections import deque
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from typing import Any, Generic, Literal

from trialkit.core._checks import evaluate_check, skipped_while_running
from trialkit.core._definitions import (
    CasePredicate,
    EvalCase,
    EvalDefinition,
    ExpectedT,
    InputT,
    OutputT,
    PartialChecks,
)
from trialkit.core._errors import SuiteEnded, to_error_info
from trialkit.core._events import (
    EventBus,
    Reporter,
    policy_event,
    summary_event,
    trial_event_fields,
)
from trialkit.core._hashing import config_hash
from trialkit.core._jsontext import describe_value, js_number, json_text
from trialkit.core._policy import TrialPolicy, decide, required_passes
from trialkit.core._results import (
    CaseOutcome,
    CaseResult,
    CheckOutcome,
    CheckResult,
    ErrorInfo,
    RunResult,
    RunSummary,
    StoppedBy,
    TokenUsage,
    TrialResult,
    UsageBy,
    detach,
)
from trialkit.core._trial import CaseProgram, DefinitionProgram, Skipped, run_trial
from trialkit.core._usage import UsageCounter
from trialkit.core._util import call_in_thread, hint_keywords, plain_result, require_real_timers
from trialkit.core._validate import (
    DEFAULT_TRIAL_TIMEOUT_MS,
    CheckedDefinition,
    RunOptions,
    check_definition,
    resolve_concurrency,
    resolve_options,
)
from trialkit.core._version import VERSION


@dataclass(slots=True)
class _CaseState:
    """The trials of a case while it runs."""

    trials: list[TrialResult] = field(default_factory=list)
    passes: int = 0
    failures: int = 0
    errors: int = 0
    # The number of trials that started, also the ones that ended in `ctx.skip`.
    started: int = 0


class Run(Generic[InputT, ExpectedT]):
    """A started run. A runner adapter calls `run_case` once per test and `finish` once at the end.

    Stop a run by cancelling the asyncio task that awaits `run_case`: the asyncio task of the trial
    is cancelled and the cancellation propagates. The run records nothing for a case that was
    cancelled, and it is not `ok`: `summary.stopped_by` is `"signal"`, so a run that lost a case
    never looks clean.
    """

    def __init__(
        self,
        checked: CheckedDefinition,
        options: RunOptions,
        *,
        run_id: str,
        bus: EventBus,
        retain_exceptions: bool = False,
    ) -> None:
        self._checked = checked
        self._definition = checked.definition
        self._id = run_id
        self._hash = checked.digest
        self._policy = checked.policy
        self._bus = bus
        self._timeout_ms = options.trial_timeout_ms
        self._filter = options.filter
        self._partial_checks = options.partial_checks
        self._budget = options.token_budget
        self._results: dict[str, CaseResult] = {}
        self._retain_exceptions = retain_exceptions
        # The ids that `run_case` took, also of the cases that still run: `_results` has only the
        # ones that ended.
        self._started_ids: set[str] = set()
        self._started = time.perf_counter()
        self._dataset_cases = {case.id: case for case in self._definition.dataset.cases}
        self._usage = UsageCounter()
        self._task_usage = UsageCounter()
        self._scorer_usage = UsageCounter()
        # The first reason that kept a case or a trial from starting. A run that used its budget up
        # exactly is complete: it has no reason.
        self._stopped_by: StoppedBy | None = None
        self._finished: asyncio.Future[RunResult] | None = None
        self._run_timeout_ms = options.run_timeout_ms
        self._run_deadline = (
            self._started + options.run_timeout_ms / 1000
            if options.run_timeout_ms is not None
            else None
        )
        self._max_errors = options.max_errors
        self._error_trials = 0
        self._guard_cause: Literal["runTimeout", "maxErrors", "error"] | None = None
        loop = asyncio.get_running_loop()
        self._guard: asyncio.Future[tuple[str, str, float]] = loop.create_future()
        self._run_timer = (
            loop.call_later(options.run_timeout_ms / 1000, self._wake_run_deadline)
            if options.run_timeout_ms is not None
            else None
        )

    @property
    def id(self) -> str:
        return self._id

    async def run_case(
        self, case: EvalCase[InputT, ExpectedT], *, program: CaseProgram | None = None
    ) -> CaseResult:
        """Runs one case, emits its events, and returns a detached view of its evidence.

        Raises a `RuntimeError` when the run is finished, the case id is outside its dataset,
        or a call for this case id started before, also when that case still runs. Raises the
        error of `filter` too: the run then ends with `stopped_by` set to `"error"`. When the
        task that awaits `run_case` is cancelled, the cancellation propagates, the case has no
        result, and the run ends with `stopped_by` set to `"signal"`.

        `program` is what each trial of the case runs. Default: the task on the input of the case,
        then the scorers. Only the test form of `trialkit.core.adapter` gives another one.
        """
        return detach(await self._run_case(case, program=program))

    async def _run_case(
        self, case: EvalCase[InputT, ExpectedT], *, program: CaseProgram | None = None
    ) -> CaseResult:
        if self._finished is not None:
            raise RuntimeError(f"run {self._id} is finished; start a new run")
        if case.id not in self._dataset_cases:
            raise RuntimeError(
                f"case {describe_value(case.id)} is not in the dataset of run {self._id}"
            )
        # The id is taken when the call starts, not when the case ends: a second call for the same
        # case can start while the first one still runs, and the results do not have the case yet.
        if case.id in self._started_ids:
            raise RuntimeError(f"case {describe_value(case.id)} already started in run {self._id}")
        self._started_ids.add(case.id)
        case = self._dataset_cases[case.id]
        try:
            skip_reason = self._skip_reason_for(case)
            if skip_reason is None:
                program = program or DefinitionProgram(self._checked, case)
                result = await self._run_trials(case, program)
            else:
                result = _case_result(case, _CaseState(), "skip", skip_reason)
            # A case that ends after finish() (for example, when run_eval stopped on an error) is
            # not recorded.
            if self._finished is not None:
                return result
            self._results[case.id] = result
            completed: dict[str, Any] = {
                "type": "CaseCompleted",
                "caseId": result.case_id,
                "outcome": result.outcome,
            }
            if result.reason is not None:
                completed["reason"] = result.reason
            completed.update(passes=result.passes, failures=result.failures, errors=result.errors)
            if result.input_hash is not None:
                completed["inputHash"] = result.input_hash
            self._bus.emit(completed)
            return result
        except asyncio.CancelledError as error:
            # Only the explicit internal reason denotes suite close; caller messages do not.
            if not (error.args and isinstance(error.args[0], SuiteEnded)):
                self._stop("signal")
            raise
        except Exception:
            # A callback (`filter`) raised, so the case has no result: the run did not run
            # everything. A trial never gets here, because its errors end in its result. The caller
            # gets the error.
            self._stop("error")
            raise

    async def finish(self) -> RunResult:
        """Runs the set checks and closes reporters once; gives each caller its own result.

        Cases that did not run are missing from `RunResult.cases`. A case that is still running
        starts no new trial after `finish()`, and its result is not recorded.
        """
        return detach(await self._finish_once())

    async def _finish_once(self) -> RunResult:
        if self._finished is None:
            self._finished = asyncio.ensure_future(self._finish())
        return await asyncio.shield(self._finished)

    def _stop(self, cause: StoppedBy) -> None:
        if self._stopped_by is None:
            self._stopped_by = cause

    def _budget_reached(self) -> bool:
        budget = self._budget
        return budget is not None and self._usage.input_tokens + self._usage.output_tokens >= budget

    def _budget_reason(self) -> str:
        return f"token budget of {self._budget} reached"

    def _halt(
        self, cause: Literal["runTimeout", "maxErrors", "error"], *, at: float | None = None
    ) -> None:
        if self._guard_cause is not None or self._finished is not None:
            return
        self._guard_cause = cause
        name = "TimeoutError" if cause == "runTimeout" else "AbortError"
        self._guard.set_result(
            (name, self._guard_reason(), time.perf_counter() if at is None else at)
        )

    def _expire_run(self) -> None:
        if self._run_deadline is not None and time.perf_counter() > self._run_deadline:
            self._halt("runTimeout", at=self._run_deadline)

    def _wake_run_deadline(self) -> None:
        if self._run_deadline is None or self._guard.done() or self._finished is not None:
            return
        remaining = self._run_deadline - time.perf_counter()
        if remaining < 0:
            self._halt("runTimeout", at=self._run_deadline)
        else:
            # A timer wake alone does not establish expiry on the run's clock. Avoid polling at
            # zero delay when it lands exactly on the (still on-time) millisecond boundary.
            self._run_timer = self._guard.get_loop().call_later(
                max(remaining, 0.001), self._wake_run_deadline
            )

    def _guard_cut(self) -> None:
        if self._guard_cause is not None:
            self._stop(self._guard_cause)

    def _guard_reason(self) -> str:
        if self._guard_cause == "runTimeout":
            return f"run timed out after {self._run_timeout_ms} ms"
        if self._guard_cause == "error":
            return "run stopped after usage overflow"
        return f"error limit of {self._max_errors} reached"

    def _skip_reason_for(self, case: EvalCase[InputT, ExpectedT]) -> str | None:
        """Why the case does not run, or `None` when it runs."""
        if case.skip is not None:
            return case.skip
        if self._filter is not None and not plain_result("filter", self._filter(case)):
            return "filtered out"
        self._expire_run()
        if self._guard_cause is not None:
            self._stop(self._guard_cause)
            return self._guard_reason()
        if not self._budget_reached():
            return None
        self._stop("tokenBudget")
        return self._budget_reason()

    async def _run_trials(
        self, case: EvalCase[InputT, ExpectedT], program: CaseProgram
    ) -> CaseResult:
        self._bus.emit({"type": "CaseStarted", "caseId": case.id, "tags": list(case.tags)})
        state = _CaseState()
        # After finish() no trial starts: nobody records it, and its model calls still cost money.
        while (
            self._finished is None
            and self._guard_cause is None
            and not self._budget_reached()
            and self._should_continue(state)
        ):
            self._expire_run()
            if self._guard_cause is not None:
                break
            number = len(state.trials) + 1
            origin = time.perf_counter()
            self._bus.emit(
                {"type": "TrialStarted", "caseId": case.id, "trial": number}, origin=origin
            )
            state.started += 1
            trial = await run_trial(
                case_id=case.id,
                program=program,
                trial=number,
                timeout_ms=self._timeout_ms,
                bus=self._bus,
                stop=self._guard,
                on_stop=self._guard_cut,
                origin=origin,
                retain_exception=self._retain_exceptions,
                run_deadline=self._run_deadline,
                expire_run=self._expire_run,
            )
            if not self._record_trial(case, state, trial, origin):
                return _case_result(
                    case, state, "error", _reason_without_verdict(state, wanted=False), program
                )
            if isinstance(trial, Skipped):
                return _skipped(case, state, trial, self._policy, program)
        return self._settle(case, state, program)

    def _settle(
        self, case: EvalCase[InputT, ExpectedT], state: _CaseState, program: CaseProgram
    ) -> CaseResult:
        """The case result once no more trials start.

        When the policy wanted another trial but the budget did not let it start, that is why the
        run stopped.
        """
        wanted = self._should_continue(state)
        stopped: StoppedBy | None = None
        if wanted:
            if self._guard_cause is not None:
                stopped = self._guard_cause
            elif self._budget_reached():
                stopped = "tokenBudget"
        if stopped is not None:
            self._stop(stopped)
        outcome, reason = _verdict(case, state, self._policy, wanted=wanted)
        # The budget stopped the trials before the verdict: the case did not finish. That is not
        # an error.
        if outcome == "error" and stopped is not None:
            cause = self._budget_reason() if stopped == "tokenBudget" else self._guard_reason()
            reason = f"{cause} before the verdict"
            return _case_result(case, state, "skip", reason, program)
        return _case_result(case, state, outcome, reason, program)

    def _should_continue(self, state: _CaseState) -> bool:
        """True while the policy needs another trial.

        That is when the verdict is open, and the errors did not use up the retries.
        """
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
        trial: TrialResult | Skipped,
        origin: float,
    ) -> bool:
        accepted = True
        try:
            usage = trial.usage
            if usage is None and isinstance(trial, TrialResult) and trial._usage_recorded:
                usage = TokenUsage(0, 0)
            self._add_usage(usage, trial.usage_by)
        except ValueError as error:
            accepted = False
            info = to_error_info(error)
            recorded = ErrorInfo(info.name, info.message) if self._retain_exceptions else None
            if isinstance(trial, Skipped):
                trial = TrialResult(
                    trial=state.started,
                    outcome="error",
                    error_class="misuse",
                    error=info,
                    scores=(),
                    duration_ms=max(0.0, (time.perf_counter() - origin) * 1000),
                    exception=recorded,
                    _original_exception=error if self._retain_exceptions else None,
                    attachments=trial.attachments,
                    metrics=trial.metrics,
                    trace_id=trial.trace_id,
                    spans=trial.spans,
                )
            else:
                trial = replace(
                    trial,
                    outcome="error",
                    error_class="misuse",
                    error=info,
                    scores=(),
                    usage=None,
                    usage_by=None,
                    exception=recorded,
                    _original_exception=error if self._retain_exceptions else None,
                )
            self._halt("error")
        if isinstance(trial, Skipped):
            return True
        if self._bus.has_reporters:
            self._bus.emit(
                {"type": "TrialCompleted", "caseId": case.id, **trial_event_fields(trial)}
            )
        state.trials.append(trial)
        state.passes += trial.outcome == "pass"
        state.failures += trial.outcome == "fail"
        state.errors += trial.outcome == "error"
        self._error_trials += trial.outcome == "error"
        if self._max_errors is not None and self._error_trials >= self._max_errors:
            self._halt("maxErrors")
        if not accepted and self._should_continue(state):
            self._guard_cut()
        return accepted

    async def _finish(self) -> RunResult:
        if self._run_timer is not None:
            self._run_timer.cancel()
        definition = self._definition
        cases = tuple(
            result
            for case in definition.dataset.cases
            if (result := self._results.get(case.id)) is not None
        )
        # A check runs user code (`where`, `evaluate`), so it runs in a worker thread: a check that
        # blocks does not block the event loop, and so not the reporters.
        results: list[CheckResult] = []
        for set_check in definition.checks:
            evaluate = functools.partial(
                evaluate_check,
                set_check,
                definition.dataset.cases,
                self._results,
                self._partial_checks,
                self._policy.trials,
            )
            results.append(await call_in_thread(evaluate))
        checks = tuple(results)
        for check in checks:
            completed: dict[str, Any] = {
                "type": "CheckCompleted",
                "name": check.name,
                "outcome": check.outcome,
            }
            if check.value is not None:
                completed["value"] = check.value
            if check.reason is not None:
                completed["reason"] = check.reason
            if check.error_class is not None:
                completed["errorClass"] = check.error_class
            if check.data is not None:
                completed["data"] = check.data
            self._bus.emit(completed)
        partial = skipped_while_running(cases, checks, definition.dataset.cases) is not None or any(
            check._incomplete_trials for check in checks
        )
        summary = self._summarize(cases, checks, partial=partial)
        self._bus.emit({"type": "RunCompleted", "summary": summary_event(summary)})
        reporter_errors = await self._bus.close(max(self._timeout_ms, 120_000))
        return RunResult(
            run_id=self._id,
            eval_name=definition.name,
            dataset_id=self._checked.dataset_id,
            dataset_hash=self._hash,
            cases=cases,
            checks=checks,
            summary=summary,
            reporter_errors=reporter_errors,
        )

    def _summarize(
        self, cases: Sequence[CaseResult], checks: Sequence[CheckResult], *, partial: bool
    ) -> RunSummary:
        """The summary of a run. `ok` is false when:

        - a case or a set check ended in `fail` or `error`,
        - the run stopped early,
        - no case came to a verdict (`pass`, `fail`, `xfail` or `xpass`), even if
          set checks ran, or
        - `partial` is true: a set check skipped because a case skipped while it ran, so the check
          covered only some of the cases.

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
        return RunSummary(
            cases=case_counts,
            checks=check_counts,
            ok=failed == 0 and self._stopped_by is None and verdicts > 0 and not partial,
            duration_ms=(time.perf_counter() - self._started) * 1000,
            usage=self._usage.snapshot(),
            usage_by=UsageBy(
                task=self._task_usage.snapshot() if self._task_usage.recorded else None,
                scorers=self._scorer_usage.snapshot(),
            )
            if self._scorer_usage.recorded
            else None,
            stopped_by=self._stopped_by,
        )


async def start_run(  # noqa: PLR0913 - the options of a run: one keyword for each
    definition: EvalDefinition[InputT, OutputT, ExpectedT],
    *,
    reporters: Sequence[Reporter] | None = (),
    trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
    run_timeout_ms: int | None = None,
    max_errors: int | None = None,
    labels: Mapping[str, str] | None = None,
    config: Mapping[str, Any] | None = None,
    filter: CasePredicate | None = None,
    partial_checks: PartialChecks | None = "skip",
    token_budget: int | None = None,
) -> Run[InputT, ExpectedT]:
    """Starts a run: checks the input, hashes the dataset and emits `RunStarted`.

    Each option may be `None`: that is its default, as `undefined` is in TypeScript. A whole `float`
    such as `60.0 * 1000` counts as the `int`.

    - `reporters`: a list or tuple of reporters. They receive the events. Default: none.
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
      config. trialkit does not store or change it. Default: none, and `RunStarted` has neither
      field. A value that is not JSON raises a `TypeError`.
    - `filter`: a function of a case. A case that does not match gets the outcome `skip`. When
      `filter` raises, the case does not run, `run_case` raises the error, and the run ends with
      `stopped_by` set to `"error"` (`ok` is false).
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
        trial_timeout_ms=trial_timeout_ms,
        run_timeout_ms=run_timeout_ms,
        max_errors=max_errors,
        labels=labels,
        config=config,
        filter=filter,
        partial_checks=partial_checks,
        token_budget=token_budget,
    )
    return await begin_run(check_definition(definition), options)


async def begin_run(
    checked: CheckedDefinition, options: RunOptions, *, retain_exceptions: bool = False
) -> Run[Any, Any]:
    """Starts the run of a definition and options that passed their checks: emits `RunStarted`.

    `start_run` checks its input and calls this. `create_suite` checks its input when the test
    module is collected, and calls this when the first test runs.
    """
    __tracebackhide__ = True
    require_real_timers()
    definition = checked.definition
    started: dict[str, Any] = {
        "type": "RunStarted",
        "evalName": definition.name,
        "dataset": {
            "id": checked.dataset_id,
            "hash": checked.digest,
            "size": len(definition.dataset.cases),
        },
        "library": {"name": "trialkit-core", "version": VERSION},
        "policy": policy_event(checked.policy),
        "labels": dict(options.labels),
    }
    if options.config is not None:
        # Use the JSON value that is written and hashed, including arrays instead of tuples.
        config = json.loads(json_text(options.config))
        started["config"] = config
        started["configHash"] = config_hash(config)
    run_id = str(uuid.uuid4())
    bus = EventBus(run_id, options.reporters)
    run: Run[Any, Any] = Run(
        checked, options, run_id=run_id, bus=bus, retain_exceptions=retain_exceptions
    )
    bus.emit(started)
    return run


@hint_keywords
async def run_eval(  # noqa: PLR0913 - the options of `start_run` and `concurrency`: one keyword for each
    definition: EvalDefinition[InputT, OutputT, ExpectedT],
    *,
    reporters: Sequence[Reporter] | None = (),
    concurrency: int | float | None = 1,
    trial_timeout_ms: int | None = DEFAULT_TRIAL_TIMEOUT_MS,
    run_timeout_ms: int | None = None,
    max_errors: int | None = None,
    labels: Mapping[str, str] | None = None,
    config: Mapping[str, Any] | None = None,
    filter: CasePredicate | None = None,
    partial_checks: PartialChecks | None = "skip",
    token_budget: int | None = None,
) -> RunResult:
    """Runs every case of the eval, then its set checks.

    `concurrency` is the number of cases that run at the same time: an integer >= 1, or `math.inf`.
    Default: 1. The trials of one case always run in sequence. A task that is a plain function runs
    in a worker thread, so a case that blocks does not stop the others. The other options are the
    options of `start_run`, and `None` is the default for each of them, `concurrency` included.

    The run always finishes. When `filter` raises, the workers stop taking cases, the run emits
    `RunCompleted` (`ok` is false and `stoppedBy` is `"error"`) and closes its reporters, and
    then `run_eval` raises the error again. When the asyncio task that runs `run_eval` is
    cancelled, the asyncio tasks of the trials are cancelled, the run emits `RunCompleted` (`ok`
    is false and `stoppedBy` is `"signal"`), and the cancellation propagates. An exception from a
    set check's `evaluate` is `fail`, unless it is infrastructure or misuse (`error`).
    The exception does not propagate from `run_eval`.
    """
    __tracebackhide__ = True
    limit = resolve_concurrency(concurrency)
    run = await start_run(
        definition,
        reporters=reporters,
        trial_timeout_ms=trial_timeout_ms,
        run_timeout_ms=run_timeout_ms,
        max_errors=max_errors,
        labels=labels,
        config=config,
        filter=filter,
        partial_checks=partial_checks,
        token_budget=token_budget,
    )
    queue = deque(run._definition.dataset.cases)

    async def worker() -> None:
        while queue:
            await run._run_case(queue.popleft())

    count = len(queue) if limit == math.inf else min(int(limit), len(queue))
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
        raise
    return await run.finish()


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
    trial: Skipped,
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
        return _case_result(case, state, "skip", trial.reason, program)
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
