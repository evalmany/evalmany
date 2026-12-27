"""Shared cassette files and stdlib model-client replay.

The optional httpx and httpx2 transport adapters live in their named submodules. Importing this
module needs only core and the standard library.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from os import PathLike
from typing import TYPE_CHECKING

from ._close import FileClose
from ._errors import validate_keywords
from ._files import cassette_saver, open_state, read_cassette, write_cassette
from ._state import State
from ._types import Cassette, CassetteEntry, CassetteRequest, CassetteResponse

if TYPE_CHECKING:
    from evalmany.judge.http import HttpTransport

    from ._http import _CassetteTransport

__all__ = [
    "Cassette",
    "CassetteEntry",
    "CassetteRequest",
    "CassetteResponse",
    "cassette_saver",
    "cassette_transport",
    "read_cassette",
    "recording_http",
    "replay_http",
    "write_cassette",
]


@validate_keywords
def cassette_transport(  # noqa: PLR0913 - one keyword per documented cassette option
    *,
    mode: str,
    path: str | PathLike[str],
    inner: HttpTransport | None = None,
    match_headers: Sequence[str] = (),
    redact_query: Sequence[str] = (),
    redact_body: Sequence[str] = (),
    hint: str | None = None,
) -> _CassetteTransport:
    """Set up a file-backed synchronous `HttpTransport` for the cassette at `path`.

    `replay` serves saved replies only. `live` ignores the file. `record` refreshes replies
    and `auto` adds missing replies; both save on close. All except `replay` need `inner`.
    """
    from ._http import HttpRecorder, HttpReplayer, _CassetteTransport, check_sync_function

    who = "cassette_transport"
    setup = open_state(
        path,
        mode,
        who,
        match_headers=match_headers,
        redact_query=redact_query,
        redact_body=redact_body,
        hint=hint,
    )
    if mode != "replay" or inner is not None:
        check_sync_function(inner, "inner", who)
    if setup is None:
        assert inner is not None
        return _CassetteTransport(inner)
    target, state = setup
    if mode == "replay":
        return _CassetteTransport(HttpReplayer(state))
    assert inner is not None
    close_file = FileClose(who, target, state.cassette)
    return _CassetteTransport(HttpRecorder(state, inner, None, close_file=close_file), close_file)


@validate_keywords
def recording_http(  # noqa: PLR0913 - the same recording options as the httpx adapter
    inner: HttpTransport,
    cassette: Cassette,
    *,
    match_headers: Sequence[str] = (),
    redact_query: Sequence[str] = (),
    redact_body: Sequence[str] = (),
    mode: str = "record",
    save: Callable[[Cassette], None] | None = None,
) -> HttpTransport:
    """Wrap the synchronous byte transport of evalmany.judge without importing httpx.

    `record` calls upstream every time and replaces each captured request's saved replies.
    `auto` serves the initial replies once each before recording misses.
    """
    from ._http import HttpRecorder, check_sync_function

    check_sync_function(inner, "inner", "recording_http")
    if save is not None:
        check_sync_function(save, "save", "recording_http")
    state = State(
        cassette,
        who="recording_http",
        recording=True,
        match_headers=match_headers,
        redact_query=redact_query,
        redact_body=redact_body,
        mode=mode,
    )
    return HttpRecorder(state, inner, save)


@validate_keywords
def replay_http(
    cassette: Cassette,
    *,
    match_headers: Sequence[str] = (),
    redact_query: Sequence[str] = (),
    redact_body: Sequence[str] = (),
    hint: str | None = None,
) -> HttpTransport:
    """Return a network-free evalmany.judge byte transport."""
    from ._http import HttpReplayer

    state = State(
        cassette,
        who="replay_http",
        recording=False,
        match_headers=match_headers,
        redact_query=redact_query,
        redact_body=redact_body,
        hint=hint,
    )
    return HttpReplayer(state)
