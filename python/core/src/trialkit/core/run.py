"""Runs an eval: the trials of each case, the verdicts, the set checks, and the events."""

from __future__ import annotations

import asyncio
import math
import time
import uuid
from collections import deque
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Generic, Literal

from trialkit.core.checks import evaluate_check
from trialkit.core.definitions import (
    CasePredicate,
    Dataset,
    EvalCase,
    EvalDefinition,
    ExpectedT,
    InputT,
    OutputT,
    TrialPolicy,
)
from trialkit.core.events import (
    EventBus,
    Reporter,
    policy_event,
    summary_event,
    trial_event_fields,
)
from trialkit.core.hashing import dataset_hash
from trialkit.core.policy import decide, required_passes, resolve_policy
from trialkit.core.results import (
    CaseOutcome,
    CaseResult,
    CheckOutcome,
    CheckResult,
    RunResult,
    RunSummary,
    StoppedBy,
    TokenUsage,
    TrialResult,
)
from trialkit.core.trial import Skipped, run_trial
from trialkit.core.util import describe_value, is_plain_object, js_number
from trialkit.core.version import VERSION

PartialChecks = Literal["skip", "fail"]

_MAX_TIMER_MS = 2**31 - 1
DEFAULT_TRIAL_TIMEOUT_MS = 120_000


@dataclass(slots=True)
class _CaseState:
    """The trials of a case while it runs."""

    trials: list[TrialResult] = field(default_factory=list)
    passes: int = 0
    failures: int = 0
    errors: int = 0


class Run(Generic[InputT, ExpectedT]):
    """A started run. A runner adapter calls `run_case` once per test and `finish` once at the end.

    Stop a run by cancelling the task that awaits `run_case`: the task of the subject is cancelled
    and the cancellation propagates. The run records nothing for a case that was cancelled, and it
    is not `ok`: `summary.stopped_by` is `"signal"`, so a run that lost a case never looks clean.
    """

    def __init__(
        self,
        definition: EvalDefinition[Any, Any, Any],
        *,
        run_id: str,
        digest: str,
        policy: TrialPolicy,
        bus: EventBus,
        trial_timeout_ms: int,
        filter: CasePredicate | None,
        partial_checks: PartialChecks,
        token_budget: int | None,
    ) -> None:
        self._definition = definition
        self._id = run_id
        self._hash = digest
        self._policy = policy
        self._bus = bus
        self._timeout_ms = trial_timeout_ms
        self._filter = filter
        self._partial_checks = partial_checks
        self._budget = token_budget
        self._results: dict[str, CaseResult] = {}
        # The ids that `run_case` took, also of the cases that still run: `_results` has only the
        # ones that ended.
        self._started_ids: set[str] = set()
        self._started = time.perf_counter()
        self._input_tokens = 0
        self._output_tokens = 0
        # The first reason that kept a case or a trial from starting. A run that used its budget up
        # exactly is complete: it has no reason.
        self._stopped_by: StoppedBy | None = None
        self._finished: asyncio.Future[RunResult] | None = None

    @property
    def id(self) -> str:
        return self._id

    async def run_case(self, case: EvalCase[InputT, ExpectedT]) -> CaseResult:
        """Runs one case and emits its events.

        Raises a `RuntimeError` when the run is finished, or when a call for this case id started
        before, also when that case still runs. Raises the error of `filter` too: the run then ends
        with `stopped_by` set to `"error"`. When the task that awaits `run_case` is cancelled, the
        cancellation propagates, the case has no result, and the run ends with `stopped_by` set to
        `"signal"`.
        """
        if self._finished is not None:
            raise RuntimeError(f"run {self._id} is finished; start a new run")
        # The id is taken when the call starts, not when the case ends: a second call for the same
        # case can start while the first one still runs, and the results do not have the case yet.
        if case.id in self._started_ids:
            raise RuntimeError(f'case "{case.id}" already started in run {self._id}')
        self._started_ids.add(case.id)
        try:
            skip_reason = self._skip_reason_for(case)
            if skip_reason is None:
                result = await self._run_trials(case)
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
            self._bus.emit(completed)
            return result
        except asyncio.CancelledError:
            # The task that awaits `run_case` was cancelled (Ctrl+C, a timeout around the call): the
            # case has no event and no result, so the run did not run everything. The cancellation
            # goes on.
            self._stop("signal")
            raise
        except Exception:
            # A callback (`filter`) raised, so the case has no result: the run did not run
            # everything. A trial never gets here, because its errors end in its result. The caller
            # gets the error.
            self._stop("error")
            raise

    async def finish(self) -> RunResult:
        """Runs the set checks, emits `RunCompleted` and closes the reporters. Safe to call twice.

        Cases that did not run are missing from `RunResult.cases`. A case that is still running
        starts no new trial after `finish()`, and its result is not recorded.
        """
        if self._finished is None:
            self._finished = asyncio.ensure_future(self._finish())
        return await asyncio.shield(self._finished)

    def _stop(self, cause: StoppedBy) -> None:
        if self._stopped_by is None:
            self._stopped_by = cause

    def _budget_reached(self) -> bool:
        budget = self._budget
        return budget is not None and self._input_tokens + self._output_tokens >= budget

    def _budget_reason(self) -> str:
        return f"token budget of {self._budget} reached"

    def _skip_reason_for(self, case: EvalCase[InputT, ExpectedT]) -> str | None:
        """Why the case does not run, or `None` when it runs."""
        if case.skip is not None:
            return case.skip
        if self._filter is not None and not self._filter(case):
            return "filtered out"
        if not self._budget_reached():
            return None
        self._stop("tokenBudget")
        return self._budget_reason()

    async def _run_trials(self, case: EvalCase[InputT, ExpectedT]) -> CaseResult:
        self._bus.emit({"type": "CaseStarted", "caseId": case.id, "tags": list(case.tags)})
        state = _CaseState()
        # After finish() no trial starts: nobody records it, and its model calls still cost money.
        while (
            self._finished is None and not self._budget_reached() and self._should_continue(state)
        ):
            attempt = len(state.trials) + 1
            self._bus.emit({"type": "TrialStarted", "caseId": case.id, "attempt": attempt})
            trial = await run_trial(
                definition=self._definition,
                case=case,
                attempt=attempt,
                timeout_ms=self._timeout_ms,
                bus=self._bus,
            )
            if isinstance(trial, Skipped):
                # The trial has no result, but its model calls cost tokens, so they count toward
                # the budget.
                self._add_usage(trial.usage)
                return _case_result(case, state, "skip", trial.reason)
            self._record_trial(case, state, trial)
        return self._settle(case, state)

    def _settle(self, case: EvalCase[InputT, ExpectedT], state: _CaseState) -> CaseResult:
        """The case result once no more trials start.

        When the policy wanted another trial but the budget did not let it start, that is why the
        run stopped.
        """
        stopped = self._should_continue(state) and self._budget_reached()
        if stopped:
            self._stop("tokenBudget")
        outcome, reason = _verdict(case, state, self._policy)
        # The budget stopped the trials before the verdict: the case did not finish. That is not
        # an error.
        if outcome == "error" and stopped and state.errors <= self._policy.error_retries:
            return _case_result(case, state, "skip", f"{self._budget_reason()} before the verdict")
        return _case_result(case, state, outcome, reason)

    def _should_continue(self, state: _CaseState) -> bool:
        """True while the policy needs another trial.

        That is when the verdict is open, and the errors did not use up the retries.
        """
        counted = state.passes + state.failures
        if counted >= self._policy.attempts or state.errors > self._policy.error_retries:
            return False
        return not (self._policy.early_stop and decide(state.passes, counted, self._policy))

    def _add_usage(self, usage: TokenUsage | None) -> None:
        if usage is not None:
            self._input_tokens += usage.input_tokens
            self._output_tokens += usage.output_tokens

    def _record_trial(
        self, case: EvalCase[InputT, ExpectedT], state: _CaseState, trial: TrialResult
    ) -> None:
        self._bus.emit({"type": "TrialCompleted", "caseId": case.id, **trial_event_fields(trial)})
        state.trials.append(trial)
        self._add_usage(trial.usage)
        state.passes += trial.outcome == "pass"
        state.failures += trial.outcome == "fail"
        state.errors += trial.outcome == "error"

    async def _finish(self) -> RunResult:
        definition = self._definition
        cases = tuple(
            result
            for case in definition.dataset.cases
            if (result := self._results.get(case.id)) is not None
        )
        checks = tuple(
            evaluate_check(check, definition.dataset.cases, self._results, self._partial_checks)
            for check in definition.checks
        )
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
            if check.data is not None:
                completed["data"] = check.data
            self._bus.emit(completed)
        summary = _summarize(
            cases,
            checks,
            duration_ms=(time.perf_counter() - self._started) * 1000,
            usage=TokenUsage(self._input_tokens, self._output_tokens),
            stopped_by=self._stopped_by,
        )
        self._bus.emit({"type": "RunCompleted", "summary": summary_event(summary)})
        reporter_errors = await self._bus.close()
        return RunResult(
            run_id=self._id,
            eval_name=definition.name,
            dataset_id=definition.dataset.id,
            dataset_hash=self._hash,
            cases=cases,
            checks=checks,
            summary=summary,
            reporter_errors=reporter_errors,
        )


async def start_run(
    definition: EvalDefinition[InputT, OutputT, ExpectedT],
    *,
    reporters: Sequence[Reporter] = (),
    trial_timeout_ms: int = DEFAULT_TRIAL_TIMEOUT_MS,
    labels: Mapping[str, str] | None = None,
    filter: CasePredicate | None = None,
    partial_checks: PartialChecks = "skip",
    token_budget: int | None = None,
) -> Run[InputT, ExpectedT]:
    """Starts a run: validates the input, hashes the dataset and emits `RunStarted`.

    - `reporters`: receive the events. Default: none.
    - `trial_timeout_ms`: cancels a trial that takes longer; the trial ends in `error`. An integer
      from 1 to 2147483647. Default: 120000 (2 minutes).
    - `labels`: free-form labels for the run, for example the git commit. Each value is a string.
    - `filter`: a case that does not match gets the outcome `skip`. When `filter` raises, the case
      does not run, `run_case` raises the error, and the run ends with `stopped_by` set to
      `"error"` (`ok` is false).
    - `partial_checks`: the outcome of a set check when some of its cases did not run: `"skip"`
      (default) or `"fail"`.
    - `token_budget`: stops the run when its trials have used this many tokens. A positive integer.

    Raises a `TypeError` for a definition that is not valid, and a `ValueError` for an option that
    is out of range. A runner adapter uses `start_run`; use `run_eval` to run every case.
    """
    policy = _validate(definition, trial_timeout_ms, labels, partial_checks, token_budget)
    run_id = str(uuid.uuid4())
    hash_ = dataset_hash(definition.dataset)
    bus = EventBus(run_id, reporters)
    run: Run[InputT, ExpectedT] = Run(
        definition,
        run_id=run_id,
        digest=hash_,
        policy=policy,
        bus=bus,
        trial_timeout_ms=trial_timeout_ms,
        filter=filter,
        partial_checks=partial_checks,
        token_budget=token_budget,
    )
    bus.emit(
        {
            "type": "RunStarted",
            "evalName": definition.name,
            "dataset": {
                "id": definition.dataset.id,
                "hash": hash_,
                "size": len(definition.dataset.cases),
            },
            "library": {"name": "trialkit-core", "version": VERSION},
            "policy": policy_event(policy),
            "labels": dict(labels) if labels is not None else {},
        }
    )
    return run


async def run_eval(
    definition: EvalDefinition[InputT, OutputT, ExpectedT],
    *,
    reporters: Sequence[Reporter] = (),
    concurrency: int | float = 1,
    trial_timeout_ms: int = DEFAULT_TRIAL_TIMEOUT_MS,
    labels: Mapping[str, str] | None = None,
    filter: CasePredicate | None = None,
    partial_checks: PartialChecks = "skip",
    token_budget: int | None = None,
) -> RunResult:
    """Runs every case of the eval, then its set checks.

    `concurrency` is the number of cases that run at the same time: an integer >= 1, or `math.inf`.
    Default: 1. The trials of one case always run in sequence. The other options are the options of
    `start_run`.

    The run always finishes. When `filter` raises, the workers stop taking cases, the run emits
    `RunCompleted` (`ok` is false and `stoppedBy` is `"error"`) and closes its reporters, and
    then `run_eval` raises the error again. When the task that runs `run_eval` is cancelled, the
    tasks of the subjects are cancelled, the run emits `RunCompleted` (`ok` is false and
    `stoppedBy` is `"signal"`), and the cancellation propagates. A set check that raises ends in
    `error`: `run_eval` does not raise for it.
    """
    if not (
        (isinstance(concurrency, int) and not isinstance(concurrency, bool) and concurrency >= 1)
        or concurrency == math.inf
    ):
        raise ValueError(
            f"concurrency must be an integer >= 1 or math.inf, got {describe_value(concurrency)}"
        )
    run = await start_run(
        definition,
        reporters=reporters,
        trial_timeout_ms=trial_timeout_ms,
        labels=labels,
        filter=filter,
        partial_checks=partial_checks,
        token_budget=token_budget,
    )
    queue = deque(definition.dataset.cases)

    async def worker() -> None:
        while queue:
            await run.run_case(queue.popleft())

    count = len(queue) if concurrency == math.inf else min(int(concurrency), len(queue))
    workers = [asyncio.ensure_future(worker()) for _ in range(count)]
    try:
        await asyncio.gather(*workers)
    except BaseException as error:
        queue.clear()
        for task in workers:
            task.cancel()
        if isinstance(error, asyncio.CancelledError):
            run._stop("signal")
        await asyncio.gather(*workers, return_exceptions=True)
        await run.finish()
        raise
    return await run.finish()


def _validate(
    definition: EvalDefinition[Any, Any, Any],
    trial_timeout_ms: int,
    labels: Mapping[str, str] | None,
    partial_checks: PartialChecks,
    token_budget: int | None,
) -> TrialPolicy:
    require_text("name", definition.name)
    _validate_scorers(definition.name, definition.scorers)
    _validate_checks(definition.checks)
    _validate_dataset(definition.dataset)
    validate_options(trial_timeout_ms, labels, partial_checks, token_budget)
    return resolve_policy(definition.policy)


def _validate_scorers(eval_name: str, scorers: Sequence[Any]) -> None:
    if len(scorers) == 0:
        raise TypeError(f'eval "{eval_name}" needs at least one scorer')
    for index, scorer in enumerate(scorers):
        require_text(f"scorers[{index}].name", getattr(scorer, "name", None))
        require_text(f"scorers[{index}].version", getattr(scorer, "version", None))
    _require_unique_names("scorer", [scorer.name for scorer in scorers])


def _validate_checks(checks: Sequence[Any]) -> None:
    for index, check in enumerate(checks):
        require_text(f"checks[{index}].name", getattr(check, "name", None))
    _require_unique_names("check", [check.name for check in checks])


def _validate_dataset(dataset: Dataset[Any, Any]) -> None:
    require_text("dataset.id", dataset.id)
    if len(dataset.cases) == 0:
        raise TypeError(f'dataset "{dataset.id}" has no cases')
    ids: set[str] = set()
    for index, case in enumerate(dataset.cases):
        require_text(f"dataset.cases[{index}].id", case.id)
        tags = case.tags
        if not (isinstance(tags, list | tuple) and all(isinstance(tag, str) for tag in tags)):
            raise TypeError(
                f"dataset.cases[{index}].tags must be a list or tuple of strings, "
                f"got {describe_value(tags)}"
            )
        if case.id in ids:
            raise TypeError(f'dataset "{dataset.id}" has two cases with id "{case.id}"')
        ids.add(case.id)


def validate_options(
    trial_timeout_ms: int,
    labels: Mapping[str, str] | None,
    partial_checks: PartialChecks,
    token_budget: int | None,
) -> None:
    if token_budget is not None and not _is_int(token_budget, 1):
        raise ValueError(
            f"token_budget must be a positive integer, got {describe_value(token_budget)}"
        )
    if not (_is_int(trial_timeout_ms, 1) and trial_timeout_ms <= _MAX_TIMER_MS):
        raise ValueError(
            f"trial_timeout_ms must be an integer from 1 to {_MAX_TIMER_MS}, "
            f"got {describe_value(trial_timeout_ms)}"
        )
    if partial_checks not in ("skip", "fail"):
        raise ValueError(
            f"partial_checks must be 'skip' or 'fail', got {describe_value(partial_checks)}"
        )
    if labels is not None:
        _validate_labels(labels)


def _validate_labels(labels: object) -> None:
    if not is_plain_object(labels):
        raise TypeError(f"labels must be a dict of strings, got {describe_value(labels)}")
    for key, value in labels.items():
        if not isinstance(value, str):
            raise TypeError(f"labels.{key} must be a string, got {describe_value(value)}")


def require_text(path: str, value: object) -> None:
    """Raises a `TypeError` unless the value is a non-empty string. `path` names the option."""
    if not isinstance(value, str) or value == "":
        raise TypeError(f"{path} must be a non-empty string, got {describe_value(value)}")


def _require_unique_names(noun: Literal["scorer", "check"], names: Sequence[str]) -> None:
    """Raises when two items have one name: reports key by name, so they would merge."""
    seen: set[str] = set()
    for name in names:
        if name in seen:
            raise TypeError(f'two {noun}s are named "{name}"; give each a name')
        seen.add(name)


def _is_int(value: object, minimum: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= minimum


def _case_result(
    case: EvalCase[Any, Any], state: _CaseState, outcome: CaseOutcome, reason: str | None
) -> CaseResult:
    return CaseResult(
        case_id=case.id,
        tags=tuple(case.tags),
        outcome=outcome,
        trials=tuple(state.trials),
        passes=state.passes,
        failures=state.failures,
        errors=state.errors,
        reason=reason,
    )


def _verdict(
    case: EvalCase[Any, Any], state: _CaseState, policy: TrialPolicy
) -> tuple[CaseOutcome, str | None]:
    """The case outcome and its reason.

    When errors ended the trials before the verdict was decided, the outcome is `error`: an error
    trial never turns into a fail.
    """
    counted = state.passes + state.failures
    verdict = decide(state.passes, counted, policy)
    if verdict is None:
        last_error = next((t.error for t in reversed(state.trials) if t.error is not None), None)
        reason = f"{last_error.name}: {last_error.message}" if last_error else "no trial ran"
        return "error", reason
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
    return (
        "fail",
        f"{state.passes} of {counted} trials passed, needs {required_passes(policy)}{detail}",
    )


def _summarize(
    cases: Sequence[CaseResult],
    checks: Sequence[CheckResult],
    *,
    duration_ms: float,
    usage: TokenUsage,
    stopped_by: StoppedBy | None,
) -> RunSummary:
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
        case_counts["fail"] + case_counts["error"] + check_counts["fail"] + check_counts["error"]
    )
    return RunSummary(
        cases=case_counts,
        checks=check_counts,
        ok=failed == 0 and stopped_by is None,
        duration_ms=duration_ms,
        usage=usage,
        stopped_by=stopped_by,
    )
