"""HTTP for the reporter: the request and reply types, and the default transport."""

from __future__ import annotations

import time
import urllib.error
import urllib.request
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from http.client import IncompleteRead
from typing import IO, Any, TypeAlias

_CHUNK = 64 * 1024


@dataclass(frozen=True, slots=True)
class HttpRequest:
    """One HTTP request that the reporter sends. A transport gets it and returns a reply."""

    # `GET` or `POST`.
    method: str
    # The host of the reporter, the path of the MLflow endpoint and, for a `GET`, the query.
    url: str
    # The names are in lower case: `accept`, and `authorization` and `content-type` when they apply.
    # `repr` leaves the headers out, because `authorization` has the token.
    headers: Mapping[str, str] = field(repr=False)
    # The JSON text as UTF-8 bytes for a `POST`, and `None` for a `GET`.
    body: bytes | None
    # The time that the reply may take, in seconds: `request_timeout_ms` of the reporter divided by
    # 1000. Stop the request when it passes. The reporter does not wait longer, but it cannot stop
    # your function.
    timeout: float


@dataclass(frozen=True, slots=True)
class HttpResponse:
    """The reply to a request: the status and the whole body."""

    status: int
    body: bytes = b""


# A function from a request to a reply. It may be a plain function or a coroutine function. The
# reporter calls a plain function in a worker thread, so that a slow request does not block the
# event loop.
Transport: TypeAlias = Callable[[HttpRequest], HttpResponse | Awaitable[HttpResponse]]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Follows no redirect. A 3xx reply comes back as the reply. A followed redirect would send the
    `Authorization` header, with the token, to the host of the `Location` header."""

    def redirect_request(  # noqa: PLR0913 - the signature of `urllib.request.HTTPRedirectHandler`
        self,
        req: urllib.request.Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
        return None


def urllib_transport(request: HttpRequest) -> HttpResponse:
    """The default transport: one request with `urllib.request`.

    It follows the proxy settings of the environment (`HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`)
    as `urllib` does. It returns the reply with any status, also one that is not 2xx. It raises
    for a request that gets no reply: no connection, a time out, or a reply that ends too early.
    It makes one connection for each request.
    It follows no redirect: a 3xx reply is returned as it is, so the token is not sent on.
    """
    prepared = urllib.request.Request(
        request.url, data=request.body, headers=dict(request.headers), method=request.method
    )
    deadline = time.monotonic() + request.timeout
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(prepared, timeout=request.timeout) as reply:
            return HttpResponse(reply.status, _read(reply, deadline, request.timeout))
    except urllib.error.HTTPError as error:
        with error:
            return HttpResponse(error.code, _read(error, deadline, request.timeout))


def _read(reply: Any, deadline: float, timeout: float) -> bytes:
    """The whole body. The limit holds for the body too: a server that sends it one byte at a time
    does not keep the request alive for ever."""
    chunks: list[bytes] = []
    while True:
        if time.monotonic() > deadline:
            raise TimeoutError(f"no reply within {round(timeout * 1000)} ms")
        chunk: bytes = reply.read(_CHUNK)
        if not chunk:
            remaining = getattr(reply, "length", None)
            if isinstance(remaining, int) and remaining > 0:
                raise IncompleteRead(b"".join(chunks), remaining)
            return b"".join(chunks)
        chunks.append(chunk)
