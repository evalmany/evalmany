"""What the command line reads from a history: the runs, as dicts with the keys that `--format json`
writes. The classes are for type checkers only; each value is a plain `dict`, in the key order of
the TypeScript command line, so the two write the same JSON.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Literal, NotRequired, TypedDict

from evalmany.core.adapter import RunnerTest

if TYPE_CHECKING:
    from evalmany.cli._history.decode import TrialScore
    from evalmany.core import ReadProblem

CaseOutcome = Literal["pass", "fail", "error", "skip", "xfail", "xpass"]
CheckOutcome = Literal["pass", "fail", "error", "skip"]
TrialOutcome = Literal["pass", "fail", "error"]

# Each case outcome once, in the order that the reports count them.
CASE_OUTCOMES: tuple[CaseOutcome, ...] = ("pass", "fail", "error", "skip", "xfail", "xpass")


class AtLeast(TypedDict):
    atLeast: int


class RunPolicy(TypedDict):
    """The trial policy of a run, as `RunStarted` records it: every field is set."""

    trials: int
    verdict: str | AtLeast
    earlyStop: bool
    errorRetries: int


class RateEstimate(TypedDict):
    """A pass rate with its 95% Wilson bounds when available."""

    passes: int
    n: int
    rate: float
    low: NotRequired[float]
    high: NotRequired[float]


class FailEstimate(TypedDict):
    """A fail rate: a `RateEstimate` that counts the failures, as `fails`."""

    fails: int
    n: int
    rate: float
    low: NotRequired[float]
    high: NotRequired[float]


class DatasetRef(TypedDict):
    id: str
    hash: str
    size: int


class SampleRecord(TypedDict):
    """The case sample of a run, as `RunStarted.sample` records it."""

    cases: int
    seed: str
    total: int
    ids: list[str]


class RecordedError(TypedDict):
    errorClass: NotRequired[Literal["infrastructure", "misuse"]]
    message: NotRequired[str]


class CaseRecord(TypedDict):
    """One case of a run, from its `CaseStarted` and `CaseCompleted` events."""

    caseId: str
    outcome: CaseOutcome
    passes: int
    failures: int
    errors: int
    reason: NotRequired[str]
    error: NotRequired[RecordedError]
    # `sha256:` and the hash of the input, when the case ran and its writer recorded it.
    inputHash: NotRequired[str]
    test: NotRequired[RunnerTest]
    # The tags of the case, from `CaseStarted` or, for a sampled case that never started, from
    # `CaseCompleted`. Empty when neither recorded any.
    tags: list[str]


class CheckRecord(TypedDict):
    """One set check of a run, from its `CheckCompleted` event."""

    name: str
    outcome: CheckOutcome
    reason: NotRequired[str]
    errorClass: NotRequired[Literal["infrastructure", "misuse"]]


class Tokens(TypedDict):
    input: int
    output: int
    cached: NotRequired[int]
    reasoning: NotRequired[int]


class JudgeValues(TypedDict):
    """The values of `data.judge` that the scores of a scorer carry. Each list is sorted."""

    template: list[str]
    model: list[str]
    promptHash: list[str]
    settingsHash: NotRequired[list[str]]
    promptSource: NotRequired[list[str]]
    replyModel: NotRequired[list[str]]


class ScorerRecord(TypedDict):
    """What a run recorded about one scorer."""

    name: str
    versions: list[str]
    judge: JudgeValues


class PairwiseCounts(TypedDict):
    candidate: int
    baseline: int
    tie: int
    orderFlips: int
    orderReported: int
    agreedNotWorse: int


class PairwiseCase(TypedDict):
    caseId: str
    candidate: int
    baseline: int
    tie: int
    orderFlips: int
    orderReported: int
    agreedNotWorse: int


class IntervalRange(TypedDict):
    low: float
    high: float


class PairwiseSummary(TypedDict):
    """Pairwise verdict counts of one scorer, with their rates and nominal 95% intervals."""

    name: str
    version: str
    candidate: int
    baseline: int
    tie: int
    orderFlips: int
    orderReported: int
    agreedNotWorse: int
    n: int
    candidateShare: float
    candidateShareInterval: IntervalRange
    notWorseRate: float | None
    notWorseInterval: IntervalRange
    orderFlipRate: float | None
    orderFlipInterval: IntervalRange
    cases: list[PairwiseCase]


class HistoryRun(TypedDict):
    """One run, read from its events."""

    runId: str
    evalName: str
    # The time of `RunStarted`, ISO 8601.
    time: str
    labels: dict[str, str]
    config: NotRequired[dict[str, Any]]
    configHash: NotRequired[str]
    dataset: DatasetRef
    # The case sample that the run planned, also when it dropped no case.
    sample: NotRequired[SampleRecord]
    policy: RunPolicy
    # True when the run has `RunCompleted`.
    completed: bool
    missingEvidence: NotRequired[Literal["cases", "checks"]]
    # `summary.ok` of `RunCompleted`, or `None` for a run without it.
    ok: bool | None
    stoppedBy: NotRequired[str]
    # The class of `summary.error` in `RunCompleted`: the run itself failed.
    errorClass: NotRequired[Literal["infrastructure", "misuse"]]
    # The file that holds the run.
    file: str
    cases: list[CaseRecord]
    checks: list[CheckRecord]
    outcomes: dict[str, int]
    casePassRate: RateEstimate | None
    trialPassRate: RateEstimate | None
    errors: int
    trials: int
    tokens: Tokens | None
    cost: float | None
    scorerTokens: float | None
    scorerCost: float | None
    metrics: dict[str, list[float]]
    # The case id of each value of `metrics`, in the same order. Absent when not known.
    metricCaseIds: NotRequired[dict[str, list[str]]]
    meanTrialMs: float | None
    scores: dict[str, dict[str, list[float]]]
    pairwise: NotRequired[list[PairwiseSummary]]
    scorers: list[ScorerRecord]


class HistoryFile(TypedDict):
    file: str
    status: Literal["unreadable", "empty", "unusable"] | None
    unreadTail: NotRequired[ReadProblem]


class History(TypedDict):
    runs: list[HistoryRun]
    # The files and lines that were skipped, and why.
    warnings: list[str]
    files: NotRequired[list[HistoryFile]]


class LogEntry(TypedDict):
    """A valid `evalmany.log.v1` entry."""

    sequence: int
    offsetMs: float
    message: str
    data: NotRequired[Any]


class TrialRecord(TypedDict):
    """A trial and its evidence from the source JSONL."""

    trial: int
    # Absent when no trial completion was recorded.
    outcome: NotRequired[TrialOutcome]
    spans: NotRequired[tuple[Any, ...]]
    logs: NotRequired[list[LogEntry]]
    run: NotRequired[dict[str, Any]]
    scores: NotRequired[list[TrialScore]]
    error: NotRequired[str]


# The trials of the runs: per run id, then per case id, in trial order.
TrialRecordsByRun = dict[str, dict[str, list[TrialRecord]]]
