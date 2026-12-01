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
import inspect
import json
import subprocess
import sys
import textwrap
from collections.abc import Mapping, Sequence
from typing import Any, TypeVar, cast

import pytest
from opentelemetry import trace
from opentelemetry.context import Context
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import Span, StatusCode, Tracer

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

# The exporter blocks until the child sets `release`. The parent kills the process if the run waits
# for that exporter instead of letting the loop set `release` after the export has entered.
_BLOCKING_EXPORTER = textwrap.dedent(
    """
    import asyncio
    import threading

    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor, SpanExporter, SpanExportResult

    from python.core.tests.support import scripted_eval
    from trialkit.core import run_eval
    from trialkit.report_otel import otel_reporter

    entered = threading.Event()
    release = threading.Event()


    class Blocking(SpanExporter):
        def export(self, spans):
            entered.set()
            release.wait()
            return SpanExportResult.SUCCESS


    async def release_when_blocked():
        await asyncio.get_running_loop().run_in_executor(None, entered.wait)
        release.set()


    async def main():
        provider = TracerProvider()
        provider.add_span_processor(SimpleSpanProcessor(Blocking()))
        definition, _ = scripted_eval({"a": ["pass"]})
        try:
            result, _ = await asyncio.gather(
                run_eval(
                    definition, reporters=[otel_reporter(tracer=provider.get_tracer("test"))]
                ),
                release_when_blocked(),
            )
        finally:
            release.set()
        assert result.reporter_errors == ()


    asyncio.run(main())
    """
)

FIXTURES = SPEC / "fixtures" / "otel-export"
NAMES = [
    "checks",
    "concurrent",
    "decided-skip",
    "errors",
    "gen-ai",
    "logs",
    "nanoseconds",
    "outcomes",
    "pass",
    "prestart-skip",
    "recorded-spans",
    "timestamp-spellings",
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


class EndFails:
    """A span of the SDK whose `end` raises: it forwards everything else."""

    def __init__(self, span: Span, name: str) -> None:
        self._span = span
        self._name = name

    def __getattr__(self, name: str) -> Any:
        return getattr(self._span, name)

    def end(self, end_time: int | None = None) -> None:
        raise RuntimeError(f"end failed: {self._name}")


class StatusFails:
    """A span of the SDK whose `set_status` raises: it forwards everything else."""

    def __init__(self, span: Span, name: str) -> None:
        self._span = span
        self._name = name

    def __getattr__(self, name: str) -> Any:
        return getattr(self._span, name)

    def set_status(self, status: Any, description: str | None = None) -> None:
        raise RuntimeError(f"status failed: {self._name}")


class Forwarder:
    """A tracer that has `start_span` only, as the tracer of a wrapper library may have.

    It forwards to a tracer of the SDK, remembers the names that it was asked to start, and raises
    for a name that the test chose. The span of each name in `end_fails` raises when it ends, and
    the span of each name in `status_fails` raises when it gets a status.
    """

    def __init__(
        self,
        tracer: Tracer,
        *,
        fail_on: str | None = None,
        end_fails: Sequence[str] = (),
        status_fails: Sequence[str] = (),
    ) -> None:
        self._tracer = tracer
        self._fail_on = fail_on
        self._end_fails = end_fails
        self._status_fails = status_fails
        self.started: list[str] = []

    def start_span(self, name: str, context: Context | None = None, **options: Any) -> Span:
        self.started.append(name)
        if name == self._fail_on:
            raise RuntimeError("the tracer is down")
        span = self._tracer.start_span(name, context, **options)
        if name in self._end_fails:
            return cast("Span", EndFails(span, name))
        if name in self._status_fails:
            return cast("Span", StatusFails(span, name))
        return span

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

    def test_a_span_processor_that_blocks_does_not_stop_the_event_loop(self) -> None:
        # 120 s kills a run whose loop is stuck in the exporter, so the companion never releases it.
        completed = subprocess.run(
            [sys.executable, "-c", _BLOCKING_EXPORTER],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        assert completed.returncode == 0, completed.stdout + completed.stderr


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
        # The run span ended with the error: an SDK exports a span only when it ends.
        assert [span.name for span in capture.spans()] == ["trialkit.run scripted"]

    def test_ends_the_open_spans_with_error_the_children_first_and_raises_the_error(self) -> None:
        capture = Capture()
        tracer = Forwarder(capture.tracer, fail_on="trialkit.case c")
        reporter = otel_reporter(tracer=tracer.as_tracer())
        events = events_of("unfinished")

        for event in events[:6]:
            reporter.on_event(event)
        with pytest.raises(RuntimeError, match="the tracer is down"):
            reporter.on_event(events[6])

        spans = capture.spans()
        assert [span.name for span in spans[:-1]] == [
            "trialkit.trial a #1",
            "trialkit.case a",
            "trialkit.trial b #1",
            "trialkit.trial b #2",
            "trialkit.case b",
        ]
        assert spans[-1].name.startswith("trialkit.run ")
        for span in spans:
            assert span.status.status_code == StatusCode.ERROR
            assert "the tracer is down" in (span.status.description or "")

    def test_forgets_the_run_so_that_its_later_events_do_nothing(self) -> None:
        capture = Capture()
        tracer = Forwarder(capture.tracer, fail_on="trialkit.case c")
        reporter = otel_reporter(tracer=tracer.as_tracer())
        events = events_of("unfinished")
        for event in events[:6]:
            reporter.on_event(event)
        with pytest.raises(RuntimeError):
            reporter.on_event(events[6])
        started = list(tracer.started)

        reporter.on_event(events[6])
        reporter.on_event(events[7])

        assert tracer.started == started

    def test_keeps_the_spans_of_another_run_that_shares_the_reporter(self) -> None:
        capture = Capture()
        tracer = Forwarder(capture.tracer, fail_on="trialkit.case a")
        reporter = otel_reporter(tracer=tracer.as_tracer())
        first, second = events_of("unfinished"), copy.deepcopy(events_of("unfinished"))
        for event in second:
            event["runId"] = "another-run"
        reporter.on_event(first[0])
        reporter.on_event(second[0])

        with pytest.raises(RuntimeError):
            reporter.on_event(first[1])
        reporter.on_event(second[7])  # RunCompleted, which closes the run that did not fail.

        assert [(span.name, span.status.status_code) for span in capture.spans()] == [
            ("trialkit.run unfinished", StatusCode.ERROR),
            ("trialkit.run unfinished", StatusCode.UNSET),
        ]

    def test_ignores_a_second_tracer_error_while_it_ends_the_spans_and_ends_the_others(
        self,
    ) -> None:
        capture = Capture()
        tracer = Forwarder(capture.tracer, fail_on="trialkit.case c", end_fails=["trialkit.case a"])
        reporter = otel_reporter(tracer=tracer.as_tracer())
        events = events_of("unfinished")
        for event in events[:6]:
            reporter.on_event(event)

        with pytest.raises(RuntimeError, match="the tracer is down"):
            reporter.on_event(events[6])

        assert [span.name for span in capture.spans()][:4] == [
            "trialkit.trial a #1",
            "trialkit.trial b #1",
            "trialkit.trial b #2",
            "trialkit.case b",
        ]
        assert len(capture.spans()) == 5

    def test_ends_the_recorded_spans_that_started_with_error_also_one_that_recorded_ok(
        self,
    ) -> None:
        capture = Capture()
        tracer = Forwarder(capture.tracer, fail_on="execute_tool grandchild")
        reporter = otel_reporter(tracer=tracer.as_tracer())
        events = events_of("recorded-spans")
        for event in events[:3]:
            reporter.on_event(event)

        with pytest.raises(RuntimeError, match="the tracer is down"):
            reporter.on_event(events[3])

        spans = capture.spans()
        assert [span.name for span in spans] == [
            "chat child",
            "invoke_agent parent",
            "trialkit.trial agent #1",
            "trialkit.case agent",
            "trialkit.run recorded",
        ]
        # `invoke_agent parent` recorded `ok`, and `OK` is final in an SDK: it must not be set.
        for span in spans:
            assert span.status.status_code == StatusCode.ERROR
            assert "the tracer is down" in (span.status.description or "")

    def test_ends_every_recorded_span_on_its_own_and_raises_the_first_error(self) -> None:
        capture = Capture()
        tracer = Forwarder(capture.tracer, fail_on="execute_tool later", end_fails=["chat child"])
        reporter = otel_reporter(tracer=tracer.as_tracer())
        events = events_of("recorded-spans")
        for event in events[:3]:
            reporter.on_event(event)

        with pytest.raises(RuntimeError, match="the tracer is down"):
            reporter.on_event(events[3])

        # `chat child` cannot end: `invoke_agent parent` still does, and so do the spans above it.
        assert [span.name for span in capture.spans()] == [
            "execute_tool grandchild",
            "invoke_agent parent",
            "trialkit.trial agent #1",
            "trialkit.case agent",
            "trialkit.run recorded",
        ]

    def test_ends_every_recorded_span_when_ending_one_fails_and_raises_the_first_error(
        self,
    ) -> None:
        capture = Capture()
        tracer = Forwarder(capture.tracer, end_fails=["reversed", "invoke_agent parent"])
        reporter = otel_reporter(tracer=tracer.as_tracer())
        events = events_of("recorded-spans")
        for event in events[:3]:
            reporter.on_event(event)

        # The spans end children first: `reversed` fails first, `invoke_agent parent` fails last.
        with pytest.raises(RuntimeError, match="end failed: reversed"):
            reporter.on_event(events[3])

        spans = capture.spans()
        assert [span.name for span in spans] == [
            "orphan",
            "execute_tool later",
            "execute_tool grandchild",
            "chat child",
            "trialkit.trial agent #1",
            "trialkit.case agent",
            "trialkit.run recorded",
        ]
        assert spans[0].status.status_code == StatusCode.ERROR

    def test_ends_every_started_span_when_setting_the_status_fails_too_and_raises_the_first_error(
        self,
    ) -> None:
        capture = Capture()
        names = [
            "invoke_agent parent",
            "chat child",
            "trialkit.trial agent #1",
            "trialkit.case agent",
            "trialkit.run recorded",
        ]
        tracer = Forwarder(capture.tracer, fail_on="execute_tool grandchild", status_fails=names)
        reporter = otel_reporter(tracer=tracer.as_tracer())
        events = events_of("recorded-spans")
        for event in events[:3]:
            reporter.on_event(event)

        with pytest.raises(RuntimeError, match="the tracer is down"):
            reporter.on_event(events[3])

        # Every span ends, children first, although none of them takes a status.
        assert [span.name for span in capture.spans()] == [
            "chat child",
            "invoke_agent parent",
            "trialkit.trial agent #1",
            "trialkit.case agent",
            "trialkit.run recorded",
        ]
        # The run is forgotten: the next event of it starts no span.
        started = list(tracer.started)
        reporter.on_event(events[5])
        assert tracer.started == started

    @pytest.mark.parametrize(
        ("kind", "before", "names"),
        [
            ("run", 0, ["trialkit.run unfinished"]),
            ("case", 1, ["trialkit.case a", "trialkit.run unfinished"]),
            ("trial", 2, ["trialkit.trial a #1", "trialkit.case a", "trialkit.run unfinished"]),
        ],
    )
    def test_ends_a_span_that_fails_after_it_started_with_error_and_registers_nothing(
        self, monkeypatch: pytest.MonkeyPatch, kind: str, before: int, names: list[str]
    ) -> None:
        capture = Capture()
        reporter = otel_reporter(tracer=capture.tracer)
        events = events_of("unfinished")
        for event in events[:before]:
            reporter.on_event(event)

        def fail(span: Span, context: Context | None = None) -> Context:
            raise RuntimeError("the context failed")

        monkeypatch.setattr(trace, "set_span_in_context", fail)
        with pytest.raises(RuntimeError, match="the context failed"):
            reporter.on_event(events[before])

        spans = capture.spans()
        assert [span.name for span in spans] == names
        for span in spans:
            assert span.status.status_code == StatusCode.ERROR
        # The run is forgotten: the next event of it starts no span.
        reporter.on_event(events[3])
        assert len(capture.spans()) == len(names)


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

    def test_ignores_an_event_type_that_it_does_not_know_and_keeps_the_run_open(self) -> None:
        capture = Capture()
        reporter = otel_reporter(tracer=capture.tracer)
        events = events_of("pass")
        reporter.on_event(events[0])

        # A type that a later schema adds: only `RunCompleted` ends a run.
        reporter.on_event({**events[1], "type": "SomethingNew"})  # type: ignore[arg-type]
        for event in events[1:]:
            reporter.on_event(event)

        assert len(capture.spans()) == 7
