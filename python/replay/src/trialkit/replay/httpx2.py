"""Sync and async transport adapters for httpx2 2.12 and later 2.x releases."""

from __future__ import annotations

from collections.abc import Sequence
from types import TracebackType
from typing import cast

import httpx2

from ._errors import validate_keywords
from ._state import State
from ._transport import ReplayStream, Save, Transport, WireRemainder
from ._types import Cassette

__all__ = ["recording_transport", "replay_transport"]


class _ReplayStream(ReplayStream, httpx2.SyncByteStream, httpx2.AsyncByteStream):
    """Give the shared replay stream httpx2's concrete stream bases."""


class _WireRemainder(WireRemainder, httpx2.SyncByteStream, httpx2.AsyncByteStream):
    """Give the live continuation httpx2's concrete stream bases."""


class _Transport(httpx2.BaseTransport, httpx2.AsyncBaseTransport):
    def __init__(self, state: State, inner: object = None, save: Save | None = None) -> None:
        self.core = Transport(httpx2, (_ReplayStream, _WireRemainder), state, inner, save)

    def handle_request(self, request: httpx2.Request) -> httpx2.Response:
        return cast(httpx2.Response, self.core.handle_request(request))

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        return cast(httpx2.Response, await self.core.handle_async_request(request))

    def close(self) -> None:
        self.core.close()

    async def aclose(self) -> None:
        await self.core.aclose()

    def __enter__(self) -> _Transport:
        self.core.enter()
        return self

    async def __aenter__(self) -> _Transport:
        await self.core.aenter()
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None = None,
        exc_value: BaseException | None = None,
        traceback: TracebackType | None = None,
    ) -> None:
        self.core.close((exc_type, exc_value, traceback))

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None = None,
        exc_value: BaseException | None = None,
        traceback: TracebackType | None = None,
    ) -> None:
        await self.core.aclose((exc_type, exc_value, traceback))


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
    Replies are buffered up to the capture limits, then passed through. The next request and
    transport close report a capture or save failure. Replay remains streaming.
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
