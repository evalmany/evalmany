"""The reporter behind `otel_reporter`.

This is the Python twin of `index.ts` in `@evalmany/report-otel`: the files in
`spec/fixtures/otel-export` pin the spans that both export.
"""

from __future__ import annotations

import contextlib
import math
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass, field
from typing import Any

from opentelemetry import context as context_api
from opentelemetry import trace
from opentelemetry.context import Context
from opentelemetry.trace import Status, StatusCode, Tracer
from opentelemetry.util.types import AttributeValue

from evalmany.core import (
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
from evalmany.core import Span as RecordedSpan
from evalmany.core.adapter import LOG_ATTACHMENT, is_log_entry
from evalmany.core.util import describe_value, error_message

from ._mapping import (
    OPERATION,
    check_attributes,
    log_attributes,
    metadata,
    recorded_attributes,
    run_attributes,
    trial_attributes,
    trial_gen_ai_attributes,
    wire_text,
)
from ._time import NS_PER_MS, event_ns, offset_ns

# The instrumentation scope of the default tracer: the name of the module, as the name of the npm
# package is the scope in TypeScript.
SCOPE = "evalmany.report_otel"


@dataclass(slots=True)
class _OpenSpan:
    span: trace.Span
    ctx: Context
    # Validated epoch nanoseconds, also the origin of recorded trial offsets.
    start_ns: int


@dataclass(slots=True)
class _Case(_OpenSpan):
    # The trial spans that have not ended yet, by trial number.
    trials: dict[int, _OpenSpan] = field(default_factory=dict)
    # The message of the first trial that ended in `error`.
    error: str | None = None


@dataclass(slots=True)
class _Run(_OpenSpan):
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

    # There is no `close()`: a reporter that raises gets no `RunCompleted`, so `on_event` ends the
    # open spans of a run itself when it raises. A reporter that several runs share gets one
    # `close()` per run, and nothing says which run it is for.
    def on_event(self, event: Event) -> None:
        if event["type"] == "RunStarted":
            self._start_run(event)
            return
        run = self._runs.get(event["runId"])
        if run is None:
            # The events of a run that is unknown or has ended do nothing.
            return
        try:
            self._on_run_event(run, event)
        except Exception as error:
            self._abandon_run(run, event, error)
            raise

    def _on_run_event(self, run: _Run, event: Event) -> None:
        """Opens or ends the spans that an event of a started run says."""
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
            run.span.add_event("evalmany.check", check_attributes(event), event_ns(event["time"]))
        elif event["type"] == "RunCompleted":
            self._complete_run(run, event)

    def _operation(self, name: str) -> dict[str, AttributeValue]:
        """The `gen_ai.operation.name` attribute, only in `gen_ai` mode."""
        return {OPERATION: name} if self._gen_ai else {}

    def _start_run(self, event: RunStarted) -> None:
        parent = context_api.get_current()
        start = event_ns(event["time"])
        span = self._tracer.start_span(
            wire_text(f"evalmany.run {event['evalName']}"),
            context=parent,
            start_time=start,
            attributes={**run_attributes(event), **self._operation("unknown")},
        )
        with _ends_on_error(span, start):
            self._runs[event["runId"]] = _Run(
                span=span,
                start_ns=start,
                ctx=trace.set_span_in_context(span, parent),
                identity={
                    "eval": event["evalName"],
                    "run_id": event["runId"],
                    "labels": event["labels"],
                },
            )

    def _start_case(self, run: _Run, event: CaseStarted | CaseCompleted) -> None:
        start = event_ns(event["time"])
        span = self._tracer.start_span(
            wire_text(f"evalmany.case {event['caseId']}"),
            context=run.ctx,
            start_time=start,
            attributes={
                "evalmany.case_id": wire_text(event["caseId"]),
                **self._operation("unknown"),
            },
        )
        with _ends_on_error(span, start):
            run.cases[event["caseId"]] = _Case(
                span, trace.set_span_in_context(span, run.ctx), start
            )

    def _start_trial(self, run: _Run, event: TrialStarted) -> None:
        case = run.cases.get(event["caseId"])
        if case is None:
            return
        start = event_ns(event["time"])
        span = self._tracer.start_span(
            wire_text(f"evalmany.trial {event['caseId']} #{event['trial']}"),
            context=case.ctx,
            start_time=start,
            attributes={
                "evalmany.case_id": wire_text(event["caseId"]),
                "evalmany.trial": event["trial"],
                **self._operation("invoke_agent"),
            },
        )
        with _ends_on_error(span, start):
            case.trials[event["trial"]] = _OpenSpan(
                span, trace.set_span_in_context(span, case.ctx), start
            )

    def _add_log(self, run: _Run, event: AttachmentAdded) -> None:
        entry = event["value"]
        if event["name"] != LOG_ATTACHMENT or not is_log_entry(entry):
            return
        case = run.cases.get(event["caseId"])
        trial = case.trials.get(event["trial"]) if case is not None else None
        if trial is not None:
            trial.span.add_event(
                "evalmany.log",
                log_attributes(entry),
                offset_ns(
                    trial.start_ns // NS_PER_MS, entry["offsetMs"], field="trial log offsetMs"
                ),
            )

    def _complete_trial(self, run: _Run, event: TrialCompleted) -> None:
        case = run.cases.get(event["caseId"])
        trial = case.trials.get(event["trial"]) if case is not None else None
        if case is None or trial is None:
            return
        end = event_ns(event["time"])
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
            _record_spans(self._tracer, trial, spans, end // NS_PER_MS)
        _end_span(trial, end, message)
        # The trial stays known until its span has ended: after a tracer error, `_abandon_run`
        # ends it.
        del case.trials[event["trial"]]

    def _complete_case(self, run: _Run, event: CaseCompleted) -> None:
        case = run.cases.get(event["caseId"])
        if (
            case is None
            and event["outcome"] == "skip"
            and event["passes"] + event["failures"] + event["errors"] == 0
        ):
            self._start_case(run, event)
            case = run.cases[event["caseId"]]
            if "reason" in event:
                case.span.set_attribute("evalmany.reason", wire_text(event["reason"]))
        if case is None:
            return
        end = event_ns(event["time"])
        outcome = event["outcome"]
        # A task that calls `ctx.skip` ends its trial without `TrialCompleted`: end that span here.
        for number, trial in list(case.trials.items()):
            trial.span.set_attribute("evalmany.outcome", "skip")
            if self._gen_ai:
                fields = {"case_id": event["caseId"], "trial": number, "outcome": "skip"}
                trial.span.set_attributes(metadata(run.identity, fields))
            _end_span(trial, end)
            del case.trials[number]
        case.span.set_attribute("evalmany.outcome", outcome)
        if self._gen_ai:
            case.span.set_attributes(
                metadata(run.identity, {"case_id": event["caseId"], "outcome": outcome})
            )
        message = None
        if outcome == "error":
            message = case.error if case.error is not None else _error_reason(event)
        _end_span(case, end, message)
        # The case stays known until its span has ended: after a tracer error, `_abandon_run`
        # ends it.
        del run.cases[event["caseId"]]

    def _complete_run(self, run: _Run, event: RunCompleted) -> None:
        end = event_ns(event["time"])
        del self._runs[event["runId"]]
        summary = event["summary"]
        run.span.set_attribute("evalmany.ok", summary["ok"])
        fields: dict[str, Any] = {"ok": summary["ok"]}
        stopped_by = summary.get("stoppedBy")
        if stopped_by is not None:
            run.span.set_attribute("evalmany.stopped_by", stopped_by)
            fields["stopped_by"] = stopped_by
        if self._gen_ai:
            run.span.set_attributes(metadata(run.identity, fields))
        _end_run(run, lambda opened: _end_span(opened, end))

    def _abandon_run(self, run: _Run, event: Event, error: Exception) -> None:
        """Ends a run after a tracer error.

        Core gives a reporter that raises no more events, so no `RunCompleted` comes: end the open
        spans here, the children first, with status `ERROR`. Each span ends on its own, and a
        second tracer error is ignored: the first one is the error that core records.
        """
        self._runs.pop(event["runId"], None)
        try:
            end = event_ns(event["time"])
        except ValueError:
            end = 0  # Each span ends at its own validated start.
        status = Status(StatusCode.ERROR, _stopped(error))
        _end_run(run, lambda opened: _settle(opened.span, max(end, opened.start_ns), status))


def otel_reporter(*, tracer: Tracer | None = None, gen_ai: bool | None = False) -> Reporter:
    """Exports one span for each run, case and trial: a reporter for the `reporters` option of
    `run_eval`.

    Each span has the start and the end of its events, and the spans nest: a trial span is the
    child of its case span, a case span the child of the run span, and the run span the child of
    the span that is active in your app when the run starts. The spans that a task recorded with
    `ctx.span` are children of their trial span, and each `ctx.log` entry is an event of its trial
    span. The reporter keeps its state for each run, so one reporter can serve several runs.
    Pass a tracer from a provider with an exporter, or register such a provider in your app
    and use the default tracer. The app owns provider flushing and shutdown.

    The options are checked when you call the function. `None` for an option counts as not given.
    A wrong option raises a `TypeError`.

    - `tracer`: an OpenTelemetry `Tracer`. Default: `trace.get_tracer("evalmany.report_otel")`, a
      tracer of the provider that your app registered, also when it registers it later.
    - `gen_ai`: a `bool`. When it is true, the spans also carry the `gen_ai.*`, `error.type` and
      `_dd.ml_obs.metadata` attributes that Datadog LLM Observability reads. The `evalmany.*`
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
    tracer: Tracer, trial: _OpenSpan, spans: Sequence[RecordedSpan], completed_ms: int
) -> None:
    """Start in record order so that every parent context exists, then end in reverse order.

    A recorded status is set when its span ends, because `OK` is final in an SDK. After a tracer
    error every span that started ends with status `ERROR`, each on its own, and the first error
    is raised.
    """
    origin = trial.start_ns // NS_PER_MS
    contexts: dict[str, Context] = {}
    started: list[tuple[trace.Span, int, Status]] = []
    failure: Exception | None = None
    try:
        for recorded in spans:
            start = recorded.get("start")
            start = 0 if start is None else start
            end = recorded.get("end")
            end = completed_ms - origin if end is None else end
            start_ns = offset_ns(origin, start, field="recorded span start")
            end_ns = (
                start_ns
                if math.isfinite(end) and end <= start
                else offset_ns(origin, end, field="recorded span end")
            )
            parent_id = recorded.get("parentSpanId")
            span = tracer.start_span(
                wire_text(recorded["name"]),
                context=contexts.get(parent_id, trial.ctx) if parent_id else trial.ctx,
                start_time=start_ns,
                attributes=recorded_attributes(recorded["attributes"]),
            )
            status = Status(StatusCode.OK if recorded["status"] == "ok" else StatusCode.ERROR)
            started.append((span, end_ns, status))
            contexts[recorded["spanId"]] = trace.set_span_in_context(span, trial.ctx)
    except Exception as error:
        failure = error
    for span, end_ns, status in reversed(started):
        if failure is not None:
            status = Status(StatusCode.ERROR, _stopped(failure))
        problem = _settle(span, end_ns, status)
        if failure is None:
            failure = problem
    if failure is not None:
        raise failure


def _end_span(opened: _OpenSpan, end: int, error: str | None = None) -> None:
    """Ends a span at `end`, or at its start when `end` is earlier."""
    if error is not None:
        opened.span.set_status(Status(StatusCode.ERROR, wire_text(error)))
    opened.span.end(max(end, opened.start_ns))


def _stopped(error: BaseException) -> str:
    """The message of a span that ends because the tracer failed."""
    return wire_text(f"reporter stopped: {error_message(error)}")


def _settle(span: trace.Span, end: int, status: Status) -> Exception | None:
    """Sets the status of the span and ends it, each call on its own: the span ends even when the
    status call raises. Returns the first error, or `None`, and never raises.
    """
    failure: Exception | None = None
    try:
        span.set_status(status)
    except Exception as error:
        failure = error
    try:
        span.end(end)
    except Exception as error:
        if failure is None:
            failure = error
    return failure


@contextlib.contextmanager
def _ends_on_error(span: trace.Span, end: int) -> Iterator[None]:
    """Ends the span with status `ERROR` when the block raises, and lets the error go on.

    Use it where a span that started is registered: no span is left open, and the run, the case or
    the trial is not registered.
    """
    try:
        yield
    except Exception as error:
        _settle(span, end, Status(StatusCode.ERROR, _stopped(error)))
        raise


def _end_run(run: _Run, end: Callable[[_OpenSpan], object]) -> None:
    """Calls `end` for each open span of the run, the children first, and forgets the cases."""
    for case in run.cases.values():
        for trial in case.trials.values():
            end(trial)
        end(case)
    run.cases.clear()
    end(run)
