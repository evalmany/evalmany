"""One recording and replay engine for the two optional HTTPX adapters."""

from __future__ import annotations

import asyncio
import codecs
import inspect
import time
from collections import defaultdict, deque
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator, Sequence
from contextlib import aclosing, asynccontextmanager, closing, contextmanager
from dataclasses import dataclass
from datetime import timedelta
from functools import partial
from io import BytesIO
from itertools import chain
from os import PathLike
from types import ModuleType, TracebackType
from typing import Any, cast

from trialkit.core import InfrastructureError
from trialkit.core.util import describe_value

from ._close import FileClose
from ._errors import failure_diagnostic, misuse_error
from ._files import open_state
from ._json import dumps, utf8
from ._state import (
    ResponseKind,
    State,
    check_stream_bytes,
    json_response,
    response_kind,
)
from ._types import Cassette, CassetteRequest, CassetteResponse, _StreamResponse

Save = Callable[[Cassette], Awaitable[None] | None]
_Exit = tuple[type[BaseException] | None, BaseException | None, TracebackType | None]


def _response_kind(response: Any, method: str) -> tuple[ResponseKind, str] | None:
    if method == "HEAD":
        return None
    headers: list[tuple[bytes, bytes]] = response.headers.raw
    return response_kind(
        response.status_code,
        (value.decode("latin-1") for name, value in headers if name.lower() == b"content-type"),
    )


class ReplayStream:
    def __init__(self, chunks: list[str]) -> None:
        self.chunks = chunks

    def __iter__(self) -> Iterator[bytes]:
        return (utf8(chunk) for chunk in self.chunks)

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self.chunks:
            yield utf8(chunk)


class WireRemainder:
    """Return the consumed wire prefix, then the same iterator, without decoding again here."""

    def __init__(
        self, prefix: deque[bytes], source: Iterator[bytes] | AsyncIterator[bytes], stream: Any
    ) -> None:
        self.prefix = prefix
        self.source = source
        self.stream = stream

    def _take_prefix(self) -> Iterator[bytes]:
        while self.prefix:
            yield self.prefix.popleft()

    def __iter__(self) -> Iterator[bytes]:
        return chain(self._take_prefix(), cast(Iterator[bytes], self.source))

    async def __aiter__(self) -> AsyncIterator[bytes]:
        while self.prefix:
            yield self.prefix.popleft()
        async for chunk in cast(AsyncIterator[bytes], self.source):
            yield chunk

    def close(self) -> None:
        self.prefix.clear()
        with _closing(lambda: self.stream.close()):
            close = _iterator_close(self.source, self.stream, "close")
            if close is not None:
                close()

    async def aclose(self) -> None:
        self.prefix.clear()
        async with _aclosing(lambda: self.stream.aclose()):
            close = _iterator_close(self.source, self.stream, "aclose")
            if close is not None:
                await close()


def _iterator_close(source: object, stream: object, name: str) -> Any:
    return None if source is stream else getattr(source, name, None)


class _StopCapture(Exception):
    """The live caller now owns the rest of this response."""


@dataclass(slots=True)
class _Failure:
    message: str
    response_note: str | None = None
    shutdown_note: str | None = None


class _Body:
    def __init__(self, transport: Transport, kind: ResponseKind) -> None:
        self.transport = transport
        self.raw_size = 0
        self.wire: deque[bytes] = deque()
        self.buffer = BytesIO()
        self.kind = kind
        self.decoder = codecs.getincrementaldecoder("utf-8")("strict")
        self.chunks: list[str] = []
        self.failure: _Failure | None = None
        self.handed_off = False

    def _cap(self, size: int, *, raw: bool = False) -> None:
        try:
            check_stream_bytes(size, raw=raw)
        except InfrastructureError as error:
            self._discard("cannot capture response", error)
            raise _StopCapture from None

    def raw(self, chunk: bytes) -> bytes:
        self.raw_size += len(chunk)
        if chunk:
            self.wire.append(chunk)
        self._cap(self.raw_size, raw=True)
        return chunk

    def feed(self, chunk: bytes) -> None:
        self._cap(self.buffer.tell() + len(chunk))
        self._text(chunk)
        self.buffer.write(chunk)

    def cached(self, content: bytes, wire_size: int) -> bool:
        try:
            self._cap(wire_size, raw=True)
            self._cap(len(content))
            if self.kind == "stream":
                self._text(content)
        except _StopCapture:
            return False
        return True

    def _text(self, content: bytes) -> None:
        try:
            text = self.decoder.decode(content, final=False)
            if text and self.kind == "stream":
                self.chunks.append(text)
        except UnicodeError as error:
            self._discard("response is not UTF-8", error)
            raise _StopCapture from None

    def record(self, response: Any, content_type: str) -> CassetteResponse | None:
        try:
            self.decoder.decode(b"", final=True)
            if self.kind == "json":
                content: bytes = response.content
                if not content:
                    return None
                return json_response(response.status_code, content.decode("utf-8"))
        except UnicodeError as error:
            self._discard("response is not UTF-8", error)
            return None
        except ValueError as error:
            self._discard("invalid JSON response", error)
            return None
        return {
            "status": int.__int__(response.status_code),
            "headers": {"content-type": content_type},
            "chunks": self.chunks,
        }

    def complete(self, response: Any) -> None:
        # This is the cache set by both clients' read(). Reconstructing a response with
        # content= would decode these bytes again when Content-Encoding is retained.
        response._content = self.buffer.getvalue()
        self.buffer.close()
        self.wire.clear()
        response._num_bytes_downloaded = self.raw_size
        response.is_stream_consumed = True

    def _discard(self, action: str, cause: Exception) -> None:
        self.failure = self.transport._keep_failure(action, cause)
        self.buffer.close()
        self.chunks.clear()

    def close_failed(self, cleanup: Exception) -> None:
        if self.failure is not None:
            if self.failure.response_note is None:
                self.failure.response_note = f"upstream close failed: {failure_diagnostic(cleanup)}"
        else:
            self._discard("upstream close failed", cleanup)


def _note_close_failure(
    primary: BaseException | None, cleanup: BaseException, body: _Body | None
) -> bool:
    if primary is not None:
        if isinstance(primary, Exception) and not isinstance(cleanup, Exception):
            cleanup.add_note(f"earlier upstream failure: {failure_diagnostic(primary)}")
            return False
        if primary is not cleanup:
            primary.add_note(f"upstream close failed: {failure_diagnostic(cleanup)}")
        return True
    if body is not None and isinstance(cleanup, Exception):
        body.close_failed(cleanup)
        return True
    return False


@contextmanager
def _closing(close: Callable[[], None] | None, body: _Body | None = None) -> Iterator[None]:
    primary: BaseException | None = None
    try:
        yield
    except BaseException as error:
        primary = error
        raise
    finally:
        if close is not None and (body is None or not body.handed_off):
            try:
                close()
            except BaseException as cleanup:
                if not _note_close_failure(primary, cleanup, body):
                    raise


@asynccontextmanager
async def _aclosing(
    close: Callable[[], Awaitable[None]] | None, body: _Body | None = None
) -> AsyncIterator[None]:
    primary: BaseException | None = None
    try:
        yield
    except BaseException as error:
        primary = error
        raise
    finally:
        if close is not None and (body is None or not body.handed_off):
            try:
                await close()
            except BaseException as cleanup:
                if not _note_close_failure(primary, cleanup, body):
                    raise


def _set_elapsed(response: Any, started: float) -> None:
    try:
        _ = response.elapsed
    except RuntimeError:
        response.elapsed = timedelta(seconds=time.perf_counter() - started)


class LiveTransport:
    """Pass requests through without taking ownership of the upstream transport."""

    def __init__(self, inner: Any) -> None:
        self.inner = inner

    def handle_request(self, request: Any) -> Any:
        return self.inner.handle_request(request)

    async def handle_async_request(self, request: Any) -> Any:
        return await self.inner.handle_async_request(request)

    def enter(self) -> None:
        pass

    async def aenter(self) -> None:
        pass

    def close(self, context: _Exit | None = None) -> None:
        pass

    async def aclose(self, context: _Exit | None = None) -> None:
        pass


def cassette_native(  # noqa: PLR0913 - shared setup for both native HTTPX families
    client: ModuleType,
    streams: tuple[type[ReplayStream], type[WireRemainder]],
    *,
    asynchronous: bool,
    mode: str,
    path: str | PathLike[str],
    inner: object,
    match_headers: Sequence[str],
    redact_query: Sequence[str],
    redact_body: Sequence[str],
    hint: str | None,
) -> Transport | LiveTransport:
    who = "cassette_async_transport" if asynchronous else "cassette_transport"
    setup = open_state(
        path,
        mode,
        who,
        match_headers=match_headers,
        redact_query=redact_query,
        redact_body=redact_body,
        hint=hint,
    )
    base = client.AsyncBaseTransport if asynchronous else client.BaseTransport
    if mode == "record" and inner is None:
        upstream = client.AsyncHTTPTransport if asynchronous else client.HTTPTransport
        inner = upstream(trust_env=False)
    if (mode != "replay" or inner is not None) and not isinstance(inner, base):
        raise misuse_error(
            f"{who}: inner must be a {client.__name__}.{base.__name__}, got {describe_value(inner)}"
        )
    if setup is None:
        return LiveTransport(inner)
    target, state = setup
    if mode == "replay":
        return Transport(client, streams, state)
    close_file = FileClose(who, target, state.cassette)
    return Transport(client, streams, state, inner, close_file=close_file)


class Transport:
    """Shared byte-moving logic; the public adapters supply their own transport and stream bases."""

    def __init__(  # noqa: PLR0913 - shared native transport dependencies
        self,
        client: ModuleType,
        streams: tuple[type[ReplayStream], type[WireRemainder]],
        state: State,
        inner: Any = None,
        save: Save | None = None,
        *,
        close_file: FileClose | None = None,
    ) -> None:
        if state.recording and not isinstance(
            inner, client.BaseTransport | client.AsyncBaseTransport
        ):
            raise misuse_error(
                f"recording_transport: inner must be an {client.__name__} transport, "
                f"got {describe_value(inner)}"
            )
        if save is not None and not callable(save):
            raise misuse_error(
                f"recording_transport: save must be a function, got {describe_value(save)}"
            )
        self.client = client
        self.replay_stream, self.wire_stream = streams
        self.state = state
        self.request_header_names = {
            name.encode("ascii"): name for name in (*state.header_names, "content-type")
        }
        self.inner = inner
        self.save = save
        self._close_file = close_file
        # A completed upstream call must not look like a connection failure to the SDK.
        self.failure: _Failure | None = None

    def _keep_failure(
        self, action: str, error: BaseException, *, shutdown: bool = False
    ) -> _Failure | None:
        with self.state.lock:
            failure = self.failure
            primary = failure is None
            if failure is None:
                failure = _Failure(f"recording transport: {action}")
                self.failure = failure
            elif shutdown and failure.shutdown_note is None:
                failure.shutdown_note = ""
            else:
                return None
        # Formatting a caller exception can reenter the recorder. Reserve the diagnostic first.
        detail = failure_diagnostic(error)
        if primary:
            failure.message = f"{failure.message}: {detail}"
            return failure
        failure.shutdown_note = f"{action}: {detail}"
        return None

    def _check_failure(self) -> None:
        failure = self.failure
        if failure is not None:
            error = InfrastructureError(failure.message)
            for note in (failure.response_note, failure.shutdown_note):
                if note:
                    error.add_note(note)
            raise error from None

    def _save_sync(self) -> None:
        if self.failure is not None or self.save is None:
            return
        try:
            result = self.save(self.state.cassette)
            if inspect.isawaitable(result):
                if inspect.iscoroutine(result):
                    result.close()
                raise misuse_error(
                    "recording_transport: save must be synchronous for a synchronous call"
                )
        except Exception as error:
            self._keep_failure("cannot save cassette", error)

    async def _save_async(self) -> None:
        if self.failure is not None or self.save is None:
            return
        try:
            result = self.save(self.state.cassette)
            if inspect.isawaitable(result):
                await result
        except (Exception, asyncio.CancelledError) as error:
            self._keep_failure("cannot save cassette", error)
            if isinstance(error, asyncio.CancelledError):
                raise

    def _response(self, recorded: CassetteResponse) -> Any:
        if "chunks" in recorded:
            response = cast(_StreamResponse, recorded)
            stream = self.replay_stream(response["chunks"])
            return self.client.Response(
                int(response["status"]),
                headers=[
                    (name.encode("ascii"), value.encode("latin-1"))
                    for name, value in response["headers"].items()
                ],
                stream=stream,
            )
        return self.client.Response(
            int(recorded["status"]),
            content=utf8(dumps(recorded["body"])),
            headers={"content-type": "application/json"},
        )

    def _request(self, request: Any) -> tuple[CassetteRequest, str]:
        if self._close_file is not None:
            self._close_file.check_open()
        self._check_failure()
        try:
            content = request.content
        except self.client.RequestNotRead as error:
            raise misuse_error(
                "replay transport: cannot read an unbuffered request stream"
            ) from error
        values: defaultdict[str, list[str]] = defaultdict(list)
        for raw_name, raw_value in request.headers.raw:
            name = self.request_header_names.get(raw_name.lower())
            if name is not None:
                values[name].append(raw_value.decode("latin-1"))
        selected = {
            name: ", ".join(values[name]) for name in self.state.header_names if name in values
        }
        content_type = selected.get("content-type")
        if content_type is None and "content-type" in values:
            content_type = ", ".join(values["content-type"])
        return self.state.request(
            request.method, str(request.url), selected, content, content_type=content_type
        )

    def _check_unread(self, response: Any) -> None:
        if response.is_stream_consumed:
            raise self.client.StreamConsumed()
        if response.is_closed:
            raise self.client.StreamClosed()

    def _read_sync(
        self, response: Any, request: Any, body: _Body, content_type: str
    ) -> CassetteResponse | None:
        response.request = request
        with _closing(response.close, body):
            try:
                content = response.content
            except self.client.ResponseNotRead:
                content = None
            if content is None:
                self._check_unread(response)
                if not isinstance(response.stream, self.client.SyncByteStream):
                    raise misuse_error(
                        "recording_transport: upstream response stream is not synchronous"
                    )
                source: Iterator[bytes] = iter(response.stream)
                close = _iterator_close(source, response.stream, "close")
                with _closing(close, body):
                    # The decoder owns only the forwarding iterator, not the source.
                    decoded = self.client.Response(
                        200,
                        headers=response.headers,
                        content=(body.raw(chunk) for chunk in source),
                        request=request,
                    )
                    try:
                        with closing(decoded.iter_bytes()) as chunks:
                            for chunk in chunks:
                                body.feed(chunk)
                    except _StopCapture:
                        self._handoff(response, body, source)
                        return None
                    body.complete(response)
                    return body.record(response, content_type)
            if not body.cached(content, response.num_bytes_downloaded):
                return None
            return body.record(response, content_type)

    async def _read_async(
        self, response: Any, request: Any, body: _Body, content_type: str
    ) -> CassetteResponse | None:
        response.request = request
        async with _aclosing(response.aclose, body):
            try:
                content = response.content
            except self.client.ResponseNotRead:
                content = None
            if content is None:
                self._check_unread(response)
                if not isinstance(response.stream, self.client.AsyncByteStream):
                    raise misuse_error(
                        "recording_transport: upstream response stream is not asynchronous"
                    )
                source: AsyncIterator[bytes] = aiter(response.stream)
                close = _iterator_close(source, response.stream, "aclose")
                async with _aclosing(close, body):
                    decoded = self.client.Response(
                        200,
                        headers=response.headers,
                        content=(body.raw(chunk) async for chunk in source),
                        request=request,
                    )
                    try:
                        async with aclosing(decoded.aiter_bytes()) as chunks:
                            async for chunk in chunks:
                                body.feed(chunk)
                    except _StopCapture:
                        self._handoff(response, body, source)
                        return None
                    body.complete(response)
                    return body.record(response, content_type)
            if not body.cached(content, response.num_bytes_downloaded):
                return None
            return body.record(response, content_type)

    def _handoff(
        self, response: Any, body: _Body, source: Iterator[bytes] | AsyncIterator[bytes]
    ) -> None:
        response.stream = self.wire_stream(body.wire, source, response.stream)
        body.handed_off = True

    def _publish(self, value: CassetteRequest, key: str, recorded: CassetteResponse | None) -> bool:
        if self.failure is None and recorded is not None:
            self.state.add(value, key, recorded)
            return True
        return False

    def handle_request(self, request: Any) -> Any:
        value, key = self._request(request)
        selected = self.state.select(value, key)
        if selected is not None:
            return self._response(selected)
        if not isinstance(self.inner, self.client.BaseTransport):
            raise misuse_error(
                "recording_transport: inner must be a sync "
                f"{self.client.__name__} transport for Client"
            )
        started = time.perf_counter()
        response = self.inner.handle_request(request)
        eligible = _response_kind(response, value["method"])
        if eligible is None:
            return response
        kind, content_type = eligible
        body = _Body(self, kind)
        recorded = self._read_sync(response, request, body, content_type)
        if body.handed_off:
            return response
        _set_elapsed(response, started)
        if self._publish(value, key, recorded):
            self._save_sync()
        return response

    async def handle_async_request(self, request: Any) -> Any:
        value, key = self._request(request)
        selected = self.state.select(value, key)
        if selected is not None:
            return self._response(selected)
        if not isinstance(self.inner, self.client.AsyncBaseTransport):
            raise misuse_error(
                "recording_transport: inner must be an async "
                f"{self.client.__name__} transport for AsyncClient"
            )
        started = time.perf_counter()
        response = await self.inner.handle_async_request(request)
        eligible = _response_kind(response, value["method"])
        if eligible is None:
            return response
        kind, content_type = eligible
        body = _Body(self, kind)
        recorded = await self._read_async(response, request, body, content_type)
        if body.handed_off:
            return response
        _set_elapsed(response, started)
        if self._publish(value, key, recorded):
            await self._save_async()
        return response

    def enter(self) -> None:
        if self._close_file is not None:
            self._close_file.check_open()
        if isinstance(self.inner, self.client.BaseTransport):
            self.inner.__enter__()

    async def aenter(self) -> None:
        if self._close_file is not None:
            self._close_file.check_open()
        if isinstance(self.inner, self.client.AsyncBaseTransport):
            await self.inner.__aenter__()

    def _finish_close(self, active: BaseException | None, cleanup: BaseException | None) -> None:
        failure = self.failure
        if active is not None and not isinstance(active, Exception):
            if cleanup is not None and cleanup is not active:
                active.add_note(f"upstream transport close failed: {failure_diagnostic(cleanup)}")
            if failure is not None:
                active.add_note(failure.message)
            return
        if cleanup is not None:
            if not isinstance(cleanup, Exception):
                raise cleanup
            self._keep_failure("upstream transport close failed", cleanup, shutdown=True)
        self._check_failure()

    def close(self, context: _Exit | None = None) -> None:
        if self._close_file is None:
            self._close(context)
        else:
            self._close_file.close(partial(self._close, context), context[1] if context else None)

    def _close(self, context: _Exit | None) -> None:
        cleanup = None
        if isinstance(self.inner, self.client.BaseTransport):
            try:
                if context is None:
                    self.inner.close()
                else:
                    self.inner.__exit__(*context)
            except BaseException as error:
                cleanup = error
        self._finish_close(context[1] if context else None, cleanup)

    async def aclose(self, context: _Exit | None = None) -> None:
        if self._close_file is None:
            await self._aclose(context)
        else:
            await self._close_file.aclose(
                partial(self._aclose, context), context[1] if context else None
            )

    async def _aclose(self, context: _Exit | None) -> None:
        cleanup = None
        if isinstance(self.inner, self.client.AsyncBaseTransport):
            try:
                if context is None:
                    await self.inner.aclose()
                else:
                    await self.inner.__aexit__(*context)
            except BaseException as error:
                cleanup = error
        self._finish_close(context[1] if context else None, cleanup)
