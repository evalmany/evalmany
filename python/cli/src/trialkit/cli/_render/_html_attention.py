"""Quick jumps to evals, interrupted runs, set checks and cases in HTML."""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field

from trialkit.cli._history.types import TrialRecord, TrialRecordsByRun
from trialkit.cli._model.types import Flips, HistorySummary, SeriesRun, SeriesSummary
from trialkit.cli._render._html_evidence import (
    HtmlEvidence,
    _clipped,
    case_anchor,
    unfinished_anchor,
    unfinished_cases,
)
from trialkit.cli._render._html_fragments import escaped, joined
from trialkit.cli._render.limits import short_text

_OVERVIEW_LIMIT = 5
_LINK_LIMIT = 10
_CASE_PRIORITY = {"error": 0, "interrupted": 1, "fail": 2, "regression": 3}
_TRIAL_STATUS = {"fail": "trial fail", "error": "trial error", "both": "trial fail, trial error"}
_RunTrials = Mapping[str, Sequence[TrialRecord]]


@dataclass(slots=True)
class _Links:
    items: list[str] = field(default_factory=list)
    count: int = 0

    def reserve(self) -> bool:
        self.count += 1
        return self.count <= _OVERVIEW_LIMIT


@dataclass(slots=True)
class _CaseLinks:
    items: list[tuple[int, str, str]] = field(default_factory=list)
    count: int = 0

    def add(self, kind: str, anchor: str, case_id: str, status: str, label: str) -> None:
        self.count += 1
        rank = _CASE_PRIORITY[kind]
        index = 0
        for entry_rank, _, _ in self.items:
            if entry_rank > rank:
                break
            index += 1
        if index == _LINK_LIMIT:
            return
        if len(self.items) == _LINK_LIMIT:
            self.items.pop()
        self.items.insert(index, (rank, anchor, f"{case_id} ({status}) · {label}"))


def attention(summary: HistorySummary, anchors: dict[str, str], trials: TrialRecordsByRun) -> str:
    overview, cases = _Links(), _CaseLinks()
    for index, item in enumerate(summary["evals"]):
        if not any(_needs_attention(run) for series in item["series"] for run in series["runs"]):
            continue
        if overview.reserve():
            overview.items.append(_link(f"eval-{index}", item["name"]))
        for series in item["series"]:
            _series_links(item["name"], series, anchors, trials, (overview, cases))
    if not overview.count:
        return ""
    picks = cases.items[: _LINK_LIMIT - len(overview.items)]
    more = overview.count + cases.count - len(overview.items) - len(picks)
    case_items = joined(_link(anchor, text) for _, anchor, text in picks)
    notice = f'<p class="muted">and {more} more</p>' if more else ""
    return (
        '<nav class="attention" aria-labelledby="needs-attention">\n'
        '<h2 id="needs-attention">Needs attention</h2>\n'
        f"<ul>{joined(overview.items)}{case_items}</ul>{notice}\n</nav>\n"
    )


def _problem(outcome: str | None) -> bool:
    return outcome in ("fail", "error")


def _needs_attention(run: SeriesRun) -> bool:
    return (
        not run["completed"]
        or run["ok"] is False
        or "errorClass" in run
        or run["outcomes"]["fail"] > 0
        or run["outcomes"]["error"] > 0
        or any(_problem(check["outcome"]) for check in run["checks"])
    )


def _series_links(
    name: str,
    series: SeriesSummary,
    anchors: dict[str, str],
    trials: TrialRecordsByRun,
    groups: tuple[_Links, _CaseLinks],
) -> None:
    overview, cases = groups
    for run in reversed(series["runs"]):
        anchor = anchors.get(run["runId"])
        if anchor is None:
            continue
        label = f"{name} · run {run['runId']}"
        _run_links(overview, label, run, anchor)
        flips = series["flips"]
        evidence = None if run["completed"] else trials[run["runId"]]
        _recorded_case_links(
            cases,
            label,
            (anchor, run),
            flips if flips and flips["latestRunId"] == run["runId"] else None,
            evidence,
        )
        if evidence:
            _unfinished_case_links(cases, label, anchor, unfinished_cases(run["cases"], evidence))


def _link(anchor: str, text: str) -> str:
    return f'<li><a href="#{anchor}">{escaped(text)}</a></li>'


def _run_links(links: _Links, label: str, run: SeriesRun, anchor: str) -> None:
    if not run["completed"] and links.reserve():
        links.items.append(_link(anchor, f"{label} (interrupted)"))
    for index, check in enumerate(run["checks"]):
        if not _problem(check["outcome"]) or not links.reserve():
            continue
        reason = f": {short_text(check['reason'])}" if check.get("reason") else ""
        links.items.append(
            _link(
                _check_anchor(anchor, index),
                f"{check['name']} ({check['outcome']}){reason} · {label}",
            )
        )


def _recorded_case_links(
    links: _CaseLinks,
    label: str,
    target: tuple[str, SeriesRun],
    flips: Flips | None,
    trials: _RunTrials | None,
) -> None:
    anchor, run = target
    if run["completed"] and not (run["outcomes"]["fail"] or run["outcomes"]["error"]):
        return
    regressions = _regression_ids(flips)
    for index, case in enumerate(run["cases"]):
        case_id, outcome = case["caseId"], case["outcome"]
        if outcome == "xfail":
            continue
        trial = _trial_issue(trials.get(case_id, ())) if trials else None
        verdict = _case_verdict(outcome, regressed=case_id in regressions)
        status = _case_status(verdict, trial)
        if status:
            links.add(
                _case_priority(verdict, trial), case_anchor(anchor, index), case_id, status, label
            )


def _unfinished_case_links(
    links: _CaseLinks,
    label: str,
    anchor: str,
    entries: Iterable[tuple[str, Sequence[TrialRecord]]],
) -> None:
    for index, (case_id, records) in enumerate(entries):
        trial = _trial_issue(records)
        if trial:
            kind = "interrupted" if trial == "fail" else "error"
            links.add(kind, unfinished_anchor(anchor, index), case_id, _TRIAL_STATUS[trial], label)


def _regression_ids(flips: Flips | None) -> set[str]:
    return {
        flip["caseId"]
        for flip in (flips["cases"] if flips else ())
        if flip["previous"]["outcome"] == "pass" and flip["latest"]["outcome"] == "fail"
    }


def _case_verdict(outcome: str, *, regressed: bool) -> str | None:
    if outcome == "fail" and regressed:
        return "regression"
    return outcome if _problem(outcome) else None


def _case_status(verdict: str | None, trial: str | None) -> str:
    text = _TRIAL_STATUS[trial] if trial else ""
    return f"{verdict}, {text}" if verdict and text else verdict or text


def _case_priority(verdict: str | None, trial: str | None) -> str:
    if verdict == "error" or trial in ("error", "both"):
        return "error"
    return "regression" if verdict == "regression" else "fail"


def _trial_issue(records: Sequence[TrialRecord]) -> str | None:
    fail = error = False
    for record in records:
        fail |= record.get("outcome") == "fail"
        error |= record.get("outcome") == "error"
        if fail and error:
            return "both"
    if fail:
        return "fail"
    return "error" if error else None


def _check_anchor(run_anchor: str, index: int) -> str:
    return f"{run_anchor}-check-{index}"


def check_list(run: SeriesRun, anchor: str, evidence: HtmlEvidence) -> str:
    def row(index: int) -> str:
        check = run["checks"][index]
        outcome = check["outcome"]
        reason = _clipped(check["reason"], evidence) if "reason" in check else ""
        return (
            f'<li class="check" id="{_check_anchor(anchor, index)}">'
            f'<code>{escaped(check["name"])}</code> <span class="o-{outcome}">{outcome}</span>'
            f"{reason}</li>"
        )

    rows = joined(row(i) for i, check in enumerate(run["checks"]) if _problem(check["outcome"]))
    return f"<h3>Failed or errored set checks</h3>\n<ul>{rows}</ul>\n" if rows else ""
