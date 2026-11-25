"""App-owned byte transports for the Python model clients.

The model client owns retries, deadlines, status errors and reply parsing. A transport sends one
request, returns its bytes, and must not follow redirects or add retries.
"""

from __future__ import annotations

import urllib.error
import urllib.request
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import IO, Any, Protocol

__all__ = ["HttpRequest", "HttpResponse", "HttpTransport", "urllib_transport"]


@dataclass(frozen=True, slots=True)
class HttpRequest:
    method: str
    url: str
    headers: Mapping[str, str] = field(repr=False)
    body: bytes = field(repr=False)
    timeout: float = 120


@dataclass(frozen=True, slots=True)
class HttpResponse:
    status: int
    headers: Mapping[str, str]
    body: bytes


class HttpTransport(Protocol):
    def __call__(self, request: HttpRequest, /) -> HttpResponse:
        """Send one synchronous request without retries or status-to-error mapping."""
        ...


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


def urllib_transport(request: HttpRequest) -> HttpResponse:
    """Move bytes with urllib, without redirects, retries or HTTP status exceptions."""
    outgoing = urllib.request.Request(
        request.url, data=request.body, headers=dict(request.headers), method=request.method
    )
    try:
        response = urllib.request.build_opener(_NoRedirect).open(outgoing, timeout=request.timeout)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        return HttpResponse(response.status, dict(response.headers.items()), response.read())
