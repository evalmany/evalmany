"""The summary of a history and the comparison of two histories: dicts with the keys that
`--format json` writes, in the key order of the TypeScript command line. The classes are for type
checkers only.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Literal, NotRequired, TypedDict

from evalmany.cli._history.types import (
    CaseRecord,
    CheckRecord,
    HistoryRun,
    PairwiseSummary,
    RateEstimate,
    RunPolicy,
    SampleRecord,
)
from evalmany.core.util import describe_value


@dataclass(frozen=True, slots=True)
class SummaryOptions:
    """Summary report options (`None` selects defaults)."""

    # The names whose values split the runs of an eval into series: labels, `config` and
    # `config.<path>`. Default: `model` and `prompt`.
    by: list[str] | None = None
    # Labels whose changes inside a series are marked. Default: `prompt` when `by` omits it.
    mark: list[str] | None = None
    eval_name: str | None = None
    # Keep only the runs that started at or after this time, in milliseconds since the epoch.
    since: int | None = None
    last: int | None = None
    k: list[int] | None = None


@dataclass(frozen=True, slots=True)
class ComparisonSettings:
    """Pairing and gate options shared by the command and the model."""

    # The names whose values pair the runs. Default: `model`.
    by: list[str] | None = None
    # The cases that fail the gate when they get worse: tags, `all` or `none`. Default:
    # `regression`.
    gate_flips: list[str] | Literal["all", "none"] | None = None
    # False disables the paired case-mean 95% interval rate gate (coverage still applies).
    gate_rate: bool = True
    max_cost: float | None = None
    min_coverage: float = 0.8
    allow_dataset_change: bool = False
    k: list[int] | None = None
    allow_removed: list[str] | None = None

    def __post_init__(self) -> None:
        value = self.min_coverage
        if (
            isinstance(value, bool)
            or not isinstance(value, (int, float))
            or not math.isfinite(value)
            or not 0 < value <= 1
        ):
            raise ValueError(
                "compare_runs: min_coverage must be finite and in (0, 1], "
                f"got {describe_value(value)}"
            )
        if not isinstance(self.allow_dataset_change, bool):
            raise TypeError(
                "compare_runs: allow_dataset_change must be a boolean, "
                f"got {describe_value(self.allow_dataset_change)}"
            )


@dataclass(frozen=True, slots=True)
class CompareOptions(ComparisonSettings):
    """Comparison options (`None` selects defaults for optional fields; all runs by default)."""

    base_config: list[str] | None = None
    head_config: list[str] | None = None


class GateRule(TypedDict):
    """The rule that decided which evals regressed."""

    flips: str | list[str]
    rate: bool
    maxCost: NotRequired[float]
    minCoverage: float
    allowDatasetChange: bool


class SeriesRun(HistoryRun):
    """A run in a series, with its changes since the previous completed run of the series."""

    datasetChanged: bool
    policyChanges: list[dict[str, Any]]
    labelChanges: list[dict[str, str]]


class Flips(TypedDict):
    previousRunId: str
    latestRunId: str
    cases: list[dict[str, Any]]
    inputChanged: NotRequired[list[str]]


class SeriesSummary(TypedDict):
    key: list[str]
    name: str
    runs: list[SeriesRun]
    caseConsistency: list[dict[str, Any]]
    scoreDistributions: list[dict[str, Any]]
    flips: Flips | None
    pairwise: NotRequired[list[PairwiseSummary]]
    passK: NotRequired[list[dict[str, Any]]]


class EvalSummary(TypedDict):
    name: str
    series: list[SeriesSummary]


class HistorySummary(TypedDict):
    by: list[str]
    mark: list[str]
    since: str | None
    last: int | None
    k: NotRequired[list[int]]
    evals: list[EvalSummary]


class RunRef(TypedDict):
    """The run that one side contributes for a series."""

    runId: str
    time: str
    labels: dict[str, str]
    file: str
    runs: int
    policy: RunPolicy
    stoppedBy: NotRequired[str]


class Difference(TypedDict):
    """One thing that differs between the base run and the head run."""

    kind: Literal["dataset", "policy", "scorer", "judge", "config", "label"]
    name: str
    base: str
    head: str


class RateChange(TypedDict):
    base: RateEstimate | None
    head: RateEstimate | None
    change: None


class PairedRateChange(TypedDict):
    base: float | None
    head: float | None
    cases: int
    baseTrials: int
    headTrials: int
    change: dict[str, float] | None
    reason: NotRequired[str]


class PassRateChanges(TypedDict):
    cases: RateChange
    trials: RateChange
    paired: PairedRateChange


class CaseFlip(TypedDict):
    caseId: str
    kind: str
    base: CaseRecord
    head: CaseRecord
    pValue: NotRequired[float]


class CheckFlip(TypedDict):
    name: str
    kind: str
    base: CheckRecord
    head: CheckRecord


class GateReasons(TypedDict):
    cases: list[str]
    errored: list[str]
    checks: list[str]
    trialPassRate: bool
    stoppedEarly: bool
    baseStoppedBy: NotRequired[str]
    basePartial: NotRequired[dict[str, int]]
    partialTrials: NotRequired[str]
    removed: NotRequired[list[str]]
    coverage: NotRequired[dict[str, float]]
    partial: NotRequired[dict[str, int]]
    cost: NotRequired[dict[str, Any]]
    missingChecks: NotRequired[list[str]]


FailureCategory = Literal[
    "quality-regression",
    "errors-infrastructure",
    "errors-misuse",
    "errors-unclassified",
    "coverage",
    "cost",
]


class ErrorEvidence(TypedDict):
    kind: Literal["case", "check"]
    name: str
    errorClass: Literal["infrastructure", "misuse", "unclassified"]
    message: str


class Coverage(TypedDict):
    baseline: int
    compared: int
    inputChanged: int
    removed: int
    added: int
    uncounted: int
    ratio: float | None
    accepted: bool


class NotCompared(TypedDict):
    coverage: Coverage
    sample: NotRequired[SampleRecord]
    failureCategories: list[FailureCategory]
    errors: list[ErrorEvidence]
    name: str
    key: list[str]
    base: str
    head: str
    cases: NotRequired[dict[str, list[str]]]
    noComparableCases: NotRequired[Literal[True]]
    baseNoVerdicts: NotRequired[Literal[True]]
    allowedRemoval: NotRequired[Literal[True]]
    headNewestIncomplete: NotRequired[Literal[True]]
    comparison: NotRequired[EvalComparison]
    passK: NotRequired[list[dict[str, Any]]]
    pairwise: NotRequired[list[dict[str, Any]]]
    checksOnlyBase: NotRequired[list[str]]
    checksOnlyHead: NotRequired[list[str]]
    headStoppedBy: NotRequired[str]
    baseStoppedBy: NotRequired[str]
    headPartial: NotRequired[dict[str, int]]
    cost: NotRequired[dict[str, Any]]


class EvalComparison(TypedDict):
    coverage: Coverage
    sample: NotRequired[SampleRecord]
    failureCategories: list[FailureCategory]
    errors: list[ErrorEvidence]
    name: str
    key: list[str]
    base: RunRef
    head: RunRef
    differences: list[Difference]
    cases: dict[str, Any]
    rates: PassRateChanges
    rateGateDiagnostic: NotRequired[str]
    passK: NotRequired[list[dict[str, Any]]]
    pairwise: NotRequired[list[dict[str, Any]]]
    usage: NotRequired[dict[str, dict[str, float | None]]]
    metrics: NotRequired[dict[str, dict[str, float | None]]]
    # Metrics that the compared cases cannot scope, by side: their values have no case ids.
    unattributedMetrics: NotRequired[dict[str, list[str]]]
    tags: list[dict[str, Any]]
    flips: list[CaseFlip]
    checkFlips: list[CheckFlip]
    checksOnlyBase: NotRequired[list[str]]
    checksOnlyHead: NotRequired[list[str]]
    failure: GateReasons | None


class Comparison(TypedDict):
    coverage: Coverage
    failureCategories: list[FailureCategory]
    by: list[str]
    gate: GateRule
    evals: list[EvalComparison]
    notCompared: list[NotCompared]
    failed: bool
