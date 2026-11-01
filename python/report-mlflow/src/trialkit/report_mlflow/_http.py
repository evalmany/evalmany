"""HTTP for the reporter: the request and reply types, the default transport, a worker thread."""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import inspect
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any, TypeAlias, TypeVar

_T = TypeVar("_T")

_CHUNK = 64 * 1024


@dataclass(frozen=True, slots=True)
class HttpRequest:
    """One HTTP request that the reporter sends. A transport gets it and returns a reply."""

    # `GET` or `POST`.
    method: str
    # The host of the reporter, the path of the MLflow endpoint and, for a `GET`, the query.
    url: str
    # The names are in lower case: `accept`, and `authorization` and `content-type` when they apply.
    headers: Mapping[str, str]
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


def urllib_transport(request: HttpRequest) -> HttpResponse:
    """The default transport: one request with `urllib.request`.

    It follows the proxy settings of the environment (`HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`)
    as `urllib` does. It returns the reply with any status, also one that is not 2xx. It raises
    for a request that gets no reply: no connection, a time out, or a reply that ends too early.
    It makes one connection for each request.
    """
    prepared = urllib.request.Request(
        request.url, data=request.body, headers=dict(request.headers), method=request.method
    )
    deadline = time.monotonic() + request.timeout
    opener = urllib.request.build_opener()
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
            return b"".join(chunks)
        chunks.append(chunk)


async def call_in_thread(function: Callable[[], _T]) -> _T:
    """Calls the function in a worker thread and waits for its result without blocking the loop.

    The thread is a daemon thread of its own, not one of the threads that `asyncio.to_thread`
    uses. A request that never ends (a transport that ignores its time limit) is not waited for
    at the end of the process: Python does not join a daemon thread when it exits. The function
    runs in a copy of the current context, so it sees the context variables of the caller.
    """
    loop = asyncio.get_running_loop()
    future: asyncio.Future[_T] = loop.create_future()
    context = contextvars.copy_context()

    # The waiting task may be gone (cancelled, for example by a time limit): the future is done.
    def set_result(result: _T) -> None:
        if not future.done():
            future.set_result(result)
        elif inspect.iscoroutine(result):
            # A coroutine that nobody awaits: close it, so that Python does not warn about it.
            result.close()

    def set_error(error: BaseException) -> None:
        if not future.done():
            future.set_exception(error)

    def work() -> None:
        try:
            result = context.run(function)
        except BaseException as error:
            _post(loop, set_error, error)
        else:
            _post(loop, set_result, result)

    threading.Thread(target=work, name="trialkit-mlflow", daemon=True).start()
    return await future


def _post(loop: asyncio.AbstractEventLoop, callback: Callable[[Any], None], argument: Any) -> None:
    # A closed loop raises: nobody waits for the result any more.
    with contextlib.suppress(RuntimeError):
        loop.call_soon_threadsafe(callback, argument)
