"""The cases of the latest completed run of each series, by tag (`spec/cli.md#tag-report`)."""

from __future__ import annotations

from typing import NotRequired, TypedDict, cast

from evalmany.cli._format import eval_text
from evalmany.cli._history.types import CaseRecord, FailEstimate, RateEstimate
from evalmany.cli._model._counts import in_context
from evalmany.cli._model.sampling import CaseCoverage, case_coverage
from evalmany.cli._model.types import HistorySummary, SeriesRun
from evalmany.cli._rates import estimate, estimates, stops_early
from evalmany.cli._util import names_order
from evalmany.core.stats import Rate


class TagRow(TypedDict):
    tag: str
    cases: int  # the cases with the tag, whatever their outcome
    decided: int  # the cases that passed or failed
    errors: int  # the cases that ended in `error`
    passRate: RateEstimate | None
    failRate: FailEstimate | None  # for `rt:` tags, the attack success rate
    # The trial rates are `None` unless the run has `trials > 1` and no early stop.
    trialPassRate: RateEstimate | None
    trialFailRate: FailEstimate | None


class TagSeries(TypedDict):
    eval: str
    key: list[str]
    runId: str
    time: str
    # Present when the run holds fewer case results than its dataset has cases.
    coverage: NotRequired[CaseCoverage]
    tags: list[TagRow]


class TagReport(TypedDict):
    prefix: str
    by: list[str]
    series: list[TagSeries]


def summarize_tags(summary: HistorySummary, prefix: str) -> TagReport:
    """The tag rows of the latest completed run of each series of the summary."""
    series: list[TagSeries] = []
    for item in summary["evals"]:
        for entry in item["series"]:
            latest = next((run for run in reversed(entry["runs"]) if run["completed"]), None)
            if latest is None:
                continue
            with in_context(eval_text(item["name"], entry["key"])):
                tags = _tag_rows(latest, prefix)
            if not tags:
                continue
            coverage = case_coverage(latest)
            series.append(
                {
                    "eval": item["name"],
                    "key": entry["key"],
                    "runId": latest["runId"],
                    "time": latest["time"],
                    **({"coverage": coverage} if coverage else {}),
                    "tags": tags,
                }
            )
    return {"prefix": prefix, "by": summary["by"], "series": series}


def _tag_rows(run: SeriesRun, prefix: str) -> list[TagRow]:
    groups: dict[str, list[CaseRecord]] = {}
    for record in run["cases"]:
        for tag in dict.fromkeys(record["tags"]):
            if tag.startswith(prefix):
                groups.setdefault(tag, []).append(record)
    fixed_trials = run["policy"]["trials"] > 1 and not stops_early(run["policy"])
    rows: list[TagRow] = []
    for tag in sorted(groups, key=names_order):
        group = groups[tag]
        pass_rate, trials = estimates(group, trial_interval=True)
        rows.append(
            {
                "tag": tag,
                "cases": len(group),
                "decided": 0 if pass_rate is None else pass_rate["n"],
                "errors": sum(record["outcome"] == "error" for record in group),
                "passRate": pass_rate,
                "failRate": _failing(pass_rate),
                "trialPassRate": trials if fixed_trials else None,
                "trialFailRate": _failing(trials) if fixed_trials else None,
            }
        )
    return rows


def _failing(rate: RateEstimate | None) -> FailEstimate | None:
    """The failing share of the counted cases or trials that a pass rate counts."""
    failed = None if rate is None else estimate(Rate(rate["n"] - rate["passes"], rate["n"]))
    if failed is None:
        return None
    counted = {key: value for key, value in failed.items() if key != "passes"}
    return cast("FailEstimate", {"fails": failed["passes"], **counted})
