"""Adapters for the stdlib-only model-client byte transport."""

from __future__ import annotations

import inspect
from collections.abc import Callable
from typing import cast

from trialkit.core import InfrastructureError
from trialkit.core.util import describe_value, error_message
from trialkit.judge.http import HttpRequest, HttpResponse, HttpTransport

from ._errors import misuse_error
from ._json import dumps, utf8
from ._state import STREAM_TYPES, State, check_stream_bytes, json_response, media_type, recordable
from ._types import Cassette, CassetteResponse, _StreamResponse


def _response(recorded: CassetteResponse) -> HttpResponse:
    if "chunks" in recorded:
        stream = cast(_StreamResponse, recorded)
        return HttpResponse(
            int(stream["status"]),
            stream["headers"],
            b"".join(utf8(chunk) for chunk in stream["chunks"]),
        )
    return HttpResponse(
        int(recorded["status"]), {"content-type": "application/json"}, utf8(dumps(recorded["body"]))
    )


class HttpReplayer:
    def __init__(self, state: State) -> None:
        self.state = state

    def __call__(self, request: HttpRequest, /) -> HttpResponse:
        value, key = self.state.request(request.method, request.url, request.headers, request.body)
        recorded = self.state.select(value, key)
        if recorded is None:
            raise RuntimeError("replay_http: no replay response")
        return _response(recorded)


class HttpRecorder:
    def __init__(
        self, state: State, inner: HttpTransport, save: Callable[[Cassette], None] | None
    ) -> None:
        for name, function in (("inner", inner), ("save", save)):
            if function is None and name == "save":
                continue
            if (
                not callable(function)
                or inspect.iscoroutinefunction(function)
                or inspect.iscoroutinefunction(type(function).__call__)
            ):
                raise misuse_error(
                    f"recording_http: {name} must be a synchronous function, "
                    f"got {describe_value(function)}"
                )
        self.state = state
        self.inner = inner
        self.save = save

    def __call__(self, request: HttpRequest, /) -> HttpResponse:
        value, key = self.state.request(request.method, request.url, request.headers, request.body)
        selected = self.state.select(value, key)
        if selected is not None:
            return _response(selected)
        response = self.inner(request)
        recorded = json_response(response.status, response.headers, response.body)
        if recordable(response.status) and media_type(response.headers) in STREAM_TYPES:
            check_stream_bytes(len(response.body))
            text = response.body.decode("utf-8")
            content_type = next(
                (
                    value
                    for name, value in response.headers.items()
                    if name.lower() == "content-type"
                ),
                "",
            )
            recorded = {
                "status": response.status,
                "headers": {"content-type": content_type},
                "chunks": [text],
            }
        if recorded is not None:
            self.state.add(value, key, recorded)
            if self.save is not None:
                try:
                    result = self.save(self.state.cassette)
                except Exception as error:
                    raise InfrastructureError(
                        f"recording_http: cannot save cassette: {error_message(error)}"
                    ) from error
                if inspect.isawaitable(result):
                    if inspect.iscoroutine(result):
                        result.close()
                    raise misuse_error("recording_http: save must return synchronously")
        return response
