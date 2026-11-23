"""The summary of a history and the comparison of two histories: dicts with the keys that
`--format json` writes, in the key order of the TypeScript command line. The classes are for type
checkers only.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal, NotRequired, TypedDict

from trialkit.cli._history.types import (
    CaseRecord,
    CheckRecord,
    HistoryRun,
    PairwiseSummary,
    RateEstimate,
    RunPolicy,
)


@dataclass(frozen=True, slots=True)
class SummaryOptions:
    """The options of a report. `None` is the default of each."""

    # The names whose values split the runs of an eval into series: labels, `config` and
    # `config.<path>`. Default: `model` and `prompt`.
    by: list[str] | None = None
    # The labels whose changes inside a series are marked. Default: `prompt` when `by` has not.
    mark: list[str] | None = None
    eval_name: str | None = None
    # Keep only the runs that started at or after this time, in milliseconds since the epoch.
    since: int | None = None
    last: int | None = None
    k: list[int] | None = None


@dataclass(frozen=True, slots=True)
class CompareOptions:
    """The options of a comparison. `None` is the default of each."""

    # The names whose values pair the runs. Default: `model`.
    by: list[str] | None = None
    # The cases that fail the gate when they get worse: tags, `all` or `none`. Default:
    # `regression`.
    gate_flips: list[str] | Literal["all", "none"] | None = None
    # False: a fall of the trial pass rate does not make an eval regress.
    gate_rate: bool = True
    max_cost: float | None = None
    k: list[int] | None = None
    allow_removed: list[str] | None = None
    # Select configs from complete histories. Default: all.
    base_config: list[str] | None = None
    head_config: list[str] | None = None


class GateRule(TypedDict):
    """The rule that decided which evals regressed."""

    flips: str | list[str]
    rate: bool
    maxCost: NotRequired[float]


class SeriesRun(HistoryRun):
    """A run in a series, with its changes since the previous completed run of the series."""

    datasetChanged: bool
    policyChanges: list[dict[str, Any]]
    labelChanges: list[dict[str, str]]


class Flips(TypedDict):
    previousRunId: str
    latestRunId: str
    cases: list[dict[str, Any]]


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
    change: dict[str, float] | None
    reason: NotRequired[str]
    detectableFall: NotRequired[float | None]
    detectableFallReason: NotRequired[Literal["too many trials to compute"]]


class PassRateChanges(TypedDict):
    cases: RateChange
    trials: RateChange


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


class Regression(TypedDict):
    cases: list[str]
    errored: list[str]
    checks: list[str]
    trialPassRate: bool
    stoppedEarly: bool
    removed: NotRequired[list[str]]
    partial: NotRequired[dict[str, int]]
    cost: NotRequired[dict[str, Any]]


class NotCompared(TypedDict):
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
    headPartial: NotRequired[dict[str, int]]
    cost: NotRequired[dict[str, Any]]


class EvalComparison(TypedDict):
    name: str
    key: list[str]
    base: RunRef
    head: RunRef
    differences: list[Difference]
    cases: dict[str, Any]
    rates: PassRateChanges
    passK: NotRequired[list[dict[str, Any]]]
    pairwise: NotRequired[list[dict[str, Any]]]
    usage: NotRequired[dict[str, dict[str, float | None]]]
    metrics: NotRequired[dict[str, dict[str, float | None]]]
    tags: list[dict[str, Any]]
    flips: list[CaseFlip]
    checkFlips: list[CheckFlip]
    checksOnlyBase: NotRequired[list[str]]
    checksOnlyHead: NotRequired[list[str]]
    regression: Regression | None


class Comparison(TypedDict):
    by: list[str]
    gate: GateRule
    evals: list[EvalComparison]
    notCompared: list[NotCompared]
    regressed: bool
