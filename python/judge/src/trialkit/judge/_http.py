"""The HTTP transport that the model clients share.

It sends one JSON request with the rules that `openai_model` always had. It follows no redirect,
one deadline covers all attempts, and a connection error or a transient HTTP status is retried
twice, as the OpenAI SDK does by default. An HTTP error that it gives up on becomes an
`InfrastructureError` that carries the type and the message of the provider.
"""

from __future__ import annotations

import asyncio
import contextlib
import http.client
import json
import math
import random
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC
from email.utils import parsedate_to_datetime
from typing import IO, Any

from trialkit.core import InfrastructureError
from trialkit.core.internal import call_in_thread
from trialkit.core.util import describe_value, error_message

from ._text import escape_surrogates

# The reason of an HTTP error is at the start of its body, so the transport reads no more than this.
_MAX_ERROR_BODY = 64 * 1024


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(  # noqa: PLR0913 - urllib sets this signature
        self,
        req: urllib.request.Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
        return None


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

    async def post(self, body: Mapping[str, Any]) -> Any:
        """Sends `body` as JSON and returns the JSON of the reply."""
        cancelled = threading.Event()
        failures: list[OSError] = []
        try:
            return await asyncio.wait_for(
                self._request(body, cancelled, failures), timeout=self.timeout
            )
        except TimeoutError as error:
            cause = failures[-1] if failures else error
            raise InfrastructureError(
                f"{self.id}: no reply in {describe_value(self.timeout * 1000)} ms"
            ) from cause
        finally:
            cancelled.set()

    async def _request(
        self, body: Mapping[str, Any], cancelled: threading.Event, failures: list[OSError]
    ) -> Any:
        attempt = 0
        while True:
            try:
                return await call_in_thread(lambda: self._post(body, cancelled))
            except OSError as error:
                if not isinstance(error, urllib.error.HTTPError):
                    failures.append(error)
                if attempt >= 2 or cancelled.is_set() or not _retryable(error):
                    if isinstance(error, urllib.error.HTTPError):
                        raise await _rejection(self.id, error) from error
                    if isinstance(error, TimeoutError):
                        raise
                    raise InfrastructureError(f"{self.id}: {error_message(error)}") from error
                delay = _retry_delay(error, attempt)
                if isinstance(error, urllib.error.HTTPError):
                    error.close()
                await asyncio.sleep(delay)
                attempt += 1

    def _post(self, body: Mapping[str, Any], cancelled: threading.Event) -> Any:
        request = urllib.request.Request(
            self.url,
            data=escape_surrogates(json.dumps(body, ensure_ascii=False)).encode("utf-8"),
            headers=dict(self.headers),
            method="POST",
        )
        opener = urllib.request.build_opener(_NoRedirect)
        deadline = time.monotonic() + self.timeout
        if cancelled.is_set():
            raise InterruptedError("model request cancelled")
        with opener.open(request, timeout=self.timeout) as response:
            chunks: list[bytes] = []
            while True:
                if cancelled.is_set():
                    raise InterruptedError("model request cancelled")
                if time.monotonic() > deadline:
                    raise TimeoutError("model request timed out")
                chunk = response.read(64 * 1024)
                if not chunk:
                    break
                chunks.append(chunk)
        try:
            return json.loads(b"".join(chunks))
        except (ValueError, RecursionError) as error:
            raise InfrastructureError(f"{self.id}: the reply is not JSON") from error


async def _rejection(id: str, error: urllib.error.HTTPError) -> InfrastructureError:
    """The error for an HTTP response that the transport gives up on.

    The message is `<id>: HTTP <status> <type>: <message>`, for example
    `openai:gpt-5: HTTP 429 rate_limit_error: Rate limit reached`. OpenAI and Anthropic send the
    type and the message in the `error` object of the body. Without a type, the reason phrase of
    the status stands in, and without a message the text ends after it.
    """
    body = await call_in_thread(lambda: _error_body(error))
    detail = _error_detail(body)
    kind, message = detail.get("type"), detail.get("message")
    label = kind if isinstance(kind, str) and kind else str(error.reason)
    text = f"{id}: HTTP {error.code} {label}".rstrip()
    if isinstance(message, str) and message:
        text += f": {message}"
    return InfrastructureError(text)


def _error_body(error: urllib.error.HTTPError) -> bytes:
    # The status is the reason that matters: a body that cannot be read leaves it alone.
    try:
        return error.read(_MAX_ERROR_BODY)
    except (OSError, http.client.HTTPException):
        return b""
    finally:
        error.close()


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
        hint = error.headers.get("x-should-retry")
        if hint == "false":
            return False
        return hint == "true" or error.code in (408, 409, 429) or error.code >= 500
    return True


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
            if math.isfinite(value):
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
