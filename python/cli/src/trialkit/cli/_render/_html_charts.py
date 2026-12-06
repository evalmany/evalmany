"""SVG fragments of the report view, from series and bins in the JSON summary."""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any

from trialkit.cli._format import percent, plural, rate_text
from trialkit.cli._history.types import RateEstimate
from trialkit.cli._model.types import SeriesRun, SeriesSummary
from trialkit.cli._render._html_fragments import escaped, joined
from trialkit.cli._render.rows import change_texts
from trialkit.cli._time import iso_string, parse_time, time_text
from trialkit.cli._util import js_round, names_order
from trialkit.core.internal import js_number

_TREND_TOP = 16
_TREND_BOTTOM = 260
_HOUR = 3_600_000
_CONSISTENCY_TICKS = ("0%", "≤25%", "≤50%", "≤75%", "<100%", "100%")
_SCORE_TICKS = ("0", ".1", ".2", ".3", ".4", ".5", ".6", ".7", ".8", ".9", "1")


@dataclass(frozen=True, slots=True)
class ChartSeries:
    series: SeriesSummary
    color: int


@dataclass(frozen=True, slots=True)
class _Point:
    x: float
    run: SeriesRun
    rate: RateEstimate


def _series_class(color: int) -> str:
    dash = (color // 10) % 3
    return f"c{color % 10}" + (f" d{dash}" if dash else "")


def series_label(name: str, color: int) -> str:
    return (
        f'<span class="series"><svg class="key {_series_class(color)}" viewBox="0 0 24 8" '
        'aria-hidden="true"><line class="line" x1="1" y1="4" x2="23" y2="4"/></svg>'
        f"<span>{escaped(name)}</span></span>"
    )


def _coord(value: float) -> str:
    return js_number(js_round(value * 10) / 10)


def _breaks(run: SeriesRun) -> bool:
    return run["datasetChanged"] or bool(run["policyChanges"])


def trend_chart(items: Sequence[ChartSeries], label: str) -> str:
    plotted = []
    for item in items:
        runs = []
        for run in item.series["runs"]:
            rate = run["trialPassRate"]
            if run["completed"] and rate is not None:
                time = parse_time(run["time"])
                assert time is not None
                runs.append((time, run, rate))
        plotted.append(runs)
    if not any(plotted):
        return '<p class="muted">No completed run has a counted trial.</p>'
    first = min(time for runs in plotted for time, _, _ in runs)
    last = max(time for runs in plotted for time, _, _ in runs)
    lowest = min(rate.get("low", rate["rate"]) for runs in plotted for _, _, rate in runs)
    floor = max(0, math.floor(lowest * 10 + 1e-9) - 1)

    def x(time: float) -> float:
        return 502 if first == last else 80 + ((time - first) / (last - first)) * 844

    def y(rate: float) -> float:
        return _TREND_TOP + ((1 - rate) / (1 - floor / 10)) * (_TREND_BOTTOM - _TREND_TOP)

    step = min(4, 24 / len(plotted))
    lines = [
        [
            _Point(x(time) + (index - (len(plotted) - 1) / 2) * step, run, rate)
            for time, run, rate in runs
        ]
        for index, runs in enumerate(plotted)
    ]
    marks = joined(
        _series_marks(points, item, y) for points, item in zip(lines, items, strict=True)
    )
    return (
        f'<svg class="trend" viewBox="0 0 960 300" role="img" aria-label="{escaped(label)}">\n'
        f"{_y_axis(floor, y)}\n{_x_ticks(first, last, x)}\n{marks}\n{_label_marks(lines)}\n</svg>"
    )


def _y_axis(floor: int, y: Callable[[float], float]) -> str:
    step = 2 if 10 - floor > 5 else 1
    title = "trial pass rate" + (f" (the axis starts at {floor * 10}%)" if floor else "")
    lines = []
    for tenth in (*range(10, floor, -step), floor):
        at = js_round(y(tenth / 10) * 10) / 10
        lines.append(
            f'<line x1="64" x2="940" y1="{_coord(at)}" y2="{_coord(at)}"/>'
            f'<text x="56" y="{js_number(at + 4)}" text-anchor="end">{tenth * 10}%</text>'
        )
    return (
        f'<g class="grid">{"".join(lines)}</g>\n'
        '<text class="axis-title" transform="rotate(-90 14 138)" x="14" y="138" '
        f'text-anchor="middle">{title}</text>'
    )


def _x_ticks(first: int, last: int, x: Callable[[float], float]) -> str:
    span = last - first
    start, end = (0, 10) if span >= 72 * _HOUR else (5, 16) if span >= _HOUR else (11, 19)
    ticks = [first + (span * i) / 4 for i in range(5)] if span else [first]
    labels = "".join(
        f'<text x="{_coord(x(tick))}" y="280" text-anchor="middle">'
        f"{iso_string(int(tick))[start:end].replace('T', ' ')}</text>"
        for tick in ticks
    )
    return f'<g class="ticks">{labels}</g>'


def _series_marks(points: Sequence[_Point], item: ChartSeries, y: Callable[[float], float]) -> str:
    segments: list[list[_Point]] = []
    verticals = []
    for point in points:
        breaks = _breaks(point.run)
        if segments and not breaks:
            segments[-1].append(point)
        else:
            segments.append([point])
        x = _coord(point.x)
        for kind, show in (("change", breaks), ("label-change", point.run["labelChanges"])):
            if show:
                verticals.append(f'<line class="{kind}" x1="{x}" x2="{x}" y1="16" y2="260"/>')
    paths = joined(_polyline(segment, y) for segment in segments if len(segment) > 1)
    marks = joined(_point_mark(point, item.series["name"], y) for point in points)
    return f'<g class="{_series_class(item.color)}">\n{"".join(verticals)}\n{paths}\n{marks}\n</g>'


def _polyline(segment: Sequence[_Point], y: Callable[[float], float]) -> str:
    coordinates = " ".join(f"{_coord(p.x)},{_coord(y(p.rate['rate']))}" for p in segment)
    return f'<polyline class="line" points="{coordinates}"/>'


def _point_mark(point: _Point, name: str, y: Callable[[float], float]) -> str:
    run, rate = point.run, point.rate
    x, at = js_round(point.x * 10) / 10, js_round(y(rate["rate"]) * 10) / 10
    cx, cy = js_number(x), js_number(at)
    case_rate = run["casePassRate"]
    trials = js_number(rate["n"])
    cases = js_number(case_rate["n"] if case_rate else 0)
    tooltip = "\n".join(
        [
            name,
            f"{time_text(run['time'])} UTC, run {run['runId']}",
            f"trial pass rate {rate_text(rate)}, {js_number(rate['passes'])}/{trials} passed; "
            f"{cases} cases, {trials} trials",
            *(f"{change} since the previous run" for change in change_texts(run)),
        ]
    )
    marker = (
        f'<path class="point changed" d="M{cx} {js_number(at - 5)}L{js_number(x + 5)} {cy}'
        f'L{cx} {js_number(at + 5)}L{js_number(x - 5)} {cy}Z"/>'
        if _breaks(run)
        else f'<circle class="point" cx="{cx}" cy="{cy}" r="3.5"/>'
    )
    whisker = ""
    if "low" in rate and "high" in rate:
        low, high = _coord(y(rate["low"])), _coord(y(rate["high"]))
        left, right = js_number(x - 3), js_number(x + 3)
        whisker = (
            f'<path class="whisker" d="M{cx} {low}V{high}'
            f'M{left} {low}H{right}M{left} {high}H{right}"/>'
        )
    return f"<g><title>{escaped(tooltip)}</title>{whisker}{marker}</g>"


def _label_marks(lines: Sequence[Sequence[_Point]]) -> str:
    # A label at the same value and nearly the same x position is shown once.
    latest: dict[str, float] = {}
    marks = []
    for point in sorted(
        (p for line in lines for p in line if p.run["labelChanges"]), key=lambda p: p.x
    ):
        text = ", ".join(change["latest"] for change in point.run["labelChanges"])
        if text in latest and point.x - latest[text] < 24:
            continue
        latest[text] = point.x
        x = _coord(point.x + 12)
        marks.append(
            f'<text transform="rotate(-90 {x} 18)" x="{x}" y="18" text-anchor="end">'
            f"{escaped(text)}</text>"
        )
    return f'<g class="mark-labels">{"".join(marks)}</g>'


def _max_share(bins: Sequence[dict[str, Any]]) -> float:
    total = sum(one["count"] for one in bins)
    return max(one["count"] for one in bins) / total if total else 0


def _histogram(
    item: ChartSeries,
    bins: Sequence[dict[str, Any]],
    scale: float,
    *,
    scorer: str | None = None,
) -> str:
    series = item.series["name"]
    ticks: tuple[str, ...]
    if scorer is None:
        ticks, unit, label = _CONSISTENCY_TICKS, "cases", f"Case consistency, series {series}"
    else:
        ticks, unit, label = _SCORE_TICKS, "scores", f"Scores of {scorer}, series {series}"
    total = sum(one["count"] for one in bins)
    step = 304 / len(bins)
    width = step - 3
    total_text = js_number(total)
    bars = []
    for index, one in enumerate(bins):
        count = one["count"]
        count_text = js_number(count)
        share = count / total if total else 0
        height = (share / scale) * 110 if scale else 0
        x = 8 + index * step + 1.5
        text = (
            f'<text x="{_coord(x + width / 2)}" y="{_coord(128 - height - 4)}" '
            f'text-anchor="middle">{count_text}</text>'
            if count
            else ""
        )
        bars.append(
            f"<g><title>{escaped(one['label'])}: {count_text} of {total_text} {unit} "
            f"({percent(share)})</title>"
            f'<rect class="bar" x="{_coord(x)}" y="{_coord(128 - height)}" width="{_coord(width)}" '
            f'height="{_coord(height)}"/>{text}</g>'
        )
    offset = 0 if len(ticks) == len(bins) + 1 else 0.5
    labels = "".join(
        f'<text x="{_coord(8 + (index + offset) * step)}" y="143" text-anchor="middle">'
        f"{escaped(tick)}</text>"
        for index, tick in enumerate(ticks)
    )
    return (
        f'<svg class="histogram {_series_class(item.color)}" viewBox="0 0 320 150" role="img" '
        f'aria-label="{escaped(label)}">\n{"".join(bars)}\n'
        '<line class="axis" x1="8" x2="312" y1="128" y2="128"/>\n'
        f'<g class="ticks">{labels}</g>\n</svg>'
    )


def _panel(item: ChartSeries, note: str, chart: str) -> str:
    title = series_label(item.series["name"], item.color)
    return (
        f'<div class="panel"><div class="panel-title">{title}</div>'
        f'<div class="muted">{note}</div>{chart}</div>'
    )


def consistency_panels(items: Sequence[ChartSeries]) -> str:
    scale = max((_max_share(item.series["caseConsistency"]) for item in items), default=0)

    def panel(item: ChartSeries) -> str:
        bins = item.series["caseConsistency"]
        runs = sum(run["completed"] for run in item.series["runs"])
        note = f"{plural(sum(one['count'] for one in bins), 'case')}, {plural(runs, 'run')}"
        chart = _histogram(item, bins, scale)
        return _panel(item, note, chart)

    return f'<div class="panels">{joined(panel(item) for item in items)}</div>'


def score_panels(items: Sequence[ChartSeries]) -> str:
    groups: dict[str, list[tuple[ChartSeries, list[dict[str, Any]]]]] = {}
    for item in items:
        for distribution in item.series["scoreDistributions"]:
            groups.setdefault(distribution["scorer"], []).append((item, distribution["bins"]))
    if not groups:
        return '<p class="muted">No scores.</p>'

    def panels(scorer: str) -> str:
        charts = groups[scorer]
        scale = max(_max_share(bins) for _, bins in charts)
        parts = joined(
            _panel(
                item,
                plural(sum(one["count"] for one in bins), "score"),
                _histogram(item, bins, scale, scorer=scorer),
            )
            for item, bins in charts
        )
        return f'<h4><code>{escaped(scorer)}</code></h4>\n<div class="panels">{parts}</div>'

    return joined(panels(scorer) for scorer in sorted(groups, key=names_order))
