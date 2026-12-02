"""App-owned byte transports for the Python model clients.

The model client owns retries, deadlines, status errors and reply parsing. A transport sends one
request, returns its bytes, and must not follow redirects or add retries.
"""

from __future__ import annotations

import http.client
import urllib.error
import urllib.request
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import IO, Any, Protocol

__all__ = ["HttpRequest", "HttpResponse", "HttpTransport", "urllib_transport"]

_MAX_ERROR_BODY = 64 * 1024


@dataclass(frozen=True, slots=True)
class HttpRequest:
    """One buffered request. `timeout` is in seconds; default: 120.

    A transport sends one attempt, does not follow redirects, and returns HTTP error statuses
    without raising for them. See the module contract.
    """

    method: str
    url: str
    headers: Mapping[str, str] = field(repr=False)
    body: bytes = field(repr=False)
    timeout: float = 120


@dataclass(frozen=True, slots=True)
class HttpResponse:
    """One buffered HTTP response, including error statuses. See the module contract."""

    status: int
    headers: Mapping[str, str]
    body: bytes


class HttpTransport(Protocol):
    """Send one attempt without redirects, retries or status exceptions. See the module contract."""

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


def _read_error_body(error: urllib.error.HTTPError) -> bytes:
    try:
        body = error.read(_MAX_ERROR_BODY + 1)
    except (OSError, http.client.HTTPException, OverflowError):
        return b""
    # A sized read can return EOF before the declared Content-Length is met.
    if len(body) > _MAX_ERROR_BODY or (
        isinstance(error.fp, http.client.HTTPResponse) and error.fp.length
    ):
        return b""
    return body


def urllib_transport(request: HttpRequest) -> HttpResponse:
    """Move bytes with urllib, without redirects, retries or HTTP status exceptions.

    Discard non-success bodies larger than 64 KiB or that cannot be read completely.
    """
    outgoing = urllib.request.Request(
        request.url, data=request.body, headers=dict(request.headers), method=request.method
    )
    try:
        response = urllib.request.build_opener(_NoRedirect).open(outgoing, timeout=request.timeout)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        headers = dict(response.headers.items())
        content_types = response.headers.get_all("content-type", [])
        if len(content_types) > 1:
            headers = {
                name: value for name, value in headers.items() if name.lower() != "content-type"
            }
            headers["Content-Type"] = ", ".join(content_types)
        status = response.status
        body = (
            _read_error_body(response)
            if isinstance(response, urllib.error.HTTPError)
            else response.read()
        )
        return HttpResponse(status, headers, body)
