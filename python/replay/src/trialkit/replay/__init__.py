"""Shared cassette files and stdlib model-client replay.

The optional httpx and httpx2 transport adapters live in their named submodules. Importing this
module needs only core and the standard library.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import TYPE_CHECKING

from ._errors import validate_keywords
from ._files import cassette_saver, read_cassette, write_cassette
from ._state import State
from ._types import Cassette, CassetteEntry, CassetteRequest, CassetteResponse

if TYPE_CHECKING:
    from trialkit.judge.http import HttpTransport

__all__ = [
    "Cassette",
    "CassetteEntry",
    "CassetteRequest",
    "CassetteResponse",
    "cassette_saver",
    "read_cassette",
    "recording_http",
    "replay_http",
    "write_cassette",
]


@validate_keywords
def recording_http(  # noqa: PLR0913 - the same recording options as the httpx adapter
    inner: HttpTransport,
    cassette: Cassette,
    *,
    match_headers: Sequence[str] = (),
    redact_query: Sequence[str] = (),
    mode: str = "record",
    save: Callable[[Cassette], None] | None = None,
) -> HttpTransport:
    """Wrap the synchronous byte transport of trialkit.judge without importing httpx."""
    from ._http import HttpRecorder

    state = State(
        cassette, recording=True, match_headers=match_headers, redact_query=redact_query, mode=mode
    )
    return HttpRecorder(state, inner, save)


@validate_keywords
def replay_http(
    cassette: Cassette,
    *,
    match_headers: Sequence[str] = (),
    redact_query: Sequence[str] = (),
    hint: str | None = None,
) -> HttpTransport:
    """Return a network-free trialkit.judge byte transport."""
    from ._http import HttpReplayer

    state = State(
        cassette, recording=False, match_headers=match_headers, redact_query=redact_query, hint=hint
    )
    return HttpReplayer(state)
