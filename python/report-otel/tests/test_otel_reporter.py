"""Tests of the reporter: the shared fixtures, the check of the options, and real runs.

`spec/fixtures/otel-export` has the events and the spans that the reporter exports for them: the
TypeScript tests (`fixtures.test.ts`) run the same files. The real runs use the event bus of core,
its threads, the contexts of OpenTelemetry and the errors of a tracer.

The modules of this folder have names that no other package uses: the name of the folder
(`report-otel`) is no Python name, so mypy names each module by its file, as it does for
`report-mlflow`.
"""

from __future__ import annotations

import asyncio
import copy
import functools
import inspect
import json
import threading
from collections.abc import Mapping, Sequence
from typing import Any, TypeVar, cast

import pytest
from opentelemetry import trace
from opentelemetry.context import Context
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor, SpanExporter, SpanExportResult
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import Span, Tracer

from python.core.tests.support import (
    SPEC,
    assert_valid_event,
    asynctest,
    keyword_defaults,
    scripted_eval,
)
from trialkit.core import Event, run_eval
from trialkit.report_otel import otel_reporter

T = TypeVar("T")

FIXTURES = SPEC / "fixtures" / "otel-export"
NAMES = [
    "checks",
    "concurrent",
    "errors",
    "gen-ai",
    "logs",
    "nanoseconds",
    "outcomes",
    "pass",
    "recorded-spans",
    "unfinished",
]


class Capture:
    """A tracer provider that keeps each span that ends, and a tracer of it."""

    def __init__(self) -> None:
        self.exporter = InMemorySpanExporter()
        self.provider = TracerProvider()
        self.provider.add_span_processor(SimpleSpanProcessor(self.exporter))
        self.tracer = self.provider.get_tracer("test")

    def spans(self) -> tuple[ReadableSpan, ...]:
        """The finished spans, in the order in which they ended."""
        return tuple(self.exporter.get_finished_spans())

    def named(self, name: str) -> ReadableSpan:
        (span,) = (span for span in self.spans() if span.name == name)
        return span


def required(value: T | None) -> T:
    """The value, which an SDK type allows to be `None` and a finished span never has as `None`."""
    assert value is not None
    return value


def events_of(name: str) -> list[Event]:
    """The events of a fixture, one for each line of its JSON Lines file."""
    text = (FIXTURES / f"{name}.events.jsonl").read_text("utf-8")
    return cast("list[Event]", [json.loads(line) for line in text.split("\n") if line != ""])


def fixture_spans(spans: Sequence[ReadableSpan]) -> list[dict[str, Any]]:
    """The spans as a fixture writes them. Times are epoch nanoseconds as text."""
    by_id = {required(span.get_span_context()).span_id: span for span in spans}

    def ancestors(span: ReadableSpan) -> list[str]:
        parent = by_id.get(span.parent.span_id) if span.parent is not None else None
        return [] if parent is None else [*ancestors(parent), parent.name]

    return [
        {
            "name": span.name,
            "parent": ancestors(span) or None,
            "startNs": str(required(span.start_time)),
            "endNs": str(required(span.end_time)),
            "attributes": _plain(span.attributes or {}),
            "events": [
                {
                    "name": event.name,
                    "timeNs": str(event.timestamp),
                    "attributes": _plain(event.attributes or {}),
                }
                for event in span.events
            ],
            "status": _status(span),
        }
        for span in spans
    ]


def _status(span: ReadableSpan) -> dict[str, str]:
    status = {"code": span.status.status_code.name}
    if span.status.description is not None:
        status["message"] = span.status.description
    return status


def _plain(value: object) -> Any:
    """JSON values for the values of attributes: the SDK keeps a list as a tuple."""
    if isinstance(value, Mapping):
        return {key: _plain(item) for key, item in value.items()}
    if isinstance(value, tuple | list):
        return [_plain(item) for item in value]
    return value


def fixture_of(name: str) -> dict[str, Any]:
    fixture: dict[str, Any] = json.loads((FIXTURES / f"{name}.spans.json").read_text("utf-8"))
    return fixture


def exported(name: str, *, gen_ai: bool) -> list[dict[str, Any]]:
    """What the reporter exports for the events of the fixture: it gets them in file order."""
    capture = Capture()
    reporter = otel_reporter(tracer=capture.tracer, gen_ai=gen_ai)
    for event in events_of(name):
        reporter.on_event(event)
    return fixture_spans(capture.spans())


def names_with(suffix: str) -> list[str]:
    return sorted(path.name.removesuffix(suffix) for path in FIXTURES.glob(f"*{suffix}"))


def test_the_fixtures_are_the_ones_that_both_languages_read() -> None:
    assert names_with(".events.jsonl") == NAMES
    assert names_with(".spans.json") == NAMES


@pytest.mark.parametrize("name", NAMES)
def test_exports_the_spans_that_the_typescript_reporter_exports(name: str) -> None:
    fixture = fixture_of(name)

    assert exported(name, gen_ai=fixture["genAi"]) == fixture["spans"]


@pytest.mark.parametrize("name", NAMES)
def test_the_events_follow_the_schema(name: str) -> None:
    # The shared events are what a core writes: a reporter needs no event that no core makes.
    for event in events_of(name):
        assert_valid_event(event)


@pytest.mark.parametrize("name", NAMES)
def test_gen_ai_only_adds_attributes(name: str) -> None:
    plain = exported(name, gen_ai=False)
    rich = exported(name, gen_ai=True)

    def without_attributes(spans: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [{**span, "attributes": {}} for span in spans]

    assert without_attributes(rich) == without_attributes(plain)
    for before, after in zip(plain, rich, strict=True):
        assert before["attributes"].items() <= after["attributes"].items()


@pytest.mark.parametrize("options", [{}, {"gen_ai": False}, {"gen_ai": None}], ids=str)
def test_no_span_has_a_gen_ai_attribute_unless_the_option_is_on(options: dict[str, Any]) -> None:
    capture = Capture()
    reporter = otel_reporter(tracer=capture.tracer, **options)

    for event in events_of("gen-ai"):
        reporter.on_event(event)

    keys = [key for span in capture.spans() for key in span.attributes or {}]
    assert keys
    assert [key for key in keys if key.startswith(("gen_ai.", "_dd.", "error."))] == []


class TestOptionsThatAreWrong:
    @pytest.mark.parametrize(
        ("tracer", "shown"),
        [({}, "{}"), ("tracer", '"tracer"'), (42, "42"), (["start_span"], '["start_span"]')],
    )
    def test_a_tracer_that_has_no_start_span_names_the_option_and_the_value(
        self, tracer: Any, shown: str
    ) -> None:
        with pytest.raises(TypeError) as raised:
            otel_reporter(tracer=tracer)

        assert str(raised.value) == (
            f"otel_reporter: tracer must be an OpenTelemetry Tracer with start_span, got {shown}"
        )

    def test_a_start_span_that_is_not_a_function_is_no_tracer(self) -> None:
        class NotATracer:
            start_span = "span"

        with pytest.raises(TypeError, match="tracer must be an OpenTelemetry Tracer"):
            otel_reporter(tracer=NotATracer())  # type: ignore[arg-type]

    @pytest.mark.parametrize(
        ("gen_ai", "shown"), [("yes", '"yes"'), (1, "1"), (0, "0"), ("", '""'), ([], "[]")]
    )
    def test_a_gen_ai_that_is_not_a_boolean_names_the_option_and_the_value(
        self, gen_ai: Any, shown: str
    ) -> None:
        with pytest.raises(TypeError) as raised:
            otel_reporter(gen_ai=gen_ai)

        assert str(raised.value) == f"otel_reporter: gen_ai must be a boolean, got {shown}"

    def test_a_key_that_is_no_option_is_refused(self) -> None:
        # The case of a name is a mistake that people make: `genAi` is the TypeScript name.
        with pytest.raises(TypeError, match="genAi"):
            otel_reporter(genAi=True)  # type: ignore[call-arg]


class TestOptionsThatAreRight:
    def test_the_options_are_keywords_with_these_defaults(self) -> None:
        parameters = inspect.signature(otel_reporter).parameters

        assert all(item.kind is inspect.Parameter.KEYWORD_ONLY for item in parameters.values())
        assert keyword_defaults(otel_reporter) == {"tracer": None, "gen_ai": False}

    def test_none_counts_as_not_given(self) -> None:
        assert otel_reporter(tracer=None, gen_ai=None) is not None

    def test_works_with_no_tracer_option(self) -> None:
        # The default tracer is the one of the provider that the app registers (`TestTheProvider`).
        assert otel_reporter() is not None

    @pytest.mark.parametrize("gen_ai", [True, False])
    def test_takes_a_tracer_and_a_boolean(self, *, gen_ai: bool) -> None:
        assert otel_reporter(tracer=Capture().tracer, gen_ai=gen_ai) is not None


class Forwarder:
    """A tracer that has `start_span` only, as the tracer of a wrapper library may have.

    It forwards to a tracer of the SDK, remembers the names that it was asked to start, and raises
    for a name that the test chose.
    """

    def __init__(self, tracer: Tracer, *, fail_on: str | None = None) -> None:
        self._tracer = tracer
        self._fail_on = fail_on
        self.started: list[str] = []

    def start_span(self, name: str, context: Context | None = None, **options: Any) -> Span:
        self.started.append(name)
        if name == self._fail_on:
            raise RuntimeError("the tracer is down")
        return self._tracer.start_span(name, context, **options)

    def as_tracer(self) -> Tracer:
        return cast("Tracer", self)


class TestARealRun:
    def test_exports_a_span_for_the_run_each_case_and_each_trial(self) -> None:
        capture = Capture()
        definition, _ = scripted_eval({"a": ["pass"], "b": ["error"]})

        result = asyncio.run(run_eval(definition, reporters=[otel_reporter(tracer=capture.tracer)]))

        assert result.reporter_errors == ()
        assert [span["name"] for span in fixture_spans(capture.spans())] == [
            "trialkit.trial a #1",
            "trialkit.case a",
            "trialkit.trial b #1",
            "trialkit.case b",
            "trialkit.run scripted",
        ]
        assert capture.named("trialkit.run scripted").parent is None
        assert len({required(span.get_span_context()).trace_id for span in capture.spans()}) == 1
        assert [span["parent"] for span in fixture_spans(capture.spans())] == [
            ["trialkit.run scripted", "trialkit.case a"],
            ["trialkit.run scripted"],
            ["trialkit.run scripted", "trialkit.case b"],
            ["trialkit.run scripted"],
            None,
        ]
        assert capture.named("trialkit.trial b #1").status.description == (
            "scripted error in b trial 1"
        )

    @asynctest
    async def test_the_run_span_is_a_child_of_the_span_that_is_active_when_the_run_starts(
        self,
    ) -> None:
        capture = Capture()
        definition, _ = scripted_eval({"a": ["pass"]})

        with capture.tracer.start_as_current_span("ci") as ci:
            result = await run_eval(definition, reporters=[otel_reporter(tracer=capture.tracer)])

        assert result.reporter_errors == ()
        run = capture.named("trialkit.run scripted")
        assert required(run.parent).span_id == ci.get_span_context().span_id
        assert required(run.get_span_context()).trace_id == ci.get_span_context().trace_id

    @asynctest
    async def test_one_reporter_serves_runs_that_overlap_and_keeps_them_apart(self) -> None:
        capture = Capture()
        reporter = otel_reporter(tracer=capture.tracer)
        first, _ = scripted_eval({"a": ["pass"]}, name="first")
        second, _ = scripted_eval({"a": ["error"]}, name="second")

        results = await asyncio.gather(
            run_eval(first, reporters=[reporter]), run_eval(second, reporters=[reporter])
        )

        assert [result.reporter_errors for result in results] == [(), ()]
        spans = fixture_spans(capture.spans())
        assert sorted(span["parent"] or [] for span in spans) == [
            [],
            [],
            ["trialkit.run first"],
            ["trialkit.run first", "trialkit.case a"],
            ["trialkit.run second"],
            ["trialkit.run second", "trialkit.case a"],
        ]
        traces = {
            span.name: required(span.get_span_context()).trace_id
            for span in capture.spans()
            if span.name.startswith("trialkit.run ")
        }
        assert len(set(traces.values())) == 2

    @asynctest
    async def test_a_span_processor_that_blocks_does_not_stop_the_event_loop(self) -> None:
        entered = threading.Event()
        release = threading.Event()
        released: list[bool] = []

        class Blocking(SpanExporter):
            def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
                entered.set()
                # Only a failing test waits for the whole limit: if the reporter ran on the event
                # loop, nothing could set `release`.
                released.append(release.wait(timeout=30))
                return SpanExportResult.SUCCESS

        provider = TracerProvider()
        provider.add_span_processor(SimpleSpanProcessor(Blocking()))
        definition, _ = scripted_eval({"a": ["pass"]})
        loop = asyncio.get_running_loop()

        async def release_when_blocked() -> None:
            await loop.run_in_executor(None, functools.partial(entered.wait, 30))
            release.set()

        result, _ = await asyncio.gather(
            run_eval(definition, reporters=[otel_reporter(tracer=provider.get_tracer("test"))]),
            release_when_blocked(),
        )

        assert result.reporter_errors == ()
        assert released
        assert all(released)


class TestATracerThatFails:
    def test_ends_the_reporter_for_the_run_and_leaves_the_verdict_alone(self) -> None:
        capture = Capture()
        tracer = Forwarder(capture.tracer, fail_on="trialkit.case a")
        definition, _ = scripted_eval({"a": ["pass"], "b": ["pass"]})

        result = asyncio.run(
            run_eval(definition, reporters=[otel_reporter(tracer=tracer.as_tracer())])
        )

        assert [item.outcome for item in result.cases] == ["pass", "pass"]
        assert [(error.name, error.message) for error in result.reporter_errors] == [
            ("RuntimeError", "the tracer is down")
        ]
        # The reporter gets no more events of a run after the error: no later case starts.
        assert tracer.started == ["trialkit.run scripted", "trialkit.case a"]


class TestTheProvider:
    def test_the_default_tracer_is_the_tracer_of_the_provider_that_the_app_registers(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        capture = Capture()
        monkeypatch.setattr(trace, "_TRACER_PROVIDER", None)
        reporter = otel_reporter()
        # The app registers its provider after it made the reporter: the tracer finds it.
        monkeypatch.setattr(trace, "_TRACER_PROVIDER", capture.provider)

        for event in events_of("pass"):
            reporter.on_event(event)

        scopes = {required(span.instrumentation_scope).name for span in capture.spans()}
        assert scopes == {"trialkit.report_otel"}
        assert len(capture.spans()) == 7

    def test_the_reporter_registers_no_provider_and_works_without_one(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(trace, "_TRACER_PROVIDER", None)
        reporter = otel_reporter()

        for event in events_of("pass"):
            reporter.on_event(event)

        assert isinstance(trace.get_tracer_provider(), trace.ProxyTracerProvider)


class TestTheEvents:
    @pytest.mark.parametrize("name", ["gen-ai", "recorded-spans", "logs"])
    def test_the_reporter_does_not_change_an_event(self, name: str) -> None:
        # The reporters of a run share its events.
        events = events_of(name)
        before = copy.deepcopy(events)
        reporter = otel_reporter(tracer=Capture().tracer, gen_ai=True)

        for event in events:
            reporter.on_event(event)

        assert events == before
