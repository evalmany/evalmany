"""Usage and metrics of runs: totals, shares and the change between two runs. A value that is
unknown stays unknown: it is not shown as zero."""

from __future__ import annotations

import math
from collections.abc import Collection, Mapping, Sequence
from typing import Any

from trialkit.cli._format import eval_text, number_text
from trialkit.cli._history.types import HistoryRun
from trialkit.cli._model._counts import add_counts, in_context, sum_counts
from trialkit.cli._model.types import SeriesSummary
from trialkit.cli._util import names_order, total


def judge_share_text(run: Mapping[str, Any], context: str) -> str | None:
    """The portions of usage attributed to scorers, or `None` when neither portion is known."""
    tokens, cost = run["tokens"], run["cost"]
    scorer_tokens, scorer_cost = run["scorerTokens"], run["scorerCost"]
    with in_context(context):
        total_tokens = (
            add_counts("total tokens", tokens["input"], tokens["output"]) if tokens else 0
        )
    token_share = (
        f"{number_text((100 * scorer_tokens) / total_tokens)}%"
        if scorer_tokens is not None and total_tokens > 0
        else None
    )
    cost_share = (
        f"{number_text((100 * scorer_cost) / cost)}%"
        if scorer_cost is not None and cost is not None and cost > 0
        else None
    )
    if token_share is None and cost_share is None:
        return None
    return f"{token_share or 'unknown'} tokens, {cost_share or 'unknown'} cost"


def series_usage(series: SeriesSummary) -> dict[str, Any]:
    """Totals of the completed runs in a series. A missing value makes that total unknown. A total
    of counts that exceeds `2^53 - 1` raises an `UnsafeCountError` that names the series."""
    runs = series["runs"]
    completed = [run for run in runs if run["completed"]]
    with in_context(eval_text(runs[0]["evalName"] if runs else "", series["key"])):
        input_tokens = _count_total(
            "input tokens", [run["tokens"]["input"] if run["tokens"] else None for run in completed]
        )
        output_tokens = _count_total(
            "output tokens",
            [run["tokens"]["output"] if run["tokens"] else None for run in completed],
        )
        cached = _count_total(
            "cached tokens",
            [run["tokens"].get("cached") if run["tokens"] else None for run in completed],
        )
        reasoning = _count_total(
            "reasoning tokens",
            [run["tokens"].get("reasoning") if run["tokens"] else None for run in completed],
        )
        tokens: dict[str, int] | None = None
        if input_tokens is not None and output_tokens is not None:
            tokens = {"input": input_tokens, "output": output_tokens}
            if cached is not None:
                tokens["cached"] = cached
            if reasoning is not None:
                tokens["reasoning"] = reasoning
        return {
            "tokens": tokens,
            "cost": _cost_total([run["cost"] for run in completed]),
            "scorerTokens": _count_total(
                "scorer tokens", [run["scorerTokens"] for run in completed]
            ),
            "scorerCost": _cost_total([run["scorerCost"] for run in completed]),
        }


def _known(values: list[Any]) -> list[Any] | None:
    """What each run has, or `None` when no run is given or a run lacks it."""
    return None if not values or any(value is None for value in values) else values


def _count_total(what: str, values: list[Any]) -> int | None:
    """The exact total of a count that every run has, or `None` when a run lacks it."""
    known = _known(values)
    return None if known is None else sum_counts(what, known)


def _cost_total(values: list[Any]) -> float | None:
    known = _known(values)
    return None if known is None else total(known)


def _mean(samples: list[float]) -> float:
    summed = total(samples)
    if math.isfinite(summed):
        return summed / len(samples)
    scale = max(abs(value) for value in samples)
    scaled = 0.0
    for value in samples:
        scaled += value / scale / len(samples)
    return max(-1.0, min(1.0, scaled)) * scale


def _finite_change(name: str, base: float | None, head: float | None) -> float | None:
    if base is None or head is None:
        return None
    change = head - base
    if not math.isfinite(change):
        raise OverflowError(
            f"change for {name!r} is outside finite binary64 range "
            f"(base {base}, head {head}); rescale metric values"
        )
    return change


def metric_means(runs: Sequence[HistoryRun]) -> dict[str, float]:
    """The mean of each named metric across all trials that recorded that metric."""
    values: dict[str, list[float]] = {}
    for run in runs:
        for name, samples in run["metrics"].items():
            values.setdefault(name, []).extend(samples)
    return {
        name: _mean(samples)
        for name, samples in sorted(values.items(), key=lambda item: names_order(item[0]))
        if samples
    }


def scoped_metrics(run: HistoryRun, cohort: Collection[str]) -> tuple[dict[str, float], list[str]]:
    """The mean of each metric over the cases of `cohort`, and the sorted names of the metrics
    that cannot be scoped because their values lack case ids."""
    means: dict[str, float] = {}
    unattributed: list[str] = []
    case_ids = run.get("metricCaseIds", {})
    for name, values in run["metrics"].items():
        if not values:
            continue
        scoped = _metric_values(values, case_ids.get(name), cohort)
        if scoped is None:
            unattributed.append(name)
        elif scoped:
            means[name] = _mean(scoped)
    return means, sorted(unattributed, key=names_order)


def _metric_values(
    values: Sequence[float], ids: Sequence[str] | None, cohort: Collection[str]
) -> list[float] | None:
    if ids is None or len(ids) != len(values):
        return None
    scoped: list[float] = []
    for value, case_id in zip(values, ids, strict=True):
        if not isinstance(case_id, str) or case_id == "":
            return None
        if case_id in cohort:
            scoped.append(value)
    return scoped


def changes(
    base: Mapping[str, float | None], head: Mapping[str, float | None]
) -> dict[str, dict[str, float | None]]:
    """Head minus base, keeping unknown values rather than substituting zero."""
    names = sorted(dict.fromkeys([*base, *head]), key=names_order)
    result: dict[str, dict[str, float | None]] = {}
    for name in names:
        before = base.get(name)
        after = head.get(name)
        result[name] = {
            "base": before,
            "head": after,
            "change": _finite_change(name, before, after),
        }
    return result


def usage_values(run: HistoryRun) -> dict[str, float | None]:
    tokens = run["tokens"]
    return {
        "tokens input": tokens["input"] if tokens else None,
        "tokens output": tokens["output"] if tokens else None,
        "tokens cached": tokens.get("cached") if tokens else None,
        "tokens reasoning": tokens.get("reasoning") if tokens else None,
        "cost USD": run["cost"],
    }
