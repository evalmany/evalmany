"""The part of the MLflow REST API that the reporter uses, over a transport.

This is the Python twin of `client.ts` in `@trialkit/report-mlflow`.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import re
import urllib.parse
from collections.abc import Awaitable, Callable, Coroutine, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from types import UnionType
from typing import Any, Literal, NoReturn, TypeAlias, TypeVar

from trialkit.core import InfrastructureError
from trialkit.core.internal import call_in_thread
from trialkit.core.util import describe_value, error_message, is_plain_object

from ._http import HttpRequest, HttpResponse, Transport
from ._mapping import Entry, Metric, PendingAssessment

# A bearer token, or a function that returns one. The client calls the function for each request.
Token: TypeAlias = str | Callable[[], str | Awaitable[str]]

# What one `runs/log-batch` call takes:
# https://mlflow.org/docs/latest/api_reference/rest-api.html#log-batch
MAX_METRICS = 1000
MAX_PARAMS = 100
MAX_TAGS = 100
MAX_TOTAL = 1000

_REDACTED = "[redacted]"
# How many causes of an error that carried the token are copied with redacted messages.
_CAUSE_DEPTH = 3

_MAX_BODY_SHOWN = 300
# The characters that `encodeURIComponent` of JavaScript leaves as they are, besides letters,
# digits and `-_.~`, so that the URL is the same text in both languages.
_URL_SAFE = "!*'()"
_EXISTS = ("RESOURCE_ALREADY_EXISTS", "ALREADY_EXISTS")
# A version number: digits with no zero in front. The largest is the largest integer that a
# JavaScript number holds exactly, so that this package and the TypeScript one accept the same.
_VERSION = re.compile(r"[1-9][0-9]*")
MAX_VERSION = 2**53 - 1

_T = TypeVar("_T")


class _RequestExpired(Exception):
    """Only the request deadline expired, not a callback's own timeout."""


async def _within_deadline(work: Coroutine[Any, Any, _T], deadline: float) -> _T:
    loop = asyncio.get_running_loop()
    if loop.time() >= deadline:
        work.close()
        raise _RequestExpired
    task = asyncio.create_task(work)
    task.add_done_callback(lambda done: None if done.cancelled() else done.exception())
    try:
        done, _ = await asyncio.wait({task}, timeout=max(0, deadline - loop.time()))
        if not done or loop.time() >= deadline:
            raise _RequestExpired
        return task.result()
    finally:
        if not task.done():
            task.cancel()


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


def _json(body: Any) -> str:
    """The request encoder writes ASCII, including escaped Unicode and lone surrogates."""
    return json.dumps(body, allow_nan=False, separators=(",", ":"))


class EntryCursor:
    """A forward-only entry stream that retains its encoded boundary entry."""

    def __init__(self, values: Sequence[Entry | Metric]) -> None:
        self._values = values
        self._index = 0
        self._encoded: str | None = None

    @property
    def remaining(self) -> int:
        return len(self._values) - self._index

    def peek(self) -> str:
        if self._encoded is None:
            self._encoded = _json(self._values[self._index])
        return self._encoded

    @property
    def size(self) -> int:
        return len(self.peek())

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
        self, base: str, token: Token | None, transport: Transport, timeout_ms: int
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
        reply = await self._request("POST", path, _json({"name": name}).encode("ascii"))
        if reply.ok:
            return _required(_parse_reply("POST", path, reply), ("experiment_id",), f"POST {path}")
        # Another process can create the experiment between our lookup and our create. Databricks
        # may report this as ALREADY_EXISTS:
        # https://docs.databricks.com/api/experiments/v1/create-experiment
        if _error_code(reply.text) in _EXISTS:
            raced = await self._find_experiment(name)
            if raced is not None:
                return raced
        raise _failure("POST", path, reply)

    async def create_run(
        self, *, experiment_id: str, name: str, start_time: int, tags: EntryCursor
    ) -> str:
        """Create the run and leave tags that did not fit for initial log batches."""
        prefix = (
            _json({"experiment_id": experiment_id, "run_name": name, "start_time": start_time})[:-1]
            + ',"tags":['
        )
        size = len(prefix) + 2
        if size > 1_000_000:
            raise ValueError(
                f"mlflow: runs/create envelope requires {size} bytes, "
                "limit is 1000000; shorten run_name or experiment_id"
            )
        selected: list[str] = []
        while tags.remaining > 0 and len(selected) < MAX_TAGS:
            text = tags.peek()
            extra = tags.size + (1 if selected else 0)
            if size + extra > 1_000_000:
                break
            selected.append(text)
            tags.advance()
            size += extra
        reply, _ = await self._call(
            "POST",
            "/api/2.0/mlflow/runs/create",
            (prefix + ",".join(selected) + "]}").encode("ascii"),
        )
        return _required(reply, ("run", "info", "run_id"), "POST /api/2.0/mlflow/runs/create")

    async def log_batch(
        self,
        run_id: str,
        *,
        metrics: EntryCursor | None = None,
        params: EntryCursor | None = None,
        tags: EntryCursor | None = None,
    ) -> None:
        """Logs the metrics, params and tags in as many calls as the limits of MLflow need."""
        for body in batches(metrics, params, tags, run_id=run_id):
            await self._call("POST", "/api/2.0/mlflow/runs/log-batch", body)

    async def update_run(
        self, run_id: str, status: Literal["FINISHED", "FAILED"], end_time: int
    ) -> None:
        await self._send(
            "POST",
            "/api/2.0/mlflow/runs/update",
            {"run_id": run_id, "status": status, "end_time": end_time},
        )

    async def model_version(self, name: str, version: int) -> ModelVersion:
        """The version of a registered model that has this number.

        MLflow keeps a prompt as a registered model, so this reads a prompt too:
        https://mlflow.org/docs/latest/api_reference/rest-api.html#get-modelversion
        """
        path = f"/api/2.0/mlflow/model-versions/get?name={quote(name)}&version={version}"
        found, token = await self._call("GET", path)
        return _model_version(found, f"GET {path}", token, name, version)

    async def model_version_by_alias(self, name: str, alias: str) -> ModelVersion:
        """The version of a registered model that an alias points to:
        https://mlflow.org/docs/latest/api_reference/rest-api.html#get-model-version-by-alias
        """
        path = f"/api/2.0/mlflow/registered-models/alias?name={quote(name)}&alias={quote(alias)}"
        found, token = await self._call("GET", path)
        return _model_version(found, f"GET {path}", token, name)

    async def create_assessments(self, items: Sequence[PendingAssessment]) -> None:
        """Sends the assessments one after the other.

        When the server answers an assessment with an error (for example 404, because the trace
        belongs to another backend), the others still go out. When there is no answer (the server
        is not reachable, or the request timed out), the rest would wait as long, so the loop
        stops. At the end, one error says how many were not sent.
        """
        failures: list[Exception] = []
        unsent = 0
        for index, item in enumerate(items):
            path = f"/api/3.0/mlflow/traces/{quote(item.trace_id)}/assessments"
            try:
                reply = await self._request("POST", path, _json(item.body).encode("ascii"))
                if reply.ok:
                    # A reply that is no JSON is no answer of MLflow.
                    _parse_reply("POST", path, reply)
            except Exception as error:
                failures.append(error)
                unsent = len(items) - index - 1
                break
            if not reply.ok:
                failures.append(_failure("POST", path, reply))
        if not failures:
            return
        failed = len(failures) + unsent
        raise InfrastructureError(
            f"mlflow: {failed} of {len(items)} assessments were not sent. "
            f"The first error: {error_message(failures[0])}"
        ) from ExceptionGroup("assessments that were not sent", failures)

    async def _find_experiment(self, name: str) -> str | None:
        """The id of the active experiment with this name, or `None` when there is none."""
        path = f"/api/2.0/mlflow/experiments/get-by-name?experiment_name={quote(name)}"
        reply = await self._request("GET", path)
        if not reply.ok:
            if _error_code(reply.text) == "RESOURCE_DOES_NOT_EXIST":
                return None
            raise _failure("GET", path, reply)
        found = _parse_reply("GET", path, reply)
        # The endpoint also returns an experiment that was deleted, and a new run cannot go into it.
        if _pick(found, ("experiment", "lifecycle_stage")) == "deleted":
            raise RuntimeError(
                f"mlflow: experiment {describe_value(name)} is deleted; "
                "restore it or use another name"
            )
        return _required(found, ("experiment", "experiment_id"), f"GET {path}")

    async def _send(self, method: Literal["GET", "POST"], path: str, body: Any = None) -> Any:
        """Sends the request and returns the JSON of the reply. A status that is not 2xx raises."""
        return (
            await self._call(method, path, None if body is None else _json(body).encode("ascii"))
        )[0]

    async def _call(
        self, method: Literal["GET", "POST"], path: str, body: bytes | None = None
    ) -> tuple[Any, str | None]:
        """Like `_send`, and gives the token of the request too, for the errors that the caller
        makes from the reply.
        """
        reply = await self._request(method, path, body)
        if not reply.ok:
            raise _failure(method, path, reply)
        return _parse_reply(method, path, reply), reply.token

    async def _request(
        self, method: Literal["GET", "POST"], path: str, body: bytes | None = None
    ) -> _Reply:
        """Send prepared bytes and return the answer, with any status. No answer raises."""
        headers = {"accept": "application/json"}
        if body is not None:
            headers["content-type"] = "application/json"

        timeout = self._timeout_ms / 1000
        deadline = asyncio.get_running_loop().time() + timeout
        token: str | None = None
        try:
            # Each callback has an owned task: swallowing its cancellation cannot resume delivery.
            token = await _within_deadline(self._token_value(), deadline)
            if token is not None:
                headers["authorization"] = f"Bearer {token}"
            request = HttpRequest(method, self._base + path, headers, body, timeout)
            failure: tuple[str, BaseException] | None = None
            try:
                reply = await _within_deadline(self._response(request), deadline)
            except _RequestExpired:
                raise
            except Exception as error:
                # With a token, the cause is a redacted copy: the original can hold the token.
                cause = error if token is None else _redacted_cause(error, token)
                failure = (f"mlflow: {method} {path} failed: {error_message(cause)}", cause)
            if failure is not None:
                # Raise outside `except`, without exposing the original error through context.
                raise InfrastructureError(failure[0]) from failure[1]
        except _RequestExpired:
            raise InfrastructureError(
                f"mlflow: {method} {path} failed: no reply within {self._timeout_ms} ms"
            ) from None
        if not isinstance(reply, HttpResponse):
            raise TypeError(
                f"the transport returned {_redact(describe_value(reply), token)}, "
                "not an HttpResponse"
            )
        return _Reply(reply.status, reply.body.decode("utf-8", errors="replace"), token)

    async def _response(self, request: HttpRequest) -> Any:
        reply = await call_in_thread(lambda: self._transport(request))
        return await reply if inspect.isawaitable(reply) else reply

    async def _token_value(self) -> str | None:
        """The token of one request: the value of the function for this request, or the token."""
        token = self._token
        if token is None:
            return None
        if callable(token):
            # A function may block (it may fetch a new token), so it runs in a worker thread. A
            # coroutine function only makes its coroutine there, and the loop runs it.
            value: Any = await call_in_thread(token)
            if inspect.isawaitable(value):
                value = await value
        else:
            value = token
        if not isinstance(value, str) or value.strip() == "":
            raise TypeError(
                f"mlflow: the token must be a non-empty string, got {describe_kind(value)}"
            )
        return value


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
            extra = cursor.size + (len(kind) + 6 if not next_items else 1)
            if size + extra > 1_000_000:
                if total == 0:
                    raise ValueError(
                        f"mlflow: log-batch entry requires {size + extra} bytes, "
                        "limit is 1000000; shorten its value or run_id"
                    )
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
    flat = " ".join(reply.safe.split())
    shown = flat[:_MAX_BODY_SHOWN] + "…" if len(flat) > _MAX_BODY_SHOWN else flat
    return InfrastructureError(
        f"mlflow: {method} {path} returned {reply.status}: {shown or '(no body)'}"
    )


def _error_code(text: str) -> str | None:
    """The `error_code` of a JSON body, for example `RESOURCE_DOES_NOT_EXIST`, or `None`.

    Give it the body as the server sent it: the client decides from this code, and the token
    redacts only the text of an error.
    """
    # A body that is not JSON, for example the page of a proxy, has no error code.
    with contextlib.suppress(ValueError):
        code = _pick(json.loads(text, parse_constant=_reject_constant), ("error_code",))
        if isinstance(code, str):
            return code
    return None


def _reject_constant(value: str) -> NoReturn:
    raise ValueError(f"not a JSON number: {value}")


def _parse_reply(method: str, path: str, reply: _Reply) -> Any:
    if reply.text.strip() == "":
        return {}
    try:
        return json.loads(reply.text, parse_constant=_reject_constant)
    except ValueError:
        text = reply.safe
        shown = text[:_MAX_BODY_SHOWN] + "…" if len(text) > _MAX_BODY_SHOWN else text
        raise InfrastructureError(
            f"mlflow: {method} {path} replied with text that is not JSON: {shown}"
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


def _redacted_cause(value: BaseException, token: str, depth: int = 0) -> Exception:
    """Copy the root error and up to three cause links, with redacted messages.

    The original can hold the token in its message or its arguments, and a traceback prints the
    chain. The copy keeps what a reader needs: the texts.
    """
    copy = Exception(_redact(error_message(value), token))
    cause = value.__cause__ or value.__context__
    if depth < _CAUSE_DEPTH and cause is not None:
        copy.__cause__ = _redacted_cause(cause, token, depth + 1)
    return copy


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
