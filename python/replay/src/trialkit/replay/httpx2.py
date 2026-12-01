"""Sync and async transport adapters for httpx2 2.12 and later 2.x releases."""

from __future__ import annotations

from collections.abc import Sequence
from typing import cast

import httpx2

from ._errors import validate_keywords
from ._state import State
from ._transport import RecordingStream, ReplayStream, Save, Transport
from ._types import Cassette

__all__ = ["recording_transport", "replay_transport"]


class _ReplayStream(ReplayStream, httpx2.SyncByteStream, httpx2.AsyncByteStream):
    """Give the shared replay stream httpx2's concrete stream bases."""


class _RecordingStream(RecordingStream, httpx2.SyncByteStream, httpx2.AsyncByteStream):
    """Give the shared recording stream httpx2's concrete stream bases."""


class _Transport(httpx2.BaseTransport, httpx2.AsyncBaseTransport):
    def __init__(self, state: State, inner: object = None, save: Save | None = None) -> None:
        self.core = Transport(httpx2, _ReplayStream, _RecordingStream, state, inner, save)

    def handle_request(self, request: httpx2.Request) -> httpx2.Response:
        return cast(httpx2.Response, self.core.handle_request(request))

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        return cast(httpx2.Response, await self.core.handle_async_request(request))

    def close(self) -> None:
        self.core.close()

    async def aclose(self) -> None:
        await self.core.aclose()


@validate_keywords
def recording_transport(  # noqa: PLR0913 - one keyword per documented recording option
    inner: httpx2.BaseTransport | httpx2.AsyncBaseTransport,
    cassette: Cassette,
    *,
    match_headers: Sequence[str] = (),
    redact_query: Sequence[str] = (),
    mode: str = "record",
    save: Save | None = None,
) -> _Transport:
    """Wrap a sync or async upstream; record successful JSON and supported text streams.

    `mode="record"` always calls upstream; `auto` consumes saved replies once before recording more.
    Query redaction does not redact bodies. Call `save` after each complete reply is recorded.
    An early close drains the complete stream before save, up to 16 MiB and the smaller of 30 s
    or the read timeout. The drain cap bounds the wait for upstream reads, not the whole `close()`
    call. Synchronous upstream `response.close()` has no deadline and can still block.
    A failed native save closes the recorder to later attempts.
    See python/replay/README.md for the full option table and storage limits.
    """
    state = State(
        cassette, recording=True, match_headers=match_headers, redact_query=redact_query, mode=mode
    )
    return _Transport(state, inner, save)


@validate_keywords
def replay_transport(
    cassette: Cassette,
    *,
    match_headers: Sequence[str] = (),
    redact_query: Sequence[str] = (),
    hint: str | None = None,
) -> _Transport:
    """Return a network-free transport for both httpx2.Client and httpx2.AsyncClient.

    Consume each saved reply once. A missing or exhausted recording returns HTTP 404.
    See python/replay/README.md for the full option table.
    """
    state = State(
        cassette, recording=False, match_headers=match_headers, redact_query=redact_query, hint=hint
    )
    return _Transport(state)
