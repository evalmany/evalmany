"""The table cells of the pairwise verdicts of one scorer, as `report` and `compare` show them."""

from __future__ import annotations

from trialkit.cli._format import percent
from trialkit.cli._history.types import IntervalRange, PairwiseSummary

PAIRWISE_NOTE = (
    "The win rate (candidate share) counts a tie as half a win. The not-worse rate includes only "
    "verdicts with recorded agreement between orders. Nominal 95% score intervals use at most one "
    "effective observation per case; coverage is approximate and not guaranteed."
)

PAIRWISE_HEADERS = [
    "Candidate",
    "Baseline",
    "Tie",
    "Trials",
    "Win rate (95% CI)",
    "Not worse, orders agreed (95% CI)",
    "Order flips / reported (95% CI)",
]


def pairwise_cells(result: PairwiseSummary) -> list[str]:
    """The cells that `PAIRWISE_HEADERS` names, for one scorer."""
    flip_rate = result["orderFlipRate"]
    flip_cases = sum(record["orderReported"] > 0 for record in result["cases"])
    agreed_cases = sum(record["orderReported"] > record["orderFlips"] for record in result["cases"])
    flips = (
        ""
        if flip_rate is None
        else ": "
        + _rate(flip_rate, result["orderFlipInterval"], flip_cases, result["orderReported"])
    )
    not_worse = result["notWorseRate"]
    return [
        str(result["candidate"]),
        str(result["baseline"]),
        str(result["tie"]),
        str(result["n"]),
        _rate(
            result["candidateShare"],
            result["candidateShareInterval"],
            len(result["cases"]),
            result["n"],
        ),
        "\u2013"
        if not_worse is None
        else _rate(
            not_worse,
            result["notWorseInterval"],
            agreed_cases,
            result["orderReported"] - result["orderFlips"],
        ),
        f"{result['orderFlips']} / {result['orderReported']}{flips}",
    ]


def _rate(rate: float, interval: IntervalRange, cases: int, trials: int) -> str:
    """A rate and its 95% interval, with an en dash between the endpoints of the interval."""
    return (
        f"{percent(rate)} ({percent(interval['low'])}\u2013{percent(interval['high'])}; "
        f"{cases} cases, {trials} trials)"
    )
