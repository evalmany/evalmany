"""The HTTP transport that the model clients share.

It sends one buffered request with the rules that `openai_model` always had. It follows no redirect,
one deadline covers all attempts, and a connection error or a transient HTTP status is retried
twice, as the OpenAI SDK does by default. An HTTP error that it gives up on becomes an
`InfrastructureError` that carries the type and the message of the provider.
"""

from __future__ import annotations

import asyncio
import contextlib
import http.client
import inspect
import io
import json
import math
import random
import ssl
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC
from email.utils import parsedate_to_datetime
from functools import partial
from typing import Any
from urllib.parse import urlsplit

from evalmany.core import InfrastructureError
from evalmany.core.internal import call_in_thread, redact_diagnostic, redact_error
from evalmany.core.util import describe_value, error_message

from ._reply import cancellation_baseline, check_cancelled, loads_strict, wire_int
from ._text import escape_surrogates
from .http import HttpRequest, HttpResponse, HttpTransport, _NoRedirect, _read_error_body


@dataclass(slots=True)
class _Exchange:
    # The worker sets this last, once the terminal reply or failure is ready.
    finished_at: float | None = None
    reply: Any = None
    failure: Exception | None = None


@dataclass(frozen=True, slots=True)
class Transport:
    """Where a client sends its requests, and how long it waits for an answer."""

    # The id of the client. It starts the message of each error that the transport makes.
    id: str
    url: str
    # The headers hold the API key, so `repr` leaves them out.
    headers: Mapping[str, str] = field(repr=False)
    # Seconds for all attempts and the delays between them.
    timeout: float
    inner: HttpTransport | None = field(default=None, repr=False)
    max_reply_bytes: int | None = None
    # The key that the headers carry. Every diagnostic is redacted with it.
    api_key: str = field(default="", repr=False)
    base_url: str = field(kw_only=True, repr=False)

    async def post(self, body: Mapping[str, Any] | bytes) -> Any:
        """Send JSON or an encoded body and return the JSON of the reply.

        An error that leaves this method has no spelling of the key in its message or its causes.
        """
        try:
            reply = await self._send(body)
        except InfrastructureError as error:
            failure = redact_error(error, self.api_key)
            if failure is error:
                raise
        else:
            _redact_reply_errors(reply, self.api_key)
            return reply
        # Outside the handler, so the original is not the context of the copy.
        raise failure

    async def _send(self, body: Mapping[str, Any] | bytes) -> Any:
        before = await cancellation_baseline()
        cancelled = threading.Event()
        state = _Exchange()
        deadline = time.monotonic() + self.timeout
        try:
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(
                    self._request(body, cancelled, state, deadline), timeout=self.timeout
                )
            check_cancelled(before)
            finished_at = state.finished_at
            failure = state.failure
            if isinstance(failure, urllib.error.HTTPError):
                rejection = _rejection(
                    self.id, failure, self.base_url, state.reply if finished_at is not None else b""
                )
                rejection.__cause__ = failure
                failure = rejection
            if finished_at is not None and finished_at < deadline:
                if failure is None:
                    return state.reply
                if isinstance(failure, InfrastructureError):
                    raise failure
                raise InfrastructureError(f"{self.id}: {error_message(failure)}") from failure
            if failure is None:
                failure = TimeoutError("model request timed out")
            raise InfrastructureError(
                f"{self.id}: no reply in {describe_value(self.timeout * 1000)} ms"
            ) from failure
        finally:
            cancelled.set()

    async def _request(
        self,
        body: Mapping[str, Any] | bytes,
        cancelled: threading.Event,
        state: _Exchange,
        deadline: float,
    ) -> None:
        for attempt in range(3):
            if time.monotonic() >= deadline:
                break
            delay = await call_in_thread(
                partial(self._attempt, body, cancelled, state, deadline, attempt)
            )
            if delay is None:
                return
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            await asyncio.sleep(min(delay, remaining))

    def _attempt(
        self,
        body: Mapping[str, Any] | bytes,
        cancelled: threading.Event,
        state: _Exchange,
        deadline: float,
        attempt: int,
    ) -> float | None:
        reply = None
        failure: Exception | None = None
        try:
            reply = self._post(body, cancelled, deadline)
        except (OSError, http.client.HTTPException, InfrastructureError) as error:
            failure = error
        finished_at = time.monotonic()
        if finished_at >= deadline and (failure is None or isinstance(failure, TimeoutError)):
            return None
        state.failure = failure
        if isinstance(failure, urllib.error.HTTPError):
            with failure:
                if attempt < 2 and _retryable(failure):
                    return _retry_delay(failure, attempt)
                reply = _read_error_body(failure)
            finished_at = time.monotonic()
        elif isinstance(failure, OSError) and attempt < 2 and _retryable(failure):
            return _retry_delay(failure, attempt)
        state.reply = reply
        state.finished_at = finished_at
        return None

    def _post(
        self, body: Mapping[str, Any] | bytes, cancelled: threading.Event, deadline: float
    ) -> Any:
        outgoing = (
            body
            if isinstance(body, bytes)
            else escape_surrogates(json.dumps(body, ensure_ascii=False)).encode("utf-8")
        )
        request = urllib.request.Request(
            self.url,
            data=outgoing,
            headers=dict(self.headers),
            method="POST",
        )
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("model request timed out")
        if cancelled.is_set():
            raise InterruptedError("model request cancelled")
        if self.inner is not None:
            return self._json(self._custom(outgoing, remaining))
        opener = urllib.request.build_opener(_NoRedirect)
        with opener.open(request, timeout=remaining) as response:
            chunks: list[bytes] = []
            size = 0
            limit = self.max_reply_bytes
            while True:
                if cancelled.is_set():
                    raise InterruptedError("model request cancelled")
                if time.monotonic() > deadline:
                    raise TimeoutError("model request timed out")
                read_size = 64 * 1024 if limit is None else min(64 * 1024, limit + 1 - size)
                chunk = response.read(read_size)
                if not chunk:
                    break
                size += len(chunk)
                self._check_reply_size(size)
                chunks.append(chunk)
            # A sized read can return EOF before the declared Content-Length is met.
            if isinstance(response, http.client.HTTPResponse) and response.length:
                raise http.client.IncompleteRead(b"".join(chunks), response.length)
        return self._json(b"".join(chunks))

    def _check_reply_size(self, size: int) -> None:
        if self.max_reply_bytes is not None and size > self.max_reply_bytes:
            raise InfrastructureError(f"{self.id}: the reply exceeds {self.max_reply_bytes} bytes")

    def _json(self, content: bytes) -> Any:
        self._check_reply_size(len(content))
        try:
            # Integers read as in ECMAScript: a huge one is a double and can overflow to `inf`.
            return loads_strict(content.decode("utf-8-sig"), parse_int=wire_int)
        except (ValueError, RecursionError) as error:
            raise InfrastructureError(f"{self.id}: the reply is not JSON") from error

    def _custom(self, body: bytes, timeout: float) -> bytes:
        if self.inner is None:
            raise RuntimeError("custom transport is not configured")
        try:
            response = self.inner(HttpRequest("POST", self.url, self.headers, body, timeout))
            if not isinstance(response, HttpResponse):
                if inspect.iscoroutine(response):
                    response.close()
                raise TypeError("transport must return HttpResponse")
            if (
                isinstance(response.status, bool)
                or not isinstance(response.status, int)
                or not 100 <= response.status <= 599
                or not isinstance(response.body, bytes)
            ):
                raise TypeError("transport must return an integer HTTP status and bytes")
            if not 200 <= response.status <= 299:
                headers = http.client.HTTPMessage()
                for name, value in response.headers.items():
                    headers[name] = value
                raise urllib.error.HTTPError(
                    self.url,
                    response.status,
                    http.client.responses.get(response.status, "HTTP error"),
                    headers,
                    io.BytesIO(response.body),
                )
        except InfrastructureError:
            raise
        except OSError:
            raise
        except Exception as error:
            raise InfrastructureError(f"{self.id}: transport: {error_message(error)}") from error
        return response.body


def check_transport(who: str, transport: HttpTransport | None) -> None:
    if transport is not None and (
        not callable(transport)
        or inspect.iscoroutinefunction(transport)
        or inspect.iscoroutinefunction(type(transport).__call__)
    ):
        raise TypeError(
            f"{who}: transport must be a synchronous function, got {describe_value(transport)}"
        )


def _redact_reply_errors(reply: Any, api_key: str) -> None:
    """Hides the key in the provider error objects of a reply. Chat and Responses read them."""
    if not isinstance(reply, dict):
        return
    choices = reply.get("choices")
    first = choices[0] if isinstance(choices, list) and choices else None
    for holder in (reply.get("error"), first.get("error") if isinstance(first, dict) else None):
        if isinstance(holder, dict):
            for field_name in ("type", "code", "message"):
                value = holder.get(field_name)
                if isinstance(value, str):
                    holder[field_name] = redact_diagnostic(value, api_key)


def _root_path(path: str) -> bool:
    # Work backward: each ".." removes an earlier segment, including an empty one.
    pops = 0
    for segment in reversed(path.removeprefix("/").split("/")):
        dot = segment.replace("%2E", ".").replace("%2e", ".")
        if dot == "..":
            pops += 1
        elif dot != ".":
            if pops:
                pops -= 1
            elif segment:
                return False
    return True


def _rejection(
    id: str, error: urllib.error.HTTPError, base_url: str, body: bytes = b""
) -> InfrastructureError:
    """The error for an HTTP response that the transport gives up on.

    The message is `<id>: HTTP <status> <type>: <message>`, for example
    `openai:gpt-5: HTTP 429 rate_limit_error: Rate limit reached`. OpenAI and Anthropic send the
    type and the message in the `error` object of the body. Without a type, the reason phrase of
    the status stands in, and without a message the text ends after it.
    """
    detail = _error_detail(body) if body else {}
    kind, message = detail.get("type"), detail.get("message")
    label = kind if isinstance(kind, str) and kind else str(error.reason)
    text = f"{id}: HTTP {error.code} {label}".rstrip()
    if isinstance(message, str) and message:
        text += f": {message}"
    if error.code == 404 and _root_path(urlsplit(base_url).path):
        text += " Check the API base URL: your provider may require a version path such as /v1."
    return InfrastructureError(text)


def _error_detail(body: bytes) -> Mapping[str, Any]:
    """The `error` object of an error body, or an empty one when the body has none."""
    try:
        data = json.loads(body)
    except (ValueError, RecursionError):
        return {}
    detail = data.get("error") if isinstance(data, dict) else None
    return detail if isinstance(detail, dict) else {}


def _retryable(error: OSError) -> bool:
    if isinstance(error, urllib.error.HTTPError):
        hint = error.headers.get("x-should-retry", "").lower()
        if hint == "false":
            return False
        return hint == "true" or error.code in (408, 409, 429) or error.code >= 500
    reason = error.reason if isinstance(error, urllib.error.URLError) else error
    return not isinstance(
        reason, PermissionError | FileNotFoundError | ssl.SSLCertVerificationError
    )


def _retry_delay(error: OSError, attempt: int) -> float:
    if isinstance(error, urllib.error.HTTPError):
        milliseconds = error.headers.get("retry-after-ms")
        seconds = error.headers.get("Retry-After")
        delay = _retry_after(milliseconds, seconds)
        if delay is not None and math.isfinite(delay) and 0 < delay <= 60:
            return delay
    return min(0.5 * math.pow(2, attempt), 8) * (1 - 0.25 * random.random())


def _retry_after(milliseconds: str | None, seconds: str | None) -> float | None:
    if milliseconds is not None:
        with contextlib.suppress(ValueError):
            value = float(milliseconds) / 1000
            if math.isfinite(value) and value > 0:
                return value
    if seconds is None:
        return None
    try:
        return float(seconds)
    except ValueError:
        try:
            date = parsedate_to_datetime(seconds)
            if date.tzinfo is None:
                date = date.replace(tzinfo=UTC)
            return date.timestamp() - time.time()
        except (ValueError, TypeError, OverflowError):
            return None
