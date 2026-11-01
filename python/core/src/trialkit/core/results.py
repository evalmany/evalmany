"""What a run returns: the results of trials, cases and set checks, and the summary of the run."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal

TrialOutcome = Literal["pass", "fail", "error"]
CaseOutcome = Literal["pass", "fail", "error", "skip", "xfail", "xpass"]
CheckOutcome = Literal["pass", "fail", "error", "skip"]
StoppedBy = Literal["tokenBudget", "signal"]


@dataclass(frozen=True, slots=True)
class TokenUsage:
    """Tokens of a model. A trial records only the counts that its subject reported."""

    input_tokens: int = 0
    output_tokens: int = 0


@dataclass(frozen=True, slots=True)
class ErrorInfo:
    """A thrown error: its class name, its message, the traceback, and the error behind it."""

    name: str
    message: str
    stack: str | None = None
    cause: ErrorInfo | None = None


@dataclass(frozen=True, slots=True)
class Attachment:
    """A named value that the subject recorded with `ctx.attach`."""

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
    attempt: int
    outcome: TrialOutcome
    scores: tuple[Score, ...]
    duration_ms: float
    usage: TokenUsage | None = None
    # Numbers that the subject recorded with `ctx.metric`, for example a latency.
    metrics: Mapping[str, float] | None = None
    error: ErrorInfo | None = None
    trace_id: str | None = None
    attachments: tuple[Attachment, ...] = ()


@dataclass(frozen=True, slots=True)
class CaseResult:
    case_id: str
    tags: tuple[str, ...]
    outcome: CaseOutcome
    trials: tuple[TrialResult, ...]
    passes: int
    failures: int
    # The number of trials that ended in `error`.
    errors: int
    reason: str | None = None


@dataclass(frozen=True, slots=True)
class CheckResult:
    name: str
    outcome: CheckOutcome
    value: float | None = None
    reason: str | None = None
    data: Any = None


@dataclass(frozen=True, slots=True)
class RunSummary:
    cases: Mapping[CaseOutcome, int]
    checks: Mapping[CheckOutcome, int]
    # False when a case or a check ended in `fail` or `error`, or the token budget or a stop from
    # outside (a cancelled run) kept work from starting.
    ok: bool
    duration_ms: float
    usage: TokenUsage
    stopped_by: StoppedBy | None = None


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
