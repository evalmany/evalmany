"""What a run returns: the results of trials, cases and set checks, and the summary of the run."""

from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, field, fields
from typing import TYPE_CHECKING, Any, Literal, TypeVar, cast

from trialkit.core._jsontext import plain_scalar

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
    """The result of one trial. `trial` counts from 1; `error` says why an `error` trial ended."""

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
    # Adapter checks receive only the exception's name and message, not its live traceback.
    exception: ErrorInfo | None = field(default=None, repr=False, compare=False)
    usage_by: UsageBy | None = None
    error_class: Literal["infrastructure", "misuse"] | None = None
    _original_exception: BaseException | None = field(
        default=None, repr=False, compare=False, kw_only=True
    )


@dataclass(frozen=True, slots=True)
class CaseResult:
    """The result of one case.

    A case that ends in `skip` after some trials ran (a run guard or the token budget stopped it
    before its verdict, or the task called `ctx.skip` in a later trial) keeps the `trials`,
    `passes`, `failures` and `errors` of the trials that ran.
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
    """The result of one set check.

    `error_class` classifies an `error` when core can. It is `None` otherwise, for example when
    every covered case errored.
    """

    name: str
    outcome: CheckOutcome
    value: float | None = None
    reason: str | None = None
    data: Any = None
    error_class: Literal["infrastructure", "misuse"] | None = None


@dataclass(frozen=True, slots=True)
class RunError:
    """A failure of the run itself, not of one case: a `redact` hook that raised or returned
    invalid evidence. It makes `ok` false and changes no verdict.
    """

    error_class: Literal["misuse"]
    message: str


@dataclass(frozen=True, slots=True)
class RunSummary:
    """Counts and totals of a run. `ok` is the gate: read it with `stopped_by` and `error`."""

    cases: Mapping[CaseOutcome, int]
    checks: Mapping[CheckOutcome, int]
    # False when a case or a check ended in `fail` or `error`, the run stopped early
    # (`stopped_by`), cases ran and none came to a verdict (every case skipped), a set check
    # skipped because a case that has no `skip` mark skipped while it ran, or the run has an
    # `error`: a run that checked nothing, or only some of its cases, is not `ok`.
    ok: bool
    duration_ms: float
    # Tokens of all trials of the run, also the tokens that a task added before it called
    # `ctx.skip`.
    usage: TokenUsage
    stopped_by: StoppedBy | None = None
    usage_by: UsageBy | None = None
    error: RunError | None = None


@dataclass(frozen=True, slots=True)
class RunResult:
    """What `run_eval` returns: the results of every case and check, and the summary."""

    run_id: str
    eval_name: str
    dataset_id: str
    dataset_hash: str
    cases: tuple[CaseResult, ...]
    checks: tuple[CheckResult, ...]
    summary: RunSummary
    # Errors that reporters raised. They never change an outcome.
    reporter_errors: tuple[ErrorInfo, ...]


_T = TypeVar("_T")
_RECORD_FIELDS: dict[type, tuple[str, ...]] = {
    record: tuple(info.name for info in fields(record) if info.name != "_original_exception")
    for record in (
        TokenUsage,
        UsageBy,
        ErrorInfo,
        Attachment,
        Score,
        TrialResult,
        CaseResult,
        CheckResult,
        RunSummary,
        RunError,
        RunResult,
    )
}


def detach(value: _T) -> _T:
    """Deliver one owned evidence tree, without recursion or retaining an adapter traceback.

    Only already-recorded evidence comes here: core records, plain containers and JSON scalars.
    Keep the container types, insertion order and repeated references within this one view.
    """
    holders: list[tuple[type, Sequence[str], Iterator[Any], list[Any], int]] = [
        (list, (), iter((value,)), [], 0)
    ]
    completed: dict[int, Any] = {}
    while True:
        kind, keys, members, copies, identity = holders[-1]
        for member in members:
            member_kind = type(member)
            member_id = id(member)
            if member_id in completed:
                copies.append(completed[member_id])
                continue
            if member_kind in _RECORD_FIELDS:
                names = _RECORD_FIELDS[member_kind]
                children = map(member.__getattribute__, names)
            elif member_kind is dict:
                names = tuple(member)
                children = iter(member.values())
            elif member_kind in (list, tuple):
                names = ()
                children = iter(member)
            else:
                copies.append(plain_scalar(member))
                continue
            holders.append((member_kind, names, children, [], member_id))
            break
        else:
            holders.pop()
            if kind is dict:
                built = dict(zip(map(plain_scalar, keys), copies, strict=True))
            elif keys:
                built = kind(**dict(zip(keys, copies, strict=True)))
            else:
                built = kind(copies)
            if not holders:
                return cast(_T, built[0])
            completed[identity] = built
            holders[-1][3].append(built)
