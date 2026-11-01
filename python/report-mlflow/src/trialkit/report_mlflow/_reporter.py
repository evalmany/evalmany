"""The reporter behind `mlflow_reporter` and `upload_jsonl`.

This is the Python twin of `reporter.ts` in `@trialkit/report-mlflow`.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import urllib.parse
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TypeGuard, cast

from trialkit.core import CaseResult, Event, Reporter, RunCompleted, RunStarted
from trialkit.core.util import describe_value, whole_number

from ._api import MlflowApi, Token
from ._http import Transport, urllib_transport
from ._mapping import (
    PendingAssessment,
    assessments_of,
    completion_tags,
    judge_of,
    judge_params,
    millis,
    run_metrics,
    run_params,
    run_tags,
)

# MLflow takes at most 100 tags when it creates a run. The others go in the first `log-batch`.
_CREATE_TAGS = 100
_DEFAULT_REQUEST_TIMEOUT_MS = 30_000
# The same upper limit as `trial_timeout_ms` of the runner, and as `requestTimeoutMs` in TypeScript.
_MAX_TIMEOUT_MS = 2**31 - 1


@dataclass(frozen=True, slots=True)
class _Settings:
    base: str
    token: Token | None
    transport: Transport
    run_name: str | None
    timeout_ms: int
    # Exactly one of the two is set.
    experiment_id: str | None
    experiment_name: str | None


@dataclass(slots=True)
class _RunState:
    """What the reporter keeps of one run until the run completes."""

    mlflow_run_id: str
    # Who made the assessment of an error: the library that ran the eval.
    source: str
    # The tags of the cases that started and have not completed.
    case_tags: dict[str, tuple[str, ...]] = field(default_factory=dict)
    cases: list[CaseResult] = field(default_factory=list)
    judges: dict[str, dict[str, str]] = field(default_factory=dict)
    assessments: list[PendingAssessment] = field(default_factory=list)


class MlflowReporter:
    """The reporter. Make one with `mlflow_reporter`; see there for what it does."""

    def __init__(
        self,
        settings: _Settings,
        on_run: Callable[[str, str], None] | None = None,
    ) -> None:
        self._settings = settings
        self._api = MlflowApi(
            settings.base, settings.token, settings.transport, settings.timeout_ms
        )
        # `on_run` gets the MLflow run id of each run that the reporter started, so that the
        # uploader can tell what it created.
        self._on_run = on_run
        self._runs: dict[str, _RunState] = {}
        # The experiment that has the name: kept once found. One lookup serves every run, also
        # runs that start at the same time. A lookup that failed is not kept.
        self._found: str | None = None
        self._lookup: asyncio.Task[str] | None = None

    async def on_event(self, event: Event) -> None:
        if event["type"] == "RunStarted":
            await self._start(event)
            return
        run = self._runs.get(event["runId"])
        if run is None:
            return
        if event["type"] == "RunCompleted":
            # Events that come after this one find no state, and do nothing.
            del self._runs[event["runId"]]
            await self._finish(run, event)
        elif event["type"] in ("CaseStarted", "TrialCompleted", "CaseCompleted"):
            await self._guarded(
                event["runId"], run.mlflow_run_id, event["time"], lambda: self._collect(run, event)
            )

    async def _experiment_id(self) -> str:
        settings = self._settings
        if settings.experiment_id is not None:
            return settings.experiment_id
        if self._found is not None:
            return self._found
        assert settings.experiment_name is not None
        loop = asyncio.get_running_loop()
        lookup = self._lookup
        # A lookup that belongs to another event loop (an earlier `asyncio.run`) is of no use.
        if lookup is None or lookup.get_loop() is not loop:
            lookup = loop.create_task(self._api.experiment_by_name(settings.experiment_name))
            lookup.add_done_callback(self._lookup_done)
            self._lookup = lookup
        # The runs wait for one task. When one of them is cancelled, the others still get the id.
        return await asyncio.shield(lookup)

    def _lookup_done(self, lookup: asyncio.Task[str]) -> None:
        if lookup.cancelled() or lookup.exception() is not None:
            if self._lookup is lookup:
                self._lookup = None
        else:
            self._found = lookup.result()

    async def _guarded(
        self,
        run_id: str,
        mlflow_run_id: str,
        time: str,
        work: Callable[[], Awaitable[None] | None],
    ) -> None:
        """Ends the run as failed and forgets it when `work` raises.

        So no run stays `RUNNING` for ever, and no state stays behind. The reporter gets no more
        events of a run after an error.
        """
        try:
            result = work()
            if inspect.isawaitable(result):
                await result
        except Exception:
            self._runs.pop(run_id, None)
            with contextlib.suppress(Exception):
                await self._api.update_run(mlflow_run_id, "FAILED", millis(time))
            raise

    async def _start(self, event: RunStarted) -> None:
        tags = run_tags(event)
        mlflow_run_id = await self._api.create_run(
            experiment_id=await self._experiment_id(),
            name=self._settings.run_name or f"{event['evalName']} {event['time']}",
            start_time=millis(event["time"]),
            tags=tags[:_CREATE_TAGS],
        )

        async def log_params() -> None:
            await self._api.log_batch(
                mlflow_run_id, params=run_params(event), tags=tags[_CREATE_TAGS:]
            )

        await self._guarded(event["runId"], mlflow_run_id, event["time"], log_params)
        library = event["library"]
        self._runs[event["runId"]] = _RunState(
            mlflow_run_id, source=f"{library['name']}@{library['version']}"
        )
        if self._on_run is not None:
            self._on_run(event["runId"], mlflow_run_id)

    def _collect(self, run: _RunState, event: Event) -> None:
        """Keeps what the run needs from an event. Sends nothing."""
        if event["type"] == "CaseStarted":
            run.case_tags[event["caseId"]] = tuple(event["tags"])
        elif event["type"] == "TrialCompleted":
            for score in event["scores"]:
                judge = judge_of(score)
                if judge is not None and score["name"] not in run.judges:
                    run.judges[score["name"]] = judge
            trace_id = event.get("traceId")
            if trace_id:
                run.assessments.extend(
                    assessments_of(event, trace_id, run.mlflow_run_id, run.source)
                )
        elif event["type"] == "CaseCompleted":
            run.cases.append(
                # The record has no trials: the rates read only the counts of the case.
                CaseResult(
                    case_id=event["caseId"],
                    tags=run.case_tags.pop(event["caseId"], ()),
                    outcome=event["outcome"],
                    trials=(),
                    passes=event["passes"],
                    failures=event["failures"],
                    errors=event.get("errors", 0),
                )
            )

    async def _finish(self, run: _RunState, event: RunCompleted) -> None:
        async def complete() -> None:
            await self._api.log_batch(
                run.mlflow_run_id,
                metrics=run_metrics(run.cases, event),
                params=judge_params(run.judges),
                tags=completion_tags(event),
            )
            await self._api.update_run(run.mlflow_run_id, "FINISHED", millis(event["time"]))

        await self._guarded(event["runId"], run.mlflow_run_id, event["time"], complete)
        # The assessments come last: the run is complete without them, and the tracing of the app
        # has had the whole run to send its traces. An error here leaves the run `FINISHED`.
        await self._api.create_assessments(run.assessments)


def create_reporter(
    who: str,
    *,
    host: str,
    token: Token | None,
    experiment_id: str | None,
    experiment_name: str | None,
    run_name: str | None,
    request_timeout_ms: int | None,
    transport: Transport | None,
    on_run: Callable[[str, str], None] | None = None,
) -> MlflowReporter:
    """The reporter behind `mlflow_reporter` and `upload_jsonl`. It checks the options.

    `who` is the name of the function that the caller used, for the messages.
    """
    settings = check_options(
        who,
        host=host,
        token=token,
        experiment_id=experiment_id,
        experiment_name=experiment_name,
        run_name=run_name,
        request_timeout_ms=request_timeout_ms,
        transport=transport,
    )
    return MlflowReporter(settings, on_run)


def mlflow_reporter(
    *,
    host: str,
    token: Token | None = None,
    experiment_id: str | None = None,
    experiment_name: str | None = None,
    run_name: str | None = None,
    request_timeout_ms: int | None = _DEFAULT_REQUEST_TIMEOUT_MS,
    transport: Transport | None = None,
) -> Reporter:
    """Sends each run to MLflow: a reporter for the `reporters` option of `run_eval`.

    A run with tags and params when it starts; the metrics, the final status and the assessments of
    the traced trials when it completes. The reporter keeps its state for each run, so one reporter
    can serve several runs, also at the same time. It uses only the standard library.

    Give exactly one of `experiment_id` and `experiment_name`. The options are checked when you
    call the function: a wrong option raises a `TypeError`, and a `request_timeout_ms` out of range
    raises a `ValueError`.

    - `host`: the URL of the tracking server or of the Databricks workspace, for example
      `http://localhost:5000` or `https://dbc-a1b2345c-d6e7.cloud.databricks.com`. It has no query
      and no fragment. It may have a path, for a server behind a proxy.
    - `token`: a string, or a function that returns one (it may be a coroutine function). The
      reporter sends it as `Authorization: Bearer <token>`, and calls a function before each
      request, so a token that expires can be renewed. Default: no `Authorization` header.
    - `experiment_id`: the id of an existing experiment.
    - `experiment_name`: the name of the experiment. The reporter uses the experiment that has the
      name, and creates it when there is none.
    - `run_name`: the name of each MLflow run. Default: `<eval name> <time>`, with the time of the
      start of the run.
    - `request_timeout_ms`: the time that one request may take, in milliseconds, from the call of
      the token function (or of the transport) to the end of the reply body: an integer from 1 to
      2147483647, or a whole number such as `60000.0`. A request that takes longer raises, like any
      request that fails. Default: 30000. `None` also means the default.
    - `transport`: the function that sends one request. It gets an `HttpRequest` and returns an
      `HttpResponse`, and it may be a coroutine function. Use it to add retries, a proxy, another
      header, or a fake in a test. Default: a function that uses `urllib.request`.
    """
    return create_reporter(
        "mlflow_reporter",
        host=host,
        token=token,
        experiment_id=experiment_id,
        experiment_name=experiment_name,
        run_name=run_name,
        request_timeout_ms=request_timeout_ms,
        transport=transport,
    )


def check_options(
    who: str,
    *,
    host: object,
    token: object,
    experiment_id: object,
    experiment_name: object,
    run_name: object,
    request_timeout_ms: object,
    transport: object,
) -> _Settings:
    """Checks the options when the reporter is made, so that a mistake never waits for a run."""
    if (experiment_id is None) == (experiment_name is None):
        raise TypeError(f"{who} needs exactly one of experiment_id or experiment_name")
    if experiment_id is None:
        name = _check_text(experiment_name, "experiment_name", who)
        identifier = None
    else:
        identifier = _check_text(experiment_id, "experiment_id", who)
        name = None
    if token is not None and not callable(token) and not _is_text(token):
        raise TypeError(
            f"{who}: token must be a non-empty string or a function, got {describe_value(token)}"
        )
    if transport is not None and not callable(transport):
        raise TypeError(f"{who}: transport must be a function, got {describe_value(transport)}")
    if request_timeout_ms is None:
        request_timeout_ms = _DEFAULT_REQUEST_TIMEOUT_MS
    timeout = whole_number(request_timeout_ms)
    if timeout is None or not 1 <= timeout <= _MAX_TIMEOUT_MS:
        raise ValueError(
            f"{who}: request_timeout_ms must be an integer from 1 to {_MAX_TIMEOUT_MS}, "
            f"got {describe_value(request_timeout_ms)}"
        )
    return _Settings(
        base=_check_host(host, who),
        token=cast("Token | None", token),
        transport=cast("Transport", transport) if transport is not None else urllib_transport,
        run_name=None if run_name is None else _check_text(run_name, "run_name", who),
        timeout_ms=timeout,
        experiment_id=identifier,
        experiment_name=name,
    )


def _is_text(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and value.strip() != ""


def _check_text(value: object, option: str, who: str) -> str:
    if _is_text(value):
        return value
    raise TypeError(f"{who}: {option} must be a non-empty string, got {describe_value(value)}")


def _check_host(host: object, who: str) -> str:
    """The server URL without the slashes at its end."""
    if _is_text(host) and _is_http_url(host.strip()):
        return host.strip().rstrip("/")
    raise TypeError(
        f"{who}: host must be the http(s) URL of the server, such as https://mlflow.example.com, "
        f"got {describe_value(host)}"
    )


def _is_http_url(text: str) -> bool:
    if any(char.isspace() for char in text):
        return False
    try:
        url = urllib.parse.urlsplit(text)
        # Reading the port checks it: a port that is no number, or too big, raises a `ValueError`.
        _ = url.port
    except ValueError:
        return False
    return (
        url.scheme in ("http", "https")
        and bool(url.hostname)
        and not url.query
        and not url.fragment
    )
