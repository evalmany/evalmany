"""The reporter behind `otel_reporter`.

This is the Python twin of `index.ts` in `@trialkit/report-otel`: the files in
`spec/fixtures/otel-export` pin the spans that both export.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

from opentelemetry import context as context_api
from opentelemetry import trace
from opentelemetry.context import Context
from opentelemetry.trace import Status, StatusCode, Tracer
from opentelemetry.util.types import AttributeValue

from trialkit.core import (
    AttachmentAdded,
    CaseCompleted,
    CaseStarted,
    Event,
    Reporter,
    RunCompleted,
    RunStarted,
    TrialCompleted,
    TrialStarted,
)
from trialkit.core import Span as RecordedSpan
from trialkit.core.adapter import LOG_ATTACHMENT, is_log_entry
from trialkit.core.util import describe_value

from ._mapping import (
    OPERATION,
    check_attributes,
    log_attributes,
    metadata,
    recorded_attributes,
    run_attributes,
    trial_attributes,
    trial_gen_ai_attributes,
)
from ._time import epoch_ms, event_ns, offset_ns

# The instrumentation scope of the default tracer: the name of the module, as the name of the npm
# package is the scope in TypeScript.
SCOPE = "trialkit.report_otel"


@dataclass(slots=True)
class _Trial:
    span: trace.Span
    ctx: Context
    # Epoch milliseconds of `TrialStarted`: the origin of the offsets of recorded spans and logs.
    start_ms: int


@dataclass(slots=True)
class _Case:
    span: trace.Span
    # The context of the case span. Trial spans are its children.
    ctx: Context
    # The trial spans that have not ended yet, by trial number.
    trials: dict[int, _Trial] = field(default_factory=dict)
    # The message of the first trial that ended in `error`.
    error: str | None = None


@dataclass(slots=True)
class _Run:
    span: trace.Span
    # The context of the run span. Case spans are its children.
    ctx: Context
    # What the `_dd.ml_obs.metadata` of every span of the run repeats.
    identity: dict[str, Any]
    cases: dict[str, _Case] = field(default_factory=dict)


class _OtelReporter:
    """The reporter. Make one with `otel_reporter`; see there for what it does.

    A plain `on_event` runs in a worker thread of core, so that an exporter that blocks (a span
    processor that sends each span at once) does not stop the event loop of the eval. Core gives a
    reporter one event at a time.
    """

    def __init__(self, tracer: Tracer, *, gen_ai: bool) -> None:
        self._tracer = tracer
        self._gen_ai = gen_ai
        self._runs: dict[str, _Run] = {}

    # There is no `close()`: core emits `RunCompleted` before it closes a reporter, so every run has
    # ended its spans by then, and a reporter that several runs share gets one `close()` per run.
    def on_event(self, event: Event) -> None:
        if event["type"] == "RunStarted":
            self._start_run(event)
            return
        run = self._runs.get(event["runId"])
        if run is None:
            # The events of a run that is unknown or has ended do nothing.
            return
        if event["type"] == "CaseStarted":
            self._start_case(run, event)
        elif event["type"] == "TrialStarted":
            self._start_trial(run, event)
        elif event["type"] == "AttachmentAdded":
            self._add_log(run, event)
        elif event["type"] == "TrialCompleted":
            self._complete_trial(run, event)
        elif event["type"] == "CaseCompleted":
            self._complete_case(run, event)
        elif event["type"] == "CheckCompleted":
            run.span.add_event("trialkit.check", check_attributes(event), event_ns(event["time"]))
        else:
            self._complete_run(run, event)

    def _operation(self, name: str) -> dict[str, AttributeValue]:
        """The `gen_ai.operation.name` attribute, only in `gen_ai` mode."""
        return {OPERATION: name} if self._gen_ai else {}

    def _start_run(self, event: RunStarted) -> None:
        parent = context_api.get_current()
        span = self._tracer.start_span(
            f"trialkit.run {event['evalName']}",
            context=parent,
            start_time=event_ns(event["time"]),
            attributes={**run_attributes(event), **self._operation("unknown")},
        )
        self._runs[event["runId"]] = _Run(
            span=span,
            ctx=trace.set_span_in_context(span, parent),
            identity={
                "eval": event["evalName"],
                "run_id": event["runId"],
                "labels": event["labels"],
            },
        )

    def _start_case(self, run: _Run, event: CaseStarted) -> None:
        span = self._tracer.start_span(
            f"trialkit.case {event['caseId']}",
            context=run.ctx,
            start_time=event_ns(event["time"]),
            attributes={"trialkit.case_id": event["caseId"], **self._operation("unknown")},
        )
        run.cases[event["caseId"]] = _Case(span, trace.set_span_in_context(span, run.ctx))

    def _start_trial(self, run: _Run, event: TrialStarted) -> None:
        case = run.cases.get(event["caseId"])
        if case is None:
            return
        span = self._tracer.start_span(
            f"trialkit.trial {event['caseId']} #{event['trial']}",
            context=case.ctx,
            start_time=event_ns(event["time"]),
            attributes={
                "trialkit.case_id": event["caseId"],
                "trialkit.trial": event["trial"],
                **self._operation("invoke_agent"),
            },
        )
        case.trials[event["trial"]] = _Trial(
            span, trace.set_span_in_context(span, case.ctx), epoch_ms(event["time"])
        )

    def _add_log(self, run: _Run, event: AttachmentAdded) -> None:
        entry = event["value"]
        if event["name"] != LOG_ATTACHMENT or not is_log_entry(entry):
            return
        case = run.cases.get(event["caseId"])
        trial = case.trials.get(event["trial"]) if case is not None else None
        if trial is not None:
            trial.span.add_event(
                "trialkit.log",
                log_attributes(entry),
                offset_ns(trial.start_ms, entry["offsetMs"]),
            )

    def _complete_trial(self, run: _Run, event: TrialCompleted) -> None:
        case = run.cases.get(event["caseId"])
        trial = case.trials.pop(event["trial"], None) if case is not None else None
        if case is None or trial is None:
            return
        trial.span.set_attributes(trial_attributes(event))
        if self._gen_ai:
            trial.span.set_attributes(trial_gen_ai_attributes(event, run.identity))
        message = None
        if event["outcome"] == "error":
            error = event.get("error")
            message = error["message"] if error is not None else "trial ended in error"
            if case.error is None:
                case.error = message
        spans = event.get("spans")
        if spans is not None:
            _record_spans(self._tracer, trial, spans, epoch_ms(event["time"]))
        _end_span(trial.span, event_ns(event["time"]), message)

    def _complete_case(self, run: _Run, event: CaseCompleted) -> None:
        case = run.cases.pop(event["caseId"], None)
        if case is None:
            return
        end = event_ns(event["time"])
        outcome = event["outcome"]
        # A task that calls `ctx.skip` ends its trial without `TrialCompleted`: end that span here.
        for number, trial in case.trials.items():
            trial.span.set_attribute("trialkit.outcome", outcome)
            if self._gen_ai:
                fields = {"case_id": event["caseId"], "trial": number, "outcome": outcome}
                trial.span.set_attributes(metadata(run.identity, fields))
            _end_span(trial.span, end)
        case.span.set_attribute("trialkit.outcome", outcome)
        if self._gen_ai:
            case.span.set_attributes(
                metadata(run.identity, {"case_id": event["caseId"], "outcome": outcome})
            )
        message = None
        if outcome == "error":
            message = case.error if case.error is not None else _error_reason(event)
        _end_span(case.span, end, message)

    def _complete_run(self, run: _Run, event: RunCompleted) -> None:
        del self._runs[event["runId"]]
        summary = event["summary"]
        run.span.set_attribute("trialkit.ok", summary["ok"])
        fields: dict[str, Any] = {"ok": summary["ok"]}
        stopped_by = summary.get("stoppedBy")
        if stopped_by is not None:
            run.span.set_attribute("trialkit.stopped_by", stopped_by)
            fields["stopped_by"] = stopped_by
        if self._gen_ai:
            run.span.set_attributes(metadata(run.identity, fields))
        _end_run(run, event_ns(event["time"]))


def otel_reporter(*, tracer: Tracer | None = None, gen_ai: bool | None = False) -> Reporter:
    """Exports one span for each run, case and trial: a reporter for the `reporters` option of
    `run_eval`.

    Each span has the start and the end of its events, and the spans nest: a trial span is the
    child of its case span, a case span the child of the run span, and the run span the child of
    the span that is active in your app when the run starts. The spans that a task recorded with
    `ctx.span` are children of their trial span, and each `ctx.log` entry is an event of its trial
    span. The reporter keeps its state for each run, so one reporter can serve several runs. It
    never registers a tracer provider: register one in your app, or no span is exported.

    The options are checked when you call the function. `None` for an option counts as not given.
    A wrong option raises a `TypeError`.

    - `tracer`: an OpenTelemetry `Tracer`. Default: `trace.get_tracer("trialkit.report_otel")`, a
      tracer of the provider that your app registered, also when it registers it later.
    - `gen_ai`: a `bool`. When it is true, the spans also carry the `gen_ai.*`, `error.type` and
      `_dd.ml_obs.metadata` attributes that Datadog LLM Observability reads. The `trialkit.*`
      attributes stay. Default: `False`.
    """
    __tracebackhide__ = True
    if tracer is None:
        tracer = trace.get_tracer(SCOPE)
    elif not callable(getattr(tracer, "start_span", None)):
        raise TypeError(
            "otel_reporter: tracer must be an OpenTelemetry Tracer with start_span, "
            f"got {describe_value(tracer)}"
        )
    if gen_ai is not None and not isinstance(gen_ai, bool):
        raise TypeError(f"otel_reporter: gen_ai must be a boolean, got {describe_value(gen_ai)}")
    return _OtelReporter(tracer, gen_ai=bool(gen_ai))


def _error_reason(event: CaseCompleted) -> str:
    """Why a case ended in error, when no trial said so: the reason of the case, or a sentence."""
    reason = event.get("reason")
    return reason if reason is not None else "case ended in error"


def _record_spans(
    tracer: Tracer, trial: _Trial, spans: Sequence[RecordedSpan], completed_ms: int
) -> None:
    """Start in record order so that every parent context exists, then end in reverse order."""
    contexts: dict[str, Context] = {}
    started: list[tuple[trace.Span, float]] = []
    for recorded in spans:
        start = recorded.get("start")
        start = 0 if start is None else start
        end = recorded.get("end")
        end = completed_ms - trial.start_ms if end is None else end
        parent_id = recorded.get("parentSpanId")
        span = tracer.start_span(
            recorded["name"],
            context=contexts.get(parent_id, trial.ctx) if parent_id else trial.ctx,
            start_time=offset_ns(trial.start_ms, start),
            attributes=recorded_attributes(recorded["attributes"]),
        )
        span.set_status(Status(StatusCode.OK if recorded["status"] == "ok" else StatusCode.ERROR))
        contexts[recorded["spanId"]] = trace.set_span_in_context(span, trial.ctx)
        started.append((span, max(start, end)))
    for span, end_offset in reversed(started):
        span.end(offset_ns(trial.start_ms, end_offset))


def _end_span(span: trace.Span, end: int, error: str | None = None) -> None:
    if error is not None:
        span.set_status(Status(StatusCode.ERROR, error))
    span.end(end)


def _end_run(run: _Run, end: int) -> None:
    """Ends the spans of the run that are still open, the children first, and then the run."""
    for case in run.cases.values():
        for trial in case.trials.values():
            _end_span(trial.span, end)
        _end_span(case.span, end)
    run.cases.clear()
    _end_span(run.span, end)
