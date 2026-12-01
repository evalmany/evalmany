"""One recording and replay engine for the two optional HTTPX adapters."""

from __future__ import annotations

import asyncio
import codecs
import contextvars
import inspect
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from threading import Event, Lock, Thread
from types import ModuleType
from typing import Any, cast

from trialkit.core import InfrastructureError
from trialkit.core.util import describe_value, error_message

from ._json import dumps, utf8
from ._state import (
    MAX_DRAIN_SECONDS,
    STREAM_TYPES,
    State,
    check_stream_bytes,
    json_response,
    media_type,
    recordable,
)
from ._types import Cassette, CassetteRequest, CassetteResponse, _StreamResponse

Save = Callable[[Cassette], Awaitable[None] | None]
_CLOSE_GRACE_SECONDS = 0.25


class ReplayStream:
    def __init__(self, chunks: list[str]) -> None:
        self.chunks = chunks

    def __iter__(self) -> Iterator[bytes]:
        return (utf8(chunk) for chunk in self.chunks)

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self.chunks:
            yield utf8(chunk)


def _consume_cleanup(task: asyncio.Future[Any]) -> None:
    if not task.cancelled():
        task.exception()


class RecordingStream:
    def __init__(
        self,
        response: Any,
        add: Callable[[CassetteResponse], None],
        save: Callable[[], Awaitable[None] | None],
        client: ModuleType,
        timeout: float | None,
    ) -> None:
        self.response = response
        self.add = add
        self.client = client
        self.save = save
        self.drain_seconds = (
            min(MAX_DRAIN_SECONDS, timeout) if timeout is not None else MAX_DRAIN_SECONDS
        )
        self.decoder = codecs.getincrementaldecoder("utf-8")("strict")
        self.chunks: list[str] = []
        self.encoded: list[bytes] | None = (
            [] if response.headers.get("content-encoding", "identity") != "identity" else None
        )
        self.size = 0
        self.finished = False
        self.failed = False
        self.sync_source: Iterator[bytes] | None = None
        self.async_source: AsyncIterator[bytes] | None = None
        self.pending_read: asyncio.Future[bytes] | None = None

    def _chunk(self, content: bytes) -> None:
        self.size += len(content)
        check_stream_bytes(self.size)
        if self.encoded is not None:
            self.encoded.append(content)
        else:
            self.chunks.append(self.decoder.decode(content, final=False))

    def _finish(self) -> None:
        if self.encoded is not None:
            decoded = self.client.Response(
                self.response.status_code,
                headers=self.response.headers,
                content=b"".join(self.encoded),
            ).content
            self.chunks.append(self.decoder.decode(decoded, final=False))
        last = self.decoder.decode(b"", final=True)
        if last:
            self.chunks.append(last)
        self.add(
            {
                "status": self.response.status_code,
                "headers": {"content-type": self.response.headers.get("content-type", "")},
                "chunks": self.chunks,
            }
        )

    def _sync_source(self) -> Iterator[bytes]:
        if not isinstance(self.response.stream, self.client.SyncByteStream):
            raise TypeError("recording_transport: upstream response stream is not synchronous")
        if self.sync_source is None:
            self.sync_source = iter(self.response.stream)
        return self.sync_source

    def _async_source(self) -> AsyncIterator[bytes]:
        if not isinstance(self.response.stream, self.client.AsyncByteStream):
            raise TypeError("recording_transport: upstream response stream is not asynchronous")
        if self.async_source is None:
            self.async_source = aiter(self.response.stream)
        return self.async_source

    async def _read_async(self) -> bytes:
        if self.pending_read is None:
            self.pending_read = asyncio.ensure_future(anext(self._async_source()))
        try:
            chunk = await asyncio.shield(self.pending_read)
        except asyncio.CancelledError:
            # A consumer may cancel its own cleanup read before closing the response. Keep the
            # upstream read resumable; close distinguishes that from a cancelled request task.
            raise
        except BaseException:
            self.pending_read = None
            raise
        self.pending_read = None
        return chunk

    def _complete_sync(self) -> None:
        if self.finished:
            return
        self._finish()
        self.finished = True
        result = self.save()
        if inspect.isawaitable(result):
            if inspect.iscoroutine(result):
                result.close()
            raise TypeError("recording_transport: save must be synchronous for a synchronous call")

    async def _complete_async(self) -> None:
        if self.finished:
            return
        self._finish()
        self.finished = True
        result = self.save()
        if inspect.isawaitable(result):
            await result

    def __iter__(self) -> Iterator[bytes]:
        try:
            for chunk in self._sync_source():
                self._chunk(chunk)
                yield chunk
            self._complete_sync()
        except GeneratorExit:
            raise
        except BaseException:
            self.failed = True
            raise

    async def __aiter__(self) -> AsyncIterator[bytes]:
        try:
            while True:
                try:
                    chunk = await self._read_async()
                except StopAsyncIteration:
                    break
                self._chunk(chunk)
                yield chunk
            await self._complete_async()
        except GeneratorExit:
            raise
        except asyncio.CancelledError:
            raise
        except BaseException:
            self.failed = True
            raise

    def _drain_timeout(self) -> InfrastructureError:
        cap = (
            "30 s early-close drain cap"
            if self.drain_seconds == MAX_DRAIN_SECONDS
            else f"{self.drain_seconds:g} s request read-timeout cap"
        )
        return InfrastructureError(
            f"recording transport: stream exceeded the {cap}; "
            "the cassette was not saved. Re-record the response."
        )

    def close(self) -> None:
        try:
            if not self.finished and not self.failed:
                deadline = time.monotonic() + self.drain_seconds
                if time.monotonic() >= deadline:
                    raise self._drain_timeout()
                source = self._sync_source()
                done = Event()
                lock = Lock()
                ended = False
                errors: list[BaseException] = []

                # The drain cap bounds the wait for upstream reads, not the whole close() call.
                # Upstream response.close() has no deadline and can still block.
                # The daemon may finish later. Check `ended` and store each chunk under the lock
                # so work that finishes after the deadline cannot change the recording.
                def drain() -> None:
                    try:
                        while True:
                            with lock:
                                if ended:
                                    return
                                if time.monotonic() >= deadline:
                                    raise self._drain_timeout()
                            try:
                                chunk = next(source)
                            except StopIteration:
                                return
                            with lock:
                                if ended:
                                    return
                                if time.monotonic() >= deadline:
                                    raise self._drain_timeout()
                                self._chunk(chunk)
                    except BaseException as error:
                        errors.append(error)
                    finally:
                        done.set()

                context = contextvars.copy_context()
                worker = Thread(
                    target=lambda: context.run(drain), name="trialkit-replay-drain", daemon=True
                )
                worker.start()
                if not done.wait(max(0, deadline - time.monotonic())):
                    with lock:
                        ended = True
                    raise self._drain_timeout()
                if errors:
                    raise errors[0]
                self._complete_sync()
        except self.client.TimeoutException as error:
            self.failed = True
            raise self._drain_timeout() from error
        except BaseException:
            self.failed = True
            raise
        finally:
            self.response.close()

    async def _close_failed(self) -> None:
        """Close upstream before cancelling the pending read so the transport can release it.

        Wait at most 0.25 s for cleanup, then observe late exceptions without awaiting the task.
        This cannot stop a task that ignores cancellation or bound event-loop shutdown.
        """
        pending = self.pending_read
        self.pending_read = None

        async def close() -> None:
            try:
                await self.response.aclose()
            finally:
                if pending is not None:
                    pending.cancel()
                    await asyncio.gather(pending, return_exceptions=True)

        cleanup = asyncio.create_task(close())
        try:
            done, _ = await asyncio.wait((cleanup,), timeout=_CLOSE_GRACE_SECONDS)
            if done:
                cleanup.result()
        finally:
            if not cleanup.done():
                if pending is not None:
                    pending.cancel()
                    pending.add_done_callback(_consume_cleanup)
                cleanup.cancel()
                cleanup.add_done_callback(_consume_cleanup)

    async def aclose(self) -> None:
        try:
            task = asyncio.current_task()
            if task is not None and task.cancelling():
                self.failed = True
            if not self.finished and not self.failed:
                deadline = time.monotonic() + self.drain_seconds
                try:
                    async with asyncio.timeout(self.drain_seconds):
                        while True:
                            try:
                                chunk = await self._read_async()
                            except StopAsyncIteration:
                                break
                            if time.monotonic() >= deadline:
                                raise self._drain_timeout()
                            self._chunk(chunk)
                except (TimeoutError, self.client.TimeoutException) as error:
                    raise self._drain_timeout() from error
                await self._complete_async()
        except BaseException:
            self.failed = True
            raise
        finally:
            if self.failed:
                await self._close_failed()
            else:
                await self.response.aclose()


class Transport:
    """Shared byte-moving logic; the public adapters supply their own transport and stream bases."""

    def __init__(  # noqa: PLR0913 - the two adapters supply their technology's concrete classes
        self,
        client: ModuleType,
        replay_stream: type[ReplayStream],
        recording_stream: type[RecordingStream],
        state: State,
        inner: Any = None,
        save: Save | None = None,
    ) -> None:
        if state.recording and not isinstance(
            inner, client.BaseTransport | client.AsyncBaseTransport
        ):
            raise TypeError(
                f"recording_transport: inner must be an {client.__name__} transport, "
                f"got {describe_value(inner)}"
            )
        if save is not None and not callable(save):
            raise TypeError(
                f"recording_transport: save must be a function, got {describe_value(save)}"
            )
        self.client = client
        self.replay_stream = replay_stream
        self.recording_stream = recording_stream
        self.state = state
        self.inner = inner
        self.save = save
        # A save failure closes this recorder to later requests. SDKs can retry transport errors;
        # raise the same error before upstream access to prevent paying for a successful call again.
        self.save_error: InfrastructureError | None = None

    def _save_failure(self, error: BaseException) -> InfrastructureError:
        with self.state.lock:
            if self.save_error is None:
                self.save_error = InfrastructureError(
                    f"recording transport: cannot save cassette: {error_message(error)}"
                )
                self.save_error.__cause__ = error
        return self.save_error

    def _save_sync(self) -> None:
        if self.save_error is not None:
            raise self.save_error
        if self.save is None:
            return
        try:
            result = self.save(self.state.cassette)
            if inspect.isawaitable(result):
                if inspect.iscoroutine(result):
                    result.close()
                raise TypeError(
                    "recording_transport: save must be synchronous for a synchronous call"
                )
        except Exception as error:
            failure = self._save_failure(error)
            raise failure from failure.__cause__

    async def _save_async(self) -> None:
        if self.save_error is not None:
            raise self.save_error
        if self.save is None:
            return
        try:
            result = self.save(self.state.cassette)
            if inspect.isawaitable(result):
                await result
        except asyncio.CancelledError as error:
            self._save_failure(error)
            raise
        except Exception as error:
            failure = self._save_failure(error)
            raise failure from failure.__cause__

    def _response(self, recorded: CassetteResponse) -> Any:
        if "chunks" in recorded:
            response = cast(_StreamResponse, recorded)
            stream = self.replay_stream(response["chunks"])
            return self.client.Response(
                int(response["status"]), headers=response["headers"], stream=stream
            )
        return self.client.Response(
            int(recorded["status"]),
            content=utf8(dumps(recorded["body"])),
            headers={"content-type": "application/json"},
        )

    def _request(self, request: Any) -> tuple[CassetteRequest, str]:
        if self.save_error is not None:
            raise self.save_error
        try:
            content = request.content
        except self.client.RequestNotRead as error:
            raise TypeError("replay transport: cannot read an unbuffered request stream") from error
        return self.state.request(request.method, str(request.url), request.headers, content)

    def _stream(
        self,
        response: Any,
        request: CassetteRequest,
        key: str,
        *,
        asynchronous: bool,
        timeout: float | None,
    ) -> Any:
        stream = self.recording_stream(
            response,
            lambda recorded: self.state.add(request, key, recorded),
            self._save_async if asynchronous else self._save_sync,
            self.client,
            timeout,
        )
        return self.client.Response(
            response.status_code,
            headers=response.headers,
            stream=stream,
            extensions=response.extensions,
        )

    def handle_request(self, request: Any) -> Any:
        value, key = self._request(request)
        selected = self.state.select(value, key)
        if selected is not None:
            return self._response(selected)
        if not isinstance(self.inner, self.client.BaseTransport):
            raise TypeError(
                "recording_transport: inner must be a sync "
                f"{self.client.__name__} transport for Client"
            )
        response = self.inner.handle_request(request)
        media = media_type(response.headers)
        if recordable(response.status_code) and media in STREAM_TYPES:
            return self._stream(
                response,
                value,
                key,
                asynchronous=False,
                timeout=request.extensions.get("timeout", {}).get("read"),
            )
        if recordable(response.status_code) and (
            media == "application/json" or media.endswith("+json")
        ):
            try:
                response.read()
            except BaseException as error:
                try:
                    response.close()
                except BaseException as cleanup:
                    error.add_note(f"recording_transport: upstream close failed: {cleanup}")
                raise
            recorded = json_response(response.status_code, response.headers, response.content)
            if recorded is not None:
                self.state.add(value, key, recorded)
                self._save_sync()
        return response

    async def handle_async_request(self, request: Any) -> Any:
        value, key = self._request(request)
        selected = self.state.select(value, key)
        if selected is not None:
            return self._response(selected)
        if not isinstance(self.inner, self.client.AsyncBaseTransport):
            raise TypeError(
                "recording_transport: inner must be an async "
                f"{self.client.__name__} transport for AsyncClient"
            )
        response = await self.inner.handle_async_request(request)
        media = media_type(response.headers)
        if recordable(response.status_code) and media in STREAM_TYPES:
            return self._stream(
                response,
                value,
                key,
                asynchronous=True,
                timeout=request.extensions.get("timeout", {}).get("read"),
            )
        if recordable(response.status_code) and (
            media == "application/json" or media.endswith("+json")
        ):
            try:
                await response.aread()
            except BaseException as error:
                try:
                    await response.aclose()
                except BaseException as cleanup:
                    error.add_note(f"recording_transport: upstream close failed: {cleanup}")
                raise
            recorded = json_response(response.status_code, response.headers, response.content)
            if recorded is not None:
                self.state.add(value, key, recorded)
                await self._save_async()
        return response

    def close(self) -> None:
        if isinstance(self.inner, self.client.BaseTransport):
            self.inner.close()

    async def aclose(self) -> None:
        if isinstance(self.inner, self.client.AsyncBaseTransport):
            await self.inner.aclose()
