"""The part of the MLflow REST API that the reporter uses, over a transport.

This is the Python twin of `client.ts` in `@evalmany/report-mlflow`.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import re
import urllib.error
import urllib.parse
from collections.abc import Awaitable, Callable, Coroutine, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from threading import Lock
from types import UnionType
from typing import Any, Generic, Literal, NoReturn, TypeAlias, TypeVar

from evalmany.core import InfrastructureError
from evalmany.core.internal import retrieve_exception, valid_json_syntax
from evalmany.core.util import describe_value, is_plain_object

from ._http import HttpRequest, HttpResponse, Transport, urllib_transport
from ._mapping import Entry, Metric, PendingAssessment

# A bearer token, or a function that returns one. The client calls the function for each request.
Token: TypeAlias = str | Callable[[], str | Awaitable[str]]

# What one `runs/log-batch` call takes:
# https://mlflow.org/docs/latest/api_reference/rest-api.html#log-batch
MAX_METRICS = 1000
MAX_PARAMS = 100
MAX_TAGS = 100
MAX_TOTAL = 1000
_MAX_REQUEST_BYTES = 1_000_000
_EMPTY_RUN_ENVELOPE_BYTES = len('{"run_id":""}')

_REDACTED = "[redacted]"

_MAX_BODY_SHOWN = 300
# How much of an error body the client reads to show it: the first 65,536 characters.
_MAX_BODY_READ = 65_536
# The characters that `encodeURIComponent` of JavaScript leaves as they are, besides letters,
# digits and `-_.~`, so that the URL is the same text in both languages.
_URL_SAFE = "!*'()"
_EXISTS = ("RESOURCE_ALREADY_EXISTS", "ALREADY_EXISTS")
# A version number: digits with no zero in front. The largest is the largest integer that a
# JavaScript number holds exactly, so that this package and the TypeScript one accept the same.
_VERSION = re.compile(r"[1-9][0-9]*")
MAX_VERSION = 2**53 - 1

_T = TypeVar("_T")

# asyncio only keeps weak references to tasks; keep abandoned exchanges alive until they settle.
_EXCHANGES: set[asyncio.Task[Any]] = set()


def _exchange_done(task: asyncio.Task[Any]) -> None:
    _EXCHANGES.discard(task)
    retrieve_exception(task)


def request_still_running(error: BaseException) -> bool:
    return getattr(error, "_mlflow_request_still_running", False) is True


class _RequestExpired(Exception):
    """The caller's deadline for the exchange expired."""


# Asyncio can include a finished Future's result in its debug log.
@dataclass(slots=True)
class _Returned(Generic[_T]):
    value: _T = field(repr=False)


@dataclass(slots=True)
class _Failed:
    error: BaseException = field(repr=False)


class _RequestBudget:
    def __init__(self, now: Callable[[], float], seconds: float) -> None:
        self._now = now
        self._deadline = now() + seconds
        self.lock = Lock()
        self._abandoned = False
        self._reply_ready = False

    def abandon(self) -> None:
        with self.lock:
            self._abandoned = True

    def _remaining(self) -> float:
        return 0.0 if self._abandoned else self._deadline - self._now()

    def remaining(self) -> float:
        with self.lock:
            return self._remaining()

    def wait_time(self) -> float | None:
        with self.lock:
            return None if self._reply_ready else self._remaining()

    def settle_reply(self) -> None:
        with self.lock:
            self._reply_ready = True

    def check(self, *, reply: bool = False) -> float:
        with self.lock:
            remaining = self._remaining()
            if remaining <= 0:
                raise _RequestExpired
            if reply:
                self._reply_ready = True
            return remaining


def _discard_awaitable(result: Awaitable[object], *, in_worker: bool = False) -> None:
    # Closing an abandoned callback or coroutine must not raise into the executor or the loop.
    with contextlib.suppress(BaseException):
        if isinstance(result, Coroutine):
            result.close()
        elif isinstance(result, asyncio.Future):
            if result.done():
                retrieve_exception(result)
            elif (loop := result.get_loop()).is_closed():
                return
            elif in_worker:
                loop.call_soon_threadsafe(_discard_awaitable, result)
            else:
                result.add_done_callback(retrieve_exception)


async def _from_worker(
    call: Callable[[], _T | Awaitable[_T]], budget: _RequestBudget, *, expect_reply: bool
) -> _Returned[_T | Awaitable[_T]] | _Failed:
    loop = asyncio.get_running_loop()
    handed_off: Awaitable[_T] | None = None
    cancelled = False

    def in_worker() -> _Returned[_T | Awaitable[_T]] | _Failed:
        nonlocal handed_off
        try:
            value = call()
            if not inspect.isawaitable(value):
                if expect_reply:
                    # Use the request's clock before the executor hands the reply to the loop.
                    budget.check(reply=True)
                return _Returned(value)
            with budget.lock:
                if not cancelled and not loop.is_closed():
                    handed_off = value
                    return _Returned(value)
            _discard_awaitable(value, in_worker=True)
        except BaseException as error:
            # Return an outcome, never an executor failure (which could hold credentials).
            if budget.remaining() > 0 and not loop.is_closed():
                return _Failed(error)
        return _Failed(_RequestExpired())

    try:
        return await asyncio.to_thread(in_worker)
    except asyncio.CancelledError:
        # Shutdown may drop a value already returned by the worker but not yet used by the loop.
        with budget.lock:
            cancelled = True
            pending = handed_off
        if pending is not None:
            _discard_awaitable(pending)
        raise


async def _invoke(
    call: Callable[[], _T | Awaitable[_T]],
    budget: _RequestBudget,
    on_error: Callable[[BaseException], InfrastructureError],
    *,
    asynchronous: bool,
    expect_reply: bool = False,
) -> _T:
    try:
        pending: Awaitable[_T] | None = None
        if not asynchronous:
            result = await _from_worker(call, budget, expect_reply=expect_reply)
            if isinstance(result, _Failed):
                raise result.error
            value = result.value
            if not inspect.isawaitable(value):
                if not expect_reply:
                    budget.check()
                return value
            pending = value

        started = False

        async def _await() -> _Returned[_T] | _Failed:
            nonlocal started
            started = True
            try:
                if pending is not None and budget.remaining() <= 0:
                    _discard_awaitable(pending)
                    raise _RequestExpired
                value = call() if pending is None else pending
                received = await value if inspect.isawaitable(value) else value
                budget.check(reply=expect_reply)
                return _Returned(received)
            except BaseException as error:
                # A task result, not an unhandled exception during loop shutdown.
                return _Failed(on_error(error))

        # A callback can cancel itself without suspending. Its task must settle before
        # the exchange advances to another callback.
        try:
            received = await asyncio.create_task(_await())
        finally:
            if not started and pending is not None:
                _discard_awaitable(pending)
        if not isinstance(received, _Failed):
            return received.value
        failure = received.error
    except BaseException as error:
        failure = on_error(error)
    raise failure from None


def _is_async(call: Callable[..., object]) -> bool:
    return inspect.iscoroutinefunction(call) or inspect.iscoroutinefunction(type(call).__call__)


def quote(text: str) -> str:
    """The text as one part of a URL: a path segment or the value of a query parameter."""
    return urllib.parse.quote(text, safe=_URL_SAFE)


# The kinds of value that have a name of their own. A `bool` comes first: it is an `int` too.
_KINDS: tuple[tuple[type | UnionType, str], ...] = (
    (bool, "a boolean"),
    (int | float, "a number"),
    (list | tuple, "an array"),
    (Mapping, "an object"),
)


def describe_kind(value: object) -> str:
    """What kind of value this is, in words: `a number`, `an object`, `null`.

    A message about a token or a host uses it in place of `describe_value`: the text of such a
    value can be a secret, and a log prints the message. A string is `a string`, or `a blank
    string` when it has no text but white space.
    """
    if value is None:
        return "null"
    if isinstance(value, str):
        return "a blank string" if value.strip() == "" else "a string"
    return next((words for kind, words in _KINDS if isinstance(value, kind)), "an object")


@dataclass(frozen=True, slots=True)
class ModelVersion:
    """A version of a registered model: the part of it that `load_prompt` needs."""

    # The version number, from 1.
    version: int
    # The tags of the version. A tag that has no value is not there.
    tags: Mapping[str, str]


@dataclass(frozen=True, slots=True)
class _Reply:
    """The answer of the server: its status and its body as text.

    `token` is the token of the request. A text that goes into an error is `safe`.
    """

    status: int
    text: str
    token: str | None = field(default=None, repr=False)

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300

    @property
    def safe(self) -> str:
        """The body without the token."""
        return _redact(self.text, self.token)


def _decoded_reply(response: Any, token: str | None) -> _Reply:
    if not isinstance(response, HttpResponse):
        raise TypeError(
            f"the transport returned {_redact(describe_value(response), token)}, "
            "not an HttpResponse"
        )
    return _Reply(response.status, response.body.decode("utf-8", errors="replace"), token)


def _json(body: Any) -> str:
    """The request encoder writes ASCII, including escaped Unicode and lone surrogates."""
    return json.dumps(body, allow_nan=False, separators=(",", ":"))


class EntryCursor:
    """A forward-only entry stream that retains its encoded boundary entry."""

    def __init__(self, values: Sequence[Entry | Metric]) -> None:
        self._values = values
        self._index = 0
        self._encoded: str | None = None
        self._prepared: dict[int, str] = {}

    @property
    def remaining(self) -> int:
        return len(self._values) - self._index

    def peek(self) -> str:
        if self._encoded is None:
            self._encoded = self._prepared.pop(self._index, None)
            if self._encoded is None:
                self._encoded = _json(self._values[self._index])
        return self._encoded

    @property
    def size(self) -> int:
        return len(self.peek())

    def prepare(self, kind: Literal["params", "tags"]) -> None:
        """Check entries that must fit a batch before the server assigns a run ID."""
        overhead = _EMPTY_RUN_ENVELOPE_BYTES + _first_entry_overhead(kind)
        for index in range(self._index, len(self._values)):
            if index == self._index and self._encoded is not None:
                _require_batch_entry_fits(overhead + len(self._encoded))
                continue
            text = _json(self._values[index])
            _require_batch_entry_fits(overhead + len(text))
            self._prepared[index] = text

    def advance(self) -> None:
        self._index += 1
        self._encoded = None


class MlflowApi:
    """Calls the MLflow REST API.

    A request that gets no answer, and an answer with a status that is not 2xx, raise an
    `InfrastructureError` with the method, the path, and the status and the start of the body.
    No error text holds the token of the request: it reads `[redacted]` there.
    """

    def __init__(
        self, base: str, token: Token | None, transport: Transport | None, timeout_ms: int
    ) -> None:
        self._base = base
        self._token = token
        self._transport = transport
        self._timeout_ms = timeout_ms

    async def experiment_by_name(self, name: str) -> str:
        """The id of the experiment with this name. Creates the experiment when there is none."""
        found = await self._find_experiment(name)
        if found is not None:
            return found
        path = "/api/2.0/mlflow/experiments/create"

        def created(reply: _Reply) -> str | tuple[bool, InfrastructureError]:
            if reply.ok:
                return _required(
                    _parse_reply("POST", path, reply), ("experiment_id",), f"POST {path}"
                )
            return _error_code(reply.text) in _EXISTS, _failure("POST", path, reply)

        result = await self._request(
            "POST", path, _json({"name": name}).encode("ascii"), read=created
        )
        if isinstance(result, str):
            return result
        exists, failure = result
        # Another process can create the experiment between our lookup and our create. Databricks
        # may report this as ALREADY_EXISTS:
        # https://docs.databricks.com/api/experiments/v1/create-experiment
        if exists:
            raced = await self._find_experiment(name)
            if raced is not None:
                return raced
        raise failure

    async def create_run(
        self,
        *,
        experiment_id: str,
        name: str,
        start_time: int,
        tags: EntryCursor,
        params: EntryCursor | None = None,
    ) -> tuple[str, str | None]:
        """Create the run and leave tags that did not fit for initial log batches."""
        prefix = (
            _json({"experiment_id": experiment_id, "run_name": name, "start_time": start_time})[:-1]
            + ',"tags":['
        )
        size = len(prefix) + 2
        if size > _MAX_REQUEST_BYTES:
            raise ValueError(
                f"mlflow: runs/create envelope requires {size} bytes, "
                "limit is 1000000; shorten run_name or experiment_id"
            )
        selected: list[str] = []
        while tags.remaining > 0 and len(selected) < MAX_TAGS:
            text = tags.peek()
            extra = tags.size + (1 if selected else 0)
            if size + extra > _MAX_REQUEST_BYTES:
                break
            selected.append(text)
            tags.advance()
            size += extra
        tags.prepare("tags")
        if params is not None:
            params.prepare("params")
        path = "/api/2.0/mlflow/runs/create"

        def run_id(reply: _Reply) -> tuple[str, str | None]:
            if not reply.ok:
                raise _failure("POST", path, reply)
            value = _required(
                _parse_reply("POST", path, reply), ("run", "info", "run_id"), f"POST {path}"
            )
            return value, _printable_id(value, reply.token)

        return await self._request(
            "POST",
            path,
            (prefix + ",".join(selected) + "]}").encode("ascii"),
            read=run_id,
        )

    async def find_run(
        self, experiment_id: str, evalmany_run_id: str
    ) -> tuple[str, str | None] | None:
        """The run in this experiment that has this `evalmany.run_id` tag, or `None`.

        The result is the run id and the same id when it is safe to show (else `None`). With several
        matches, the run that started first. Only active runs count. The reply must agree with the
        search: a run of another experiment or with another tag value is an error, not a match.
        https://mlflow.org/docs/latest/api_reference/rest-api.html#search-runs
        """
        path = "/api/2.0/mlflow/runs/search"
        call = f"POST {path}"
        body = _json(
            {
                "experiment_ids": [experiment_id],
                "filter": f"tags.`evalmany.run_id` = '{_filter_text(evalmany_run_id)}'",
                "run_view_type": "ACTIVE_ONLY",
                "max_results": 1,
                "order_by": ["attributes.start_time ASC"],
            }
        ).encode("ascii")

        def hit(reply: _Reply) -> tuple[str, str | None] | None:
            found = _success("POST", path, reply, blank_reply=False)
            if not is_plain_object(found):
                raise InfrastructureError(f"mlflow: the reply of {call} is not a JSON object")
            # The server leaves out an empty list.
            if "runs" not in found or found["runs"] == []:
                return None
            if not isinstance(found["runs"], list):
                raise InfrastructureError(
                    f'mlflow: the reply of {call} has "runs" that is not a list'
                )
            first = found["runs"][0]
            run_id = _required(first, ("info", "run_id"), call)
            contradiction = _search_contradiction(first, experiment_id, evalmany_run_id)
            if contradiction is not None:
                raise InfrastructureError(
                    f"mlflow: the reply of {call} has a run that does not match the search: "
                    f"{contradiction}; check the server"
                )
            return run_id, _printable_id(run_id, reply.token)

        return await self._request("POST", path, body, read=hit)

    async def log_batch(self, body: bytes) -> None:
        await self._call("POST", "/api/2.0/mlflow/runs/log-batch", body)

    async def update_run(
        self,
        run_id: str,
        status: Literal["FINISHED", "FAILED"],
        end_time: int,
    ) -> None:
        await self._call(
            "POST",
            "/api/2.0/mlflow/runs/update",
            _json({"run_id": run_id, "status": status, "end_time": end_time}).encode("ascii"),
        )

    async def model_version(self, name: str, version: int) -> ModelVersion:
        """The version of a registered model that has this number.

        MLflow keeps a prompt as a registered model, so this reads a prompt too:
        https://mlflow.org/docs/latest/api_reference/rest-api.html#get-modelversion
        """
        path = f"/api/2.0/mlflow/model-versions/get?name={quote(name)}&version={version}"
        return await self._read_model_version(path, name, version)

    async def model_version_by_alias(self, name: str, alias: str) -> ModelVersion:
        """The version of a registered model that an alias points to:
        https://mlflow.org/docs/latest/api_reference/rest-api.html#get-model-version-by-alias
        """
        path = f"/api/2.0/mlflow/registered-models/alias?name={quote(name)}&alias={quote(alias)}"
        return await self._read_model_version(path, name)

    async def _read_model_version(
        self, path: str, name: str, version: int | None = None
    ) -> ModelVersion:
        return await self._request(
            "GET",
            path,
            read=lambda reply: _model_version(
                _success("GET", path, reply), f"GET {path}", reply.token, name, version
            ),
        )

    async def create_assessment(self, item: PendingAssessment) -> InfrastructureError | None:
        path = f"/api/3.0/mlflow/traces/{quote(item.trace_id)}/assessments"

        def read(reply: _Reply) -> InfrastructureError | None:
            if not reply.ok:
                return _failure("POST", path, reply)
            _parse_reply("POST", path, reply)
            return None

        return await self._request("POST", path, _json(item.body).encode("ascii"), read=read)

    async def _find_experiment(self, name: str) -> str | None:
        """The id of the active experiment with this name, or `None` when there is none."""
        path = f"/api/2.0/mlflow/experiments/get-by-name?experiment_name={quote(name)}"

        def read(reply: _Reply) -> str | None:
            if not reply.ok:
                if _error_code(reply.text) == "RESOURCE_DOES_NOT_EXIST":
                    return None
                raise _failure("GET", path, reply)
            found = _parse_reply("GET", path, reply)
            # A deleted experiment cannot receive new runs.
            if _pick(found, ("experiment", "lifecycle_stage")) == "deleted":
                raise RuntimeError(
                    f"mlflow: experiment {describe_value(name)} is deleted; "
                    "restore it or use another name"
                )
            return _required(found, ("experiment", "experiment_id"), f"GET {path}")

        return await self._request("GET", path, read=read)

    async def _call(self, method: Literal["GET", "POST"], path: str, body: bytes) -> Any:
        return await self._request(
            method, path, body, read=lambda reply: _success(method, path, reply)
        )

    async def _request(
        self,
        method: Literal["GET", "POST"],
        path: str,
        body: bytes | None = None,
        *,
        read: Callable[[_Reply], _T],
    ) -> _T:
        loop = asyncio.get_running_loop()
        budget = _RequestBudget(loop.time, self._timeout_ms / 1000)

        async def exchange() -> _Returned[_T] | _Failed:
            try:
                return _Returned(await self._exchange(method, path, body, read=read, budget=budget))
            except BaseException as error:
                # The owner task returns an outcome even if shutdown cancels the callback.
                error.__traceback__ = error.__context__ = None
                return _Failed(error)

        work = loop.create_task(exchange())
        _EXCHANGES.add(work)
        work.add_done_callback(_exchange_done)

        try:
            while not work.done():
                # A timely reply leaves only local handoff and parsing, with no transport wait.
                remaining = budget.wait_time()
                if remaining is not None and remaining <= 0:
                    break
                # Asyncio's timer can fire up to one clock tick before its deadline.
                await asyncio.wait({work}, timeout=remaining)
            running = not work.done()
            description = f"{method} {path}"
            error: BaseException
            if running:
                error = self._callback_failure(description, budget, _RequestExpired())
                error.__dict__["_mlflow_request_still_running"] = True
            elif work.cancelled():
                error = self._callback_failure(description, budget, None)
            else:
                result = work.result()
                if not isinstance(result, _Failed):
                    return result.value
                error = result.error
                if isinstance(error, _RequestExpired):
                    error = self._callback_failure(description, budget, error)
        finally:
            budget.abandon()
            # Neither a timeout nor caller cancellation retains the authenticated exchange.
            del work
        try:
            raise error from None
        finally:
            # Python can implicitly chain an exception that the caller is already handling.
            error.__context__ = None

    def _callback_failure(
        self,
        description: str,
        budget: _RequestBudget,
        error: BaseException | None,
        *,
        token_lookup: bool = False,
    ) -> InfrastructureError:
        remaining = budget.wait_time()
        if (
            isinstance(error, _RequestExpired)
            or (remaining is not None and remaining <= 0)
            or (
                error is not None
                and not token_lookup
                and _timed_out(error, default=self._transport is None)
            )
        ):
            detail = f"no reply within {self._timeout_ms} ms"
        elif error is None:
            detail = "exchange cancelled"
        elif token_lookup:
            detail = "token provider failed"
        else:
            budget.settle_reply()
            detail = "transport failed"
        return InfrastructureError(f"mlflow: {description} failed: {detail}")

    async def _exchange(
        self,
        method: Literal["GET", "POST"],
        path: str,
        body: bytes | None,
        *,
        read: Callable[[_Reply], _T],
        budget: _RequestBudget,
    ) -> _T:
        description = f"{method} {path}"
        token = await self._token_value(description, budget)

        headers = {"accept": "application/json"}
        if body is not None:
            headers["content-type"] = "application/json"
        transport = urllib_transport if self._transport is None else self._transport

        def send() -> HttpResponse | Awaitable[HttpResponse]:
            remaining = budget.check()
            if token is not None:
                headers["authorization"] = f"Bearer {token}"
            return transport(HttpRequest(method, self._base + path, headers, body, remaining))

        response: HttpResponse | None = None
        try:
            response = await _invoke(
                send,
                budget,
                lambda error: self._callback_failure(description, budget, error),
                asynchronous=_is_async(transport),
                expect_reply=True,
            )
            return read(_decoded_reply(response, token))
        finally:
            headers.pop("authorization", None)
            response = token = None

    async def _token_value(self, description: str, budget: _RequestBudget) -> str | None:
        value = self._token
        if value is None:
            return None
        if callable(value):
            provider = value

            def lookup() -> str | Awaitable[str]:
                budget.check()
                return provider()

            value = await _invoke(
                lookup,
                budget,
                lambda error: self._callback_failure(description, budget, error, token_lookup=True),
                asynchronous=_is_async(provider),
            )
        if not isinstance(value, str) or value.strip() == "":
            raise TypeError(
                f"mlflow: the token must be a non-empty string, got {describe_kind(value)}"
            )
        return value


def _timed_out(error: BaseException, *, default: bool) -> bool:
    return default and (
        isinstance(error, TimeoutError)
        or (isinstance(error, urllib.error.URLError) and isinstance(error.reason, TimeoutError))
    )


def _first_entry_overhead(kind: str) -> int:
    """The comma, quoted property name, colon and two array brackets."""
    return len(kind) + len(',"":[]')


def _require_batch_entry_fits(size: int) -> None:
    if size > _MAX_REQUEST_BYTES:
        raise ValueError(
            f"mlflow: log-batch entry requires {size} bytes, "
            "limit is 1000000; shorten its value or run_id"
        )


def batches(
    metrics: EntryCursor | None = None,
    params: EntryCursor | None = None,
    tags: EntryCursor | None = None,
    *,
    run_id: str,
) -> Iterator[bytes]:
    """Emit bounded encoded requests, retaining only the next batch and boundary entries."""
    envelope = _json({"run_id": run_id})
    prefix = envelope[:-1]
    envelope_bytes = len(envelope)
    size = 0
    total = 0

    def take(kind: str, cursor: EntryCursor | None, limit: int) -> list[str]:
        nonlocal size, total
        next_items: list[str] = []
        if cursor is None:
            return next_items
        while cursor.remaining > 0 and len(next_items) < limit and total < MAX_TOTAL:
            text = cursor.peek()
            extra = cursor.size + (_first_entry_overhead(kind) if not next_items else 1)
            if size + extra > _MAX_REQUEST_BYTES:
                if total == 0:
                    _require_batch_entry_fits(size + extra)
                break
            next_items.append(text)
            cursor.advance()
            size += extra
            total += 1
        return next_items

    while (
        (metrics is not None and metrics.remaining > 0)
        or (params is not None and params.remaining > 0)
        or (tags is not None and tags.remaining > 0)
    ):
        size, total = envelope_bytes, 0
        next_params = take("params", params, MAX_PARAMS)
        next_tags = take("tags", tags, MAX_TAGS)
        next_metrics = take("metrics", metrics, MAX_METRICS)
        parts = [prefix]
        for kind, values in (
            ("metrics", next_metrics),
            ("params", next_params),
            ("tags", next_tags),
        ):
            if values:
                parts.append(f',"{kind}":[' + ",".join(values) + "]")
        parts.append("}")
        yield "".join(parts).encode("ascii")


def _failure(method: str, path: str, reply: _Reply) -> InfrastructureError:
    shown = _shown_body(reply)
    return InfrastructureError(
        f"mlflow: {method} {path} returned {reply.status}: {shown or '(no body)'}"
    )


def _shown_body(reply: _Reply) -> str:
    """The start of an error body that is safe to show: at most 300 characters of the first 65,536,
    with the token redacted.

    Each UTF-8 byte can become three percent-encoded characters, each with a six-character
    JSON escape.
    """
    cut = len(reply.text) > _MAX_BODY_READ
    safe = _redact(reply.text[:_MAX_BODY_READ], reply.token)
    if cut and reply.token is not None:
        tail = 18 * len(reply.token.encode("utf-8", errors="surrogatepass"))
        safe = safe[: max(0, len(safe) - tail)]
    flat = " ".join(safe.split())
    return flat[:_MAX_BODY_SHOWN] + "…" if cut or len(flat) > _MAX_BODY_SHOWN else flat


def _error_code(text: str) -> str | None:
    """The `error_code` of a JSON body, for example `RESOURCE_DOES_NOT_EXIST`, or `None`.

    Give it the body as the server sent it: the client decides from this code, and the token
    redacts only the text of an error.
    """
    with contextlib.suppress(ValueError):
        code = _pick(_decode_reply_json(text), ("error_code",))
        if isinstance(code, str):
            return code
    return None


def _reject_constant(value: str) -> NoReturn:
    raise ValueError(f"not a JSON number: {value}")


def _decode_reply_json(text: str) -> Any:
    """Decode strict JSON, or give the reason the HTTP body cannot be decoded."""
    try:
        return json.loads(text, parse_constant=_reject_constant)
    except RecursionError:
        if valid_json_syntax(text):
            raise ValueError("reply exceeds the JSON decoder's nesting limit") from None
    except ValueError:
        pass
    raise ValueError("replied with text that is not JSON")


def _success(method: str, path: str, reply: _Reply, *, blank_reply: bool = True) -> Any:
    if not reply.ok:
        raise _failure(method, path, reply)
    return _parse_reply(method, path, reply, blank_reply=blank_reply)


def _parse_reply(method: str, path: str, reply: _Reply, *, blank_reply: bool = True) -> Any:
    if blank_reply and reply.text.strip() == "":
        return {}
    try:
        return _decode_reply_json(reply.text)
    except ValueError as error:
        raise InfrastructureError(
            f"mlflow: {method} {path} {error}: {_shown_body(reply)}"
        ) from None


def _token_pattern(token: str) -> str:
    """Match literal and percent-encoded characters without decoding unrelated text."""
    parts: list[str] = []
    for character in token:
        encoded = "".join(
            "%" + re.sub(r"[a-f]", lambda match: f"[{match[0]}{match[0].upper()}]", f"{byte:02x}")
            for byte in character.encode("utf-8", errors="surrogatepass")
        )
        space = r"|\+" if character == " " else ""
        parts.append(f"(?:{encoded}|{re.escape(character)}{space})")
    return "".join(parts)


def _redact(text: str, token: str | None) -> str:
    """Redact plain text and decoded JSON strings before clipping.

    Scan string literals, not the document, so malformed bodies and JSON in causes work too.
    """
    if token is None:
        return text
    trimmed = token.strip()
    pattern = _token_pattern(token)
    secret = re.compile(pattern if token == trimmed else pattern + "|" + _token_pattern(trimmed))

    def redact_string(match: re.Match[str]) -> str:
        quoted, end = match[0], match[1]
        closed = end == '"'
        try:
            decoded = json.loads(quoted if closed else quoted + '"')
        except ValueError:
            # An invalid escape must not hide a valid escaped credential elsewhere in the string.
            decoded = re.sub(
                r'\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})',
                lambda escape: str(json.loads('"' + escape[0] + '"')),
                quoted[1:-1] if closed else quoted[1:],
            )
        redacted = secret.sub(_REDACTED, decoded)
        if decoded == redacted:
            return quoted
        encoded = json.dumps(redacted, ensure_ascii=True)
        return encoded if closed else encoded[:-1]

    safe = re.sub(r'"(?:[^"\\]|\\[\s\S])*("|\\?$)', redact_string, text)
    return secret.sub(_REDACTED, safe)


_UNSEARCHABLE = re.compile(r"['\\\x00-\x1f\x7f]")


def _filter_text(run_id: str) -> str:
    """The run id as the text of a filter string.

    MLflow documents no escape for a quote, a backslash or a control character there, so a run id
    with one cannot be searched.
    """
    if _UNSEARCHABLE.search(run_id):
        raise ValueError(
            f"mlflow: skip_existing cannot search for the run id {describe_value(run_id)}: a run "
            "id with a quote, a backslash or a control character does not fit an MLflow filter; "
            "upload without skip_existing"
        )
    return run_id


def _printable_id(run_id: str, token: str | None) -> str | None:
    """The id of a run that the server returned, when it is safe to show: the id is no token."""
    printable = re.fullmatch(r"[A-Za-z0-9_-]{1,64}", run_id) and (
        token is None or token.strip() not in run_id
    )
    return run_id if printable else None


def _search_contradiction(hit: Any, experiment_id: str, evalmany_run_id: str) -> str | None:
    """What a search hit says that the search did not ask for, or `None` when it agrees."""
    if _pick(hit, ("info", "experiment_id")) != experiment_id:
        return "its experiment is not the one searched"
    lifecycle = _pick(hit, ("info", "lifecycle_stage"))
    if lifecycle is not None and lifecycle != "active":
        return "it is not an active run"
    tags = _pick(hit, ("data", "tags"))
    if not isinstance(tags, list):
        return "it lists no tags"
    values = [
        _pick(entry, ("value",)) for entry in tags if _pick(entry, ("key",)) == "evalmany.run_id"
    ]
    # A server that lists a tag twice must agree with itself.
    if values and all(value == evalmany_run_id for value in values):
        return None
    return "its evalmany.run_id tag differs"


def _pick(reply: Any, path: Sequence[str]) -> Any:
    """The value at the path in a JSON reply, or `None`."""
    value = reply
    for key in path:
        value = value.get(key) if is_plain_object(value) else None
    return value


def _required(reply: Any, path: Sequence[str], call: str) -> str:
    """The string at the path in a reply. Raises when the reply has none."""
    value = _pick(reply, path)
    if isinstance(value, str) and value != "":
        return value
    raise InfrastructureError(f'mlflow: the reply of {call} has no "{".".join(path)}"')


def _model_version(
    reply: Any, call: str, token: str | None, name: str, requested_version: int | None = None
) -> ModelVersion:
    """The number and the tags of the `model_version` in a reply. Raises without a valid number."""
    text = _required(reply, ("model_version", "version"), call)
    if _VERSION.fullmatch(text) is None or int(text) > MAX_VERSION:
        # The version is text of the server, so it goes through `_redact` before it is cut.
        raise InfrastructureError(
            f"mlflow: the reply of {call} has the version {describe_value(_redact(text, token))}, "
            "which is no version number"
        )
    model = _pick(reply, ("model_version",))
    if is_plain_object(model) and "name" in model and model["name"] != name:
        actual = model["name"]
        shown = (
            describe_value(_redact(actual, token))
            if isinstance(actual, str)
            else describe_kind(actual)
        )
        raise InfrastructureError(
            f"mlflow: the reply of {call} returned model_version.name {shown}, "
            f"expected {describe_value(name)}; check the server or name"
        )
    if requested_version is not None and int(text) != requested_version:
        raise InfrastructureError(
            f"mlflow: the reply of {call} returned model_version.version {int(text)}, "
            f"expected {requested_version}; check the server or version"
        )
    listed = _pick(reply, ("model_version", "tags"))
    tags: dict[str, str] = {}
    for tag in listed if isinstance(listed, list) else ():
        if (
            is_plain_object(tag)
            and isinstance(tag.get("key"), str)
            and isinstance(tag.get("value"), str)
        ):
            tags[tag["key"]] = tag["value"]
    return ModelVersion(int(text), tags)
