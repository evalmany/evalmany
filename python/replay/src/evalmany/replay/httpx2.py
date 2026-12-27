"""Sync and async transport adapters for httpx2 2.12 and later 2.x releases.

Generated from httpx.py by `pnpm generate:templates`; edit that file instead.
"""

from __future__ import annotations

from collections.abc import Sequence
from os import PathLike
from types import TracebackType
from typing import cast

import httpx2

from ._errors import validate_keywords
from ._state import State
from ._transport import LiveTransport, ReplayStream, Save, Transport, WireRemainder, cassette_native
from ._types import Cassette

__all__ = [
    "cassette_async_transport",
    "cassette_transport",
    "recording_transport",
    "replay_transport",
]


class _ReplayStream(ReplayStream, httpx2.SyncByteStream, httpx2.AsyncByteStream):
    """Give the shared replay stream httpx2's concrete stream bases."""


class _WireRemainder(WireRemainder, httpx2.SyncByteStream, httpx2.AsyncByteStream):
    """Give the live continuation httpx2's concrete stream bases."""


_STREAMS = (_ReplayStream, _WireRemainder)


class _Transport(httpx2.BaseTransport, httpx2.AsyncBaseTransport):
    def __init__(self, core: Transport | LiveTransport) -> None:
        self.core = core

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
def cassette_transport(  # noqa: PLR0913 - one keyword per documented cassette option
    *,
    mode: str,
    path: str | PathLike[str],
    inner: httpx2.BaseTransport | None = None,
    match_headers: Sequence[str] = (),
    redact_query: Sequence[str] = (),
    redact_body: Sequence[str] = (),
    hint: str | None = None,
) -> _Transport:
    """Set up a file-backed sync transport; record and auto persist on close."""
    return _Transport(
        cassette_native(
            httpx2,
            _STREAMS,
            asynchronous=False,
            mode=mode,
            path=path,
            inner=inner,
            match_headers=match_headers,
            redact_query=redact_query,
            redact_body=redact_body,
            hint=hint,
        )
    )


@validate_keywords
def cassette_async_transport(  # noqa: PLR0913 - one keyword per documented cassette option
    *,
    mode: str,
    path: str | PathLike[str],
    inner: httpx2.AsyncBaseTransport | None = None,
    match_headers: Sequence[str] = (),
    redact_query: Sequence[str] = (),
    redact_body: Sequence[str] = (),
    hint: str | None = None,
) -> _Transport:
    """Set up a file-backed async transport; record and auto persist on aclose."""
    return _Transport(
        cassette_native(
            httpx2,
            _STREAMS,
            asynchronous=True,
            mode=mode,
            path=path,
            inner=inner,
            match_headers=match_headers,
            redact_query=redact_query,
            redact_body=redact_body,
            hint=hint,
        )
    )


@validate_keywords
def recording_transport(  # noqa: PLR0913 - one keyword per documented recording option
    inner: httpx2.BaseTransport | httpx2.AsyncBaseTransport,
    cassette: Cassette,
    *,
    match_headers: Sequence[str] = (),
    redact_query: Sequence[str] = (),
    redact_body: Sequence[str] = (),
    mode: str = "record",
    save: Save | None = None,
) -> _Transport:
    """Wrap a sync or async upstream; record successful JSON and supported text streams.

    `record` calls upstream every time and replaces each captured request's saved replies.
    `auto` serves the initial replies once each before recording misses.
    `redact_query` and `redact_body` replace values in the key and the stored request. Call
    `save` after each complete reply is recorded. Replies are buffered up to the capture limits,
    then passed through. The next request and transport close report a capture or save failure.
    Replay remains streaming.
    See python/replay/README.md for the full option table and storage limits.
    """
    state = State(
        cassette,
        who="recording_transport",
        recording=True,
        match_headers=match_headers,
        redact_query=redact_query,
        redact_body=redact_body,
        mode=mode,
    )
    return _Transport(Transport(httpx2, _STREAMS, state, inner, save))


@validate_keywords
def replay_transport(
    cassette: Cassette,
    *,
    match_headers: Sequence[str] = (),
    redact_query: Sequence[str] = (),
    redact_body: Sequence[str] = (),
    hint: str | None = None,
) -> _Transport:
    """Return a network-free transport for both httpx2.Client and httpx2.AsyncClient.

    Consume each saved reply once. A missing or exhausted recording returns HTTP 404.
    See python/replay/README.md for the full option table.
    """
    state = State(
        cassette,
        who="replay_transport",
        recording=False,
        match_headers=match_headers,
        redact_query=redact_query,
        redact_body=redact_body,
        hint=hint,
    )
    return _Transport(Transport(httpx2, _STREAMS, state))
