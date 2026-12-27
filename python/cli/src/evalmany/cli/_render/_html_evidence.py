"""Bounded HTML fragments for run config, cases and trial evidence."""

from __future__ import annotations

from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from evalmany.cli._format import case_text, percent, short_hashes
from evalmany.cli._history.decode import TrialScore
from evalmany.cli._history.types import CaseRecord, HistoryRun, LogEntry, TrialRecord
from evalmany.cli._json import to_json
from evalmany.cli._render._html_fragments import HTML_BYTES, HtmlLimitError, escaped, joined
from evalmany.cli._render.limits import bounded, short_text, utf8_length
from evalmany.cli._render.trace import _kind, _rows, _selected, _times, _value_text
from evalmany.cli._util import js_items, names_order, utf16_length
from evalmany.core.internal import js_number
from evalmany.core.util import to_fixed

_TRIAL_BYTES = 256 * 1024
_VALUE_BYTES = 4096
_CASE_MIN = len('<article class="case" id="">\n<h4><code></code></h4></article>')
_OMIT_VALUE = "<span>Value omitted; see source JSONL.</span>"


@dataclass(slots=True)
class HtmlEvidence:
    remaining: int = HTML_BYTES - 256
    ordinal: int = 0
    omitted_spans: int = 0
    omitted_logs: int = 0

    @property
    def omissions(self) -> str:
        if not (self.omitted_spans or self.omitted_logs):
            return ""
        return (
            f"<p>{self.omitted_spans} span(s) and {self.omitted_logs} log(s) omitted; "
            "see source JSONL.</p>"
        )


def _clip(text: str) -> tuple[str, str | None, bool]:
    limited = bounded(text, _VALUE_BYTES)
    omitted = len(text) - len(limited)
    whole = limited + (f" ({omitted} characters omitted; see source JSONL)" if omitted else "")
    return (
        escaped(whole),
        escaped(limited[:300]) + "…" if len(limited) > 300 else None,
        bool(omitted),
    )


def _clipped(text: str, evidence: HtmlEvidence) -> str:
    if evidence.remaining < 128:
        return _OMIT_VALUE
    if not text:
        return '<span class="muted">(empty)</span>'
    whole, preview, omitted = _clip(text)
    if preview is None:
        result = f'<div class="text">{whole}</div>'
    else:
        shown = "preview of" if omitted else "all"
        count = utf16_length(text)
        characters = "character" if count == 1 else "characters"
        result = (
            '<details class="clip">\n'
            f'<summary><span class="preview text">{preview}</span>'
            f'<span class="more">Show {shown} {count} {characters}</span>'
            '<span class="less">Show less</span></summary>\n'
            f'<div class="text">{whole}</div>\n</details>'
        )
    size = utf8_length(result)
    if size > evidence.remaining:
        return _OMIT_VALUE
    evidence.remaining -= size
    return result


def _pretty(value: object) -> str:
    return value if isinstance(value, str) else to_json(value).removesuffix("\n")


def config_details(run: HistoryRun, evidence: HtmlEvidence) -> str:
    hash_value = run.get("configHash")
    hash_code = (
        f'<code title="{escaped(hash_value)}">{escaped(short_hashes(hash_value))}</code>'
        if hash_value is not None
        else ""
    )
    config = run.get("config")
    if config is None:
        return f'<p class="muted">Config not recorded. Hash: {hash_code}</p>' if hash_code else ""
    fields = joined(
        f"<dt><code>{escaped(name)}</code></dt>"
        f'<dd class="io">{_clipped(_pretty(value), evidence)}</dd>'
        for name, value in js_items(config)
    )
    body = (
        f'<dl class="fields">{fields}</dl>'
        if fields
        else '<p class="muted">The config has no field.</p>'
    )
    return f'<details class="config">\n<summary>Config {hash_code}</summary>\n{body}\n</details>'


def case_anchor(run_anchor: str, index: int) -> str:
    return f"{run_anchor}-case-{index}"


def unfinished_anchor(run_anchor: str, index: int) -> str:
    return f"{run_anchor}-unfinished-{index}"


def unfinished_cases(
    cases: Sequence[CaseRecord], trials: Mapping[str, Sequence[TrialRecord]]
) -> Iterator[tuple[str, Sequence[TrialRecord]]]:
    if trials:
        completed = {case["caseId"] for case in cases}
        for name, records in trials.items():
            if name not in completed:
                yield name, records


def case_list(
    run_cases: tuple[str, Sequence[CaseRecord]],
    trials: Mapping[str, list[TrialRecord]],
    evidence: HtmlEvidence,
    pass_k: Sequence[dict[str, Any]],
    limit: int,
) -> str:
    run_anchor, cases = run_cases
    if len(cases) * _CASE_MIN > limit:
        raise HtmlLimitError
    if not cases and not trials:
        return '<p class="muted">No case completed.</p>'
    estimates: dict[str, list[tuple[int, dict[str, Any]]]] = {}
    for estimate in pass_k:
        for value in estimate["cases"]:
            estimates.setdefault(value["caseId"], []).append((estimate["k"], value))
    ordered = sorted(enumerate(cases), key=lambda item: names_order(item[1]["caseId"]))
    done = joined(
        (
            _case_section(
                case_anchor(run_anchor, index),
                case,
                trials.get(case["caseId"], []),
                evidence,
                estimates.get(case["caseId"], []),
            )
            for index, case in ordered
        ),
        limit,
    )
    remaining = limit - utf8_length(done)
    rest = joined(
        (
            f'<article class="case" id="{unfinished_anchor(run_anchor, index)}">\n'
            f"<h4><code>{escaped(name)}</code></h4>"
            f"{_trial_panels(records, evidence, remaining)}</article>"
            for index, (name, records) in enumerate(unfinished_cases(cases, trials))
        ),
        remaining,
    )
    return done + rest


def _case_section(
    anchor: str,
    case: CaseRecord,
    trials: Sequence[TrialRecord],
    evidence: HtmlEvidence,
    estimates: Sequence[tuple[int, dict[str, Any]]],
) -> str:
    rates = joined(
        f'<p class="muted">pass@{js_number(k)}: {_estimate(value, "passAtK")} · '
        f"pass^{js_number(k)}: {_estimate(value, 'passHatK')}</p>"
        for k, value in estimates
    )
    tags = joined(f"<code>{escaped(tag)}</code> " for tag in case["tags"])
    tag_line = f'<p class="muted">Tags: {tags}</p>' if tags else ""
    reason = (
        f'<div class="muted">{_clipped(case["reason"], evidence)}</div>' if "reason" in case else ""
    )
    panels = _trial_panels(trials, evidence) if trials else '<p class="muted">No trial ran.</p>'
    return (
        f'<article class="case" id="{escaped(anchor)}">\n'
        f"<h4><code>{escaped(case['caseId'])}</code> "
        f'<span class="o-{case["outcome"]}">{case_text(case)}</span></h4>{rates}\n'
        f"{tag_line}\n{reason}\n{panels}\n</article>"
    )


def _estimate(value: dict[str, Any], field: str) -> str:
    rate = value[field]
    if rate is not None:
        return f"{percent(rate)} (1 case, {js_number(value['trials'])} trials)"
    return f"not computed: {escaped(value['reason'])}"


def _trial_panels(
    trials: Sequence[TrialRecord], evidence: HtmlEvidence, limit: int = HTML_BYTES
) -> str:
    panels = joined((_trial_panel(trial, evidence) for trial in trials), limit)
    return f'<div class="panels">{panels}</div>'


def _trial_panel(trial: TrialRecord, evidence: HtmlEvidence) -> str:
    outcome = trial.get("outcome")
    badge = (
        f'<span class="o-{outcome}">{outcome}</span>' if outcome else "No trial completion recorded"
    )
    fields = _call_fields(trial.get("run"), evidence)
    scores = joined(_score_item(score, evidence) for score in trial.get("scores", []))
    score_list = f'<dt>Scores</dt><dd><ul class="scores">{scores}</ul></dd>' if scores else ""
    error = (
        f'<dt>Error</dt><dd class="o-error">{_clipped(trial["error"], evidence)}</dd>'
        if "error" in trial
        else ""
    )
    return (
        f'<div class="panel">\n'
        f'<div class="panel-title">Trial {js_number(trial["trial"])} {badge}</div>\n'
        f'<dl class="fields">\n{fields}\n{score_list}\n{error}\n</dl>\n'
        f"{_trace(trial, evidence)}\n</div>"
    )


def _call_fields(call: dict[str, Any] | None, evidence: HtmlEvidence) -> str:
    if call is None:
        return '<dt>Input and output</dt><dd class="muted">Not recorded.</dd>'
    output = (
        f'<dd class="io">{_clipped(_pretty(call["output"]), evidence)}</dd>'
        if "output" in call
        else '<dd class="muted">None: the task threw.</dd>'
    )
    given = _clipped(_pretty(call["input"]), evidence)
    return f'<dt>Input</dt><dd class="io">{given}</dd>\n<dt>Output</dt>{output}'


def _score_item(score: TrialScore, evidence: HtmlEvidence) -> str:
    verdict = "pass" if score.passed else "fail"
    reason = (
        f'<div class="muted">{_clipped(score.reason, evidence)}</div>'
        if score.reason is not None
        else ""
    )
    judge = score.judge
    template = judge.get("template")
    source = judge.get("promptSource")
    if template is not None and source not in (None, "built-in"):
        template += f" · {source}" + (f" {judge['promptHash']}" if "promptHash" in judge else "")
    fields = [
        f'{label} <code title="{escaped(text)}">{escaped(short_hashes(text))}</code>'
        for label, text in (
            ("template", template),
            ("model", judge.get("model")),
            ("prompt hash", judge.get("promptHash")),
            ("settings hash", judge.get("settingsHash")),
        )
        if text is not None
    ]
    recorded = f'<div class="muted">Judge: {" · ".join(fields)}</div>' if fields else ""
    return (
        f"<li><code>{escaped(score.name)}@{escaped(score.version)}</code> "
        f'<span class="o-{verdict}">{verdict} {to_fixed(score.value, 2)}</span>\n'
        f"{reason}\n{recorded}</li>"
    )


def _trace_value(value: object) -> str:
    whole, preview, _ = _clip(_value_text(value))
    if preview is None:
        return f'<span class="trace-value">{whole}</span>'
    return (
        f'<details class="trace-value"><summary>{preview}</summary><span>{whole}</span></details>'
    )


def _span_fragment(span: Mapping[str, Any], depth: int, ordinal: int) -> str:
    attributes = span["attributes"]
    keys = _selected(span)
    fields = joined(
        f"<div>{key}: "
        f"{_trace_value(attributes[key]) if key in attributes else 'Not recorded'}</div>"
        for key in keys
    )
    other = joined(
        f"<div>{_trace_value(key)}: {_trace_value(value)}</div>"
        for key, value in js_items(attributes)
        if key not in keys
    )
    extra = f"<details><summary>Other attributes</summary>{other}</details>" if other else ""
    parent = _trace_value(span["parentSpanId"]) if "parentSpanId" in span else "none"
    return (
        f'<details class="trace-step" id="trace-{ordinal}" '
        f'style="margin-left:{min(depth, 20) * 12}px">'
        f"<summary>{_kind(span)} {escaped(short_text(span['name']))}"
        f" · {escaped(span['status'])}</summary>\n"
        f"<div>Name: {_trace_value(span['name'])}</div>"
        f"<div>Span id: {_trace_value(span['spanId'])} "
        f"· Parent: {parent}</div><div>{_times(span)}</div>\n{fields}\n{extra}</details>"
    )


def _log_fragment(log: LogEntry) -> str:
    data = f" · data: {_trace_value(log['data'])}" if "data" in log else ""
    return (
        f"<li>#{js_number(log['sequence'])} +{js_number(log['offsetMs'])} ms "
        f"{_trace_value(log['message'])}{data}</li>"
    )


def _trace(trial: TrialRecord, evidence: HtmlEvidence) -> str:
    spans = trial.get("spans", ())
    logs = trial.get("logs", [])
    if evidence.remaining < 512:
        evidence.omitted_spans += len(spans)
        evidence.omitted_logs += len(logs)
        return ""
    remaining = min(_TRIAL_BYTES, evidence.remaining) - 512

    def take(fragments: Iterable[str]) -> tuple[str, int]:
        nonlocal remaining
        kept: list[str] = []
        for fragment in fragments:
            size = utf8_length(fragment)
            if size > remaining:
                break
            kept.append(fragment)
            remaining -= size
        return "".join(kept), len(kept)

    def span_fragments() -> Iterable[str]:
        for span, depth in rows:
            ordinal = evidence.ordinal
            evidence.ordinal += 1
            yield _span_fragment(span, depth, ordinal)

    rows = _rows(spans)
    span_body, span_count = take(span_fragments())
    log_body, log_count = take(_log_fragment(log) for log in logs)
    content = (
        _disclosure(
            "Trace", span_body if rows else "<p>Not recorded</p>", len(rows) - span_count, "span"
        )
        + "\n"
        + _disclosure(
            "Logs",
            f"<ol>{log_body}</ol>" if logs else "<p>Not recorded</p>",
            len(logs) - log_count,
            "log",
        )
    )
    evidence.remaining = max(0, evidence.remaining - utf8_length(content))
    return content


def _disclosure(title: str, body: str, omitted: int, unit: str) -> str:
    notice = f"<p>{omitted} {unit}(s) omitted; see source JSONL.</p>" if omitted else ""
    return f'<details class="trace"><summary>{title}</summary>{body}{notice}</details>'
