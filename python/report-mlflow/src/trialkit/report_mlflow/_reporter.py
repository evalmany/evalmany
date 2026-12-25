"""The reporter behind `mlflow_reporter` and `upload_jsonl`.

This is the Python twin of `reporter.ts` in `@trialkit/report-mlflow`.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from time import time_ns

from trialkit.core import Event, InfrastructureError, Reporter, RunCompleted, RunStarted
from trialkit.core.internal import retrieve_exception
from trialkit.core.util import error_message

from ._api import EntryCursor, MlflowApi, Token, batches, request_still_running
from ._connection import DEFAULT_REQUEST_TIMEOUT_MS, Connection, check_connection, check_text
from ._history import HistoryEnd, HistoryEvent, HistoryStart
from ._http import Transport
from ._mapping import (
    PendingAssessment,
    RateTally,
    assessments_of,
    completion_tags,
    judge_of,
    judge_params,
    millis,
    run_metrics,
    run_params,
    run_tags,
)


@dataclass(frozen=True, slots=True)
class _Settings:
    connection: Connection
    run_name: str | None
    # Exactly one of the two is set.
    experiment_id: str | None
    experiment_name: str | None


@dataclass(slots=True)
class _RunState:
    """What the reporter keeps of one run until the run completes."""

    # Who made the assessment of an error: the library that ran the eval.
    source: str
    start_time: int
    # Empty until create succeeds, and again after a terminal update is acknowledged.
    mlflow_run_id: str = ""
    warning_id: str | None = None
    # The MLflow run that `skip_existing` found for this run, as its id and the id to show (or
    # `None` when the id is not safe to show). That run gets no state in the reporter.
    existing: tuple[str, str | None] | None = None
    cleanup_started: bool = False
    warned: bool = False
    # The tags of the cases that started and have not completed.
    case_tags: dict[str, tuple[str, ...]] = field(default_factory=dict)
    rates: RateTally = field(default_factory=RateTally)
    judges: dict[str, dict[str, str]] = field(default_factory=dict)
    assessments: list[PendingAssessment] = field(default_factory=list)


class MlflowReporter:
    """The reporter. Make one with `mlflow_reporter`; see there for what it does."""

    def __init__(
        self,
        settings: _Settings,
        on_run: Callable[[str, str], None] | None = None,
        on_existing: Callable[[str, str | None], None] | None = None,
    ) -> None:
        self._settings = settings
        connection = settings.connection
        self._api = MlflowApi(
            connection.base, connection.token, connection.transport, connection.timeout_ms
        )
        # `on_run` gets the MLflow run id of each run that the reporter started, so that the
        # uploader can tell what it created.
        self._on_run = on_run
        # Giving `on_existing` turns on `skip_existing`: the reporter searches the experiment for
        # the run first, and calls it instead of creating a run when MLflow has it.
        self._on_existing = on_existing
        self._runs: dict[str, _RunState] = {}
        # The experiment that has the name: kept once found. One lookup serves every run, also
        # runs that start at the same time. A lookup that failed is not kept.
        self._found: str | None = None
        self._lookup: asyncio.Task[str] | None = None

    async def on_event(self, event: Event | HistoryEvent) -> None:
        caller = asyncio.current_task()
        assert caller is not None
        before = caller.cancelling()
        abandoned = False

        def stopped() -> bool:
            return abandoned or caller.cancelling() > before

        run_id = event["runId"]
        run = self._runs.get(run_id)
        work: asyncio.Task[None] | None = None
        try:
            if before:
                # A handled cancellation also counts; asyncio only delivers a pending one.
                await asyncio.sleep(0)
            if event["type"] == "RunStarted":
                library = event["library"]
                run = _RunState(
                    source=f"{library['name']}@{library['version']}",
                    start_time=millis(event["time"]),
                )
            if run is None:
                return
            if event["type"] == "RunCompleted":
                del self._runs[run_id]
            work = asyncio.create_task(self._deliver(run, event, stopped))
            work.add_done_callback(retrieve_exception)
            await asyncio.shield(work)
            if event["type"] == "RunStarted":
                # A run that MLflow already has gets no state: its later events do nothing.
                if run.existing is None:
                    self._runs[run_id] = run
                elif self._on_existing is not None:
                    self._on_existing(run_id, run.existing[1])
        except asyncio.CancelledError:
            abandoned = True
            if run is not None:
                self._forget(run_id, run)
                await self._drain(work, run, time_ns() // 1_000_000)
            raise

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

    def _forget(self, run_id: str, run: _RunState) -> None:
        if self._runs.get(run_id) is run:
            del self._runs[run_id]

    def _warn_running(self, run: _RunState) -> None:
        if run.mlflow_run_id and not run.warned:
            run.warned = True
            run_id = run.warning_id
            shown = f"run {run_id}" if run_id is not None else "a run with an unprintable ID"
            logging.getLogger(__name__).warning(
                "mlflow: %s may remain RUNNING; FAILED was not acknowledged", shown
            )

    @property
    def _cleanup_timeout_ms(self) -> int:
        return min(250, self._settings.connection.timeout_ms)

    async def _fail(self, run: _RunState, time: int | None = None) -> None:
        if not run.mlflow_run_id or run.cleanup_started:
            return
        run.cleanup_started = True
        end_time = time_ns() // 1_000_000 if time is None else time
        connection = self._settings.connection
        api = MlflowApi(
            connection.base, connection.token, connection.transport, self._cleanup_timeout_ms
        )
        try:
            await api.update_run(run.mlflow_run_id, "FAILED", max(end_time, run.start_time))
        except (Exception, asyncio.CancelledError):
            self._warn_running(run)
        else:
            run.mlflow_run_id = ""

    async def _drain(self, work: asyncio.Task[None] | None, run: _RunState, time: int) -> None:
        now = asyncio.get_running_loop().time
        deadline = now() + (self._settings.connection.timeout_ms + self._cleanup_timeout_ms) / 1000

        async def finish() -> None:
            if work is not None:
                await asyncio.wait({work})
            if now() < deadline:
                await self._fail(run, time)
            else:
                self._warn_running(run)

        closing = asyncio.create_task(finish())
        closing.add_done_callback(retrieve_exception)
        while not closing.done() and now() < deadline:
            try:
                await asyncio.wait({closing}, timeout=deadline - now())
            except asyncio.CancelledError:
                continue  # Repeated cancellation cannot interrupt the request or extend the wait.
        if not closing.done():
            self._warn_running(run)

    async def _deliver(
        self, run: _RunState, event: Event | HistoryEvent, stopped: Callable[[], bool]
    ) -> None:
        if stopped():
            return
        try:
            if event["type"] == "RunStarted":
                await self._start(run, event, stopped)
            elif event["type"] == "RunCompleted":
                await self._finish(run, event, stopped)
            else:
                self._collect(run, event)
        except Exception as error:
            self._forget(event["runId"], run)
            if request_still_running(error):
                # Do not overlap a terminal update with an exchange that may still be running.
                run.cleanup_started = True
                self._warn_running(run)
            elif not stopped():
                await self._fail(run)
            raise

    async def _start(
        self, run: _RunState, event: RunStarted | HistoryStart, stopped: Callable[[], bool]
    ) -> None:
        experiment_id = await self._experiment_id()
        if stopped():
            return
        if self._on_existing is not None:
            run.existing = await self._api.find_run(experiment_id, event["runId"])
            if run.existing is not None or stopped():
                return
        tags = EntryCursor(run_tags(event))
        params = EntryCursor(run_params(event))
        run.mlflow_run_id, run.warning_id = await self._api.create_run(
            experiment_id=experiment_id,
            name=self._settings.run_name or f"{event['evalName']} {event['time']}",
            start_time=run.start_time,
            tags=tags,
            params=params,
        )
        await self._log(
            batches(params=params, tags=tags, run_id=run.mlflow_run_id),
            stopped,
        )
        if not stopped() and self._on_run is not None:
            self._on_run(event["runId"], run.mlflow_run_id)

    async def _log(self, bodies: Iterable[bytes], stopped: Callable[[], bool]) -> None:
        for body in bodies:
            if stopped():
                return
            await self._api.log_batch(body)

    def _collect(self, run: _RunState, event: Event | HistoryEvent) -> None:
        """Keeps what the run needs from an event. Sends nothing."""
        if event["type"] == "CaseStarted":
            run.case_tags[event["caseId"]] = tuple(event["tags"])
        elif event["type"] == "TrialCompleted":
            for score in event["scores"]:
                judge = judge_of(score)
                if judge and score["name"] not in run.judges:
                    run.judges[score["name"]] = judge
            trace_id = event.get("traceId")
            if trace_id:
                run.assessments.extend(
                    assessments_of(event, trace_id, run.mlflow_run_id, run.source)
                )
        elif event["type"] == "CaseCompleted":
            run.rates.add(
                event["outcome"],
                int(event["passes"]),
                int(event["failures"]),
                run.case_tags.pop(event["caseId"], ()),
            )

    async def _finish(
        self, run: _RunState, event: RunCompleted | HistoryEnd, stopped: Callable[[], bool]
    ) -> None:
        await self._log(
            batches(
                metrics=EntryCursor(run_metrics(run.rates, event)),
                params=EntryCursor(judge_params(run.judges)),
                tags=EntryCursor(completion_tags(event)),
                run_id=run.mlflow_run_id,
            ),
            stopped,
        )
        if stopped():
            return
        await self._api.update_run(run.mlflow_run_id, "FINISHED", millis(event["time"]))
        run.mlflow_run_id = ""
        await self._assess(run.assessments, stopped)

    async def _assess(self, items: list[PendingAssessment], stopped: Callable[[], bool]) -> None:
        failures: list[Exception] = []
        unsent = 0
        for index, item in enumerate(items):
            if stopped():
                return
            try:
                failure = await self._api.create_assessment(item)
            except Exception as error:
                failures.append(error)
                unsent = len(items) - index - 1
                break
            if failure is not None:
                failures.append(failure)
        if failures:
            raise InfrastructureError(
                f"mlflow: {len(failures) + unsent} of {len(items)} assessments were not sent. "
                f"The first error: {error_message(failures[0])}"
            ) from ExceptionGroup("assessments that were not sent", failures)


def mlflow_reporter(  # noqa: PLR0913 - the options of the reporter: one keyword for each
    *,
    host: str,
    token: Token | None = None,
    experiment_id: str | None = None,
    experiment_name: str | None = None,
    run_name: str | None = None,
    request_timeout_ms: int | None = DEFAULT_REQUEST_TIMEOUT_MS,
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
      `http://localhost:5000` or `https://dbc-a1b2345c-d6e7.cloud.databricks.com`. It has no user
      name, no password, no query and no fragment. It may have a path, for a server behind a proxy.
      It is ASCII: write a host name in punycode and percent-encode a path.
    - `token`: a string, or a function that returns one or an awaitable producing one. The client
      calls the function before every request, on a worker thread if synchronous.
      Default: no `Authorization` header.
    - `experiment_id`: the id of an existing experiment.
    - `experiment_name`: the name of the experiment. The reporter uses the experiment that has the
      name, and creates it when there is none.
    - `run_name`: the name of each MLflow run. Default: `<eval name> <time>`, with the time of the
      start of the run.
    - `request_timeout_ms`: the budget for one request, including token lookup. An integer from
      1 to 2147483647, or a whole number such as `60000.0`. Default: 30000, also used for `None`.
      The transport gets the remaining seconds and is responsible for enforcing its timeout.
    - `transport`: sends one `HttpRequest` and returns an `HttpResponse` or an awaitable for one.
      Synchronous transports use the default executor, including `urllib.request`. The reporter
      awaits async transports and awaitables returned by synchronous transports on the event loop.
    """
    return MlflowReporter(
        check_options(
            "mlflow_reporter",
            host=host,
            token=token,
            experiment_id=experiment_id,
            experiment_name=experiment_name,
            run_name=run_name,
            request_timeout_ms=request_timeout_ms,
            transport=transport,
        )
    )


def check_options(  # noqa: PLR0913 - the options of `mlflow_reporter`: one keyword for each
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
        name = check_text(experiment_name, "experiment_name", who)
        identifier = None
    else:
        identifier = check_text(experiment_id, "experiment_id", who)
        name = None
    return _Settings(
        connection=check_connection(
            who,
            host=host,
            token=token,
            request_timeout_ms=request_timeout_ms,
            transport=transport,
        ),
        run_name=None if run_name is None else check_text(run_name, "run_name", who),
        experiment_id=identifier,
        experiment_name=name,
    )
