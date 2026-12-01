"""What a run returns: the results of trials, cases and set checks, and the summary of the run."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal

if TYPE_CHECKING:
    from trialkit.core._spans import Span


TrialOutcome = Literal["pass", "fail", "error"]
CaseOutcome = Literal["pass", "fail", "error", "skip", "xfail", "xpass"]
CheckOutcome = Literal["pass", "fail", "error", "skip"]
# Why a run stopped early. "tokenBudget": the token budget kept a case or a trial from starting.
# "runTimeout" and "maxErrors": the run deadline or error-trial limit stopped work.
# "signal": a stop from outside (a cancelled run) kept work from starting. "error": a callback
# (`filter`) raised, so a case did not run. The first cause wins.
StoppedBy = Literal["tokenBudget", "runTimeout", "maxErrors", "signal", "error"]


@dataclass(frozen=True, slots=True)
class TokenUsage:
    """Tokens of a model. None means unreported; aggregated trials zero-fill input and output."""

    input_tokens: int | None = None
    output_tokens: int | None = None
    cached_input_tokens: int | None = None
    reasoning_tokens: int | None = None
    cost: float | None = None


@dataclass(frozen=True, slots=True)
class UsageBy:
    """Usage reported by the task and by scorers."""

    task: TokenUsage | None = None
    scorers: TokenUsage | None = None


@dataclass(frozen=True, slots=True)
class ErrorInfo:
    """A thrown error: its class name, its message, the traceback, and the error behind it."""

    name: str
    message: str
    stack: str | None = None
    cause: ErrorInfo | None = None


@dataclass(frozen=True, slots=True)
class Attachment:
    """A named value that the task recorded with `ctx.attach`, or that core recorded as `run`.

    Core records one attachment named `run` for each call of the task, with the value
    `{"input": ..., "output": ...}`. The `output` is the value as it is when it is JSON, else its
    `describe_value` text, and it is missing when the task raised.
    """

    name: str
    value: Any


@dataclass(frozen=True, slots=True)
class Score:
    """A score as recorded on a trial: a scorer result with the name and version of the scorer."""

    name: str
    version: str
    value: float
    passed: bool
    reason: str | None = None
    data: Any = None


@dataclass(frozen=True, slots=True)
class TrialResult:
    trial: int
    outcome: TrialOutcome
    scores: tuple[Score, ...]
    duration_ms: float
    usage: TokenUsage | None = None
    # Numbers that the task recorded with `ctx.metric`, for example a latency.
    metrics: Mapping[str, float] | None = None
    error: ErrorInfo | None = None
    trace_id: str | None = None
    attachments: tuple[Attachment, ...] = ()
    # Finished agent spans that the task recorded, in record order.
    spans: tuple[Span, ...] = ()
    # Only adapter runs retain an exception to show its traceback. `run_eval` and `start_run`
    # keep ErrorInfo instead, so results do not retain user frames. No event records exceptions.
    exception: BaseException | None = field(default=None, repr=False, compare=False)
    usage_by: UsageBy | None = None
    error_class: Literal["infrastructure", "misuse"] | None = None
    # Preserves explicit all-zero usage when the public usage field is omitted.
    _usage_recorded: bool = field(default=False, repr=False, compare=False)


@dataclass(frozen=True, slots=True)
class CaseResult:
    """The result of one case.

    A case that ends in `skip` after some trials ran (the token budget stopped it before its
    verdict, or the task called `ctx.skip` in a later trial) keeps the `trials`, `passes`,
    `failures` and `errors` of the trials that ran.
    """

    case_id: str
    tags: tuple[str, ...]
    outcome: CaseOutcome
    trials: tuple[TrialResult, ...]
    passes: int
    failures: int
    # The number of trials that ended in `error`.
    errors: int
    reason: str | None = None
    # `sha256:` and the SHA-256 of the canonical JSON of the input of the case, when the case ran
    # and its input is known. The test form knows it from its first `run` call.
    input_hash: str | None = None


@dataclass(frozen=True, slots=True)
class CheckResult:
    name: str
    outcome: CheckOutcome
    value: float | None = None
    reason: str | None = None
    data: Any = None
    error_class: Literal["infrastructure", "misuse"] | None = None
    _incomplete_trials: bool = field(default=False, repr=False, compare=False)
    # None is a public result without coverage; () records a slice with no runtime skips.
    _runtime_skips: tuple[str, ...] | None = field(default=None, repr=False, compare=False)
    _covered_cases: tuple[str, ...] = field(default=(), repr=False, compare=False)
    _missing_cases: tuple[str, ...] = field(default=(), repr=False, compare=False)


@dataclass(frozen=True, slots=True)
class RunSummary:
    cases: Mapping[CaseOutcome, int]
    checks: Mapping[CheckOutcome, int]
    # False when a case or a check ended in `fail` or `error`, the run stopped early
    # (`stopped_by`), cases ran and none came to a verdict (every case skipped), or a set check
    # skipped because a case that has no `skip` mark skipped while it ran: a run that checked
    # nothing, or only some of its cases, is not `ok`.
    ok: bool
    duration_ms: float
    # Tokens of all trials of the run, also the tokens that a task added before it called
    # `ctx.skip`.
    usage: TokenUsage
    stopped_by: StoppedBy | None = None
    usage_by: UsageBy | None = None


@dataclass(frozen=True, slots=True)
class RunResult:
    run_id: str
    eval_name: str
    dataset_id: str
    dataset_hash: str
    cases: tuple[CaseResult, ...]
    checks: tuple[CheckResult, ...]
    summary: RunSummary
    # Errors that reporters raised. They never change an outcome.
    reporter_errors: tuple[ErrorInfo, ...]
