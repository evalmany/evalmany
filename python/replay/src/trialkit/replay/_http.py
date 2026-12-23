"""Adapters for the stdlib-only model-client byte transport."""

from __future__ import annotations

import inspect
from collections.abc import Callable
from typing import cast

from trialkit.core import InfrastructureError
from trialkit.core.util import describe_value
from trialkit.judge.http import HttpRequest, HttpResponse, HttpTransport

from ._close import FileClose
from ._errors import failure_diagnostic, misuse_error
from ._json import dumps, utf8
from ._state import State, check_response_bytes, json_response, response_kind
from ._types import Cassette, CassetteRequest, CassetteResponse, _StreamResponse


def _request(state: State, request: HttpRequest) -> tuple[CassetteRequest, str]:
    body = request.body
    if not isinstance(body, bytes):
        raise misuse_error(f"{state.who}: the request body must be buffered bytes")
    values: dict[str, str] = {}
    for name in request.headers:
        lower = name.lower()
        if lower != "content-type" and lower not in state.header_names:
            continue
        if lower in values:
            raise misuse_error(
                f"{state.who}: repeated header {describe_value(lower)}; "
                "precombine its values into one mapping entry"
            )
        values[lower] = str.__str__(request.headers[name])
    selected = {name: values[name] for name in state.header_names if name in values}
    return state.request(
        request.method, request.url, selected, body, content_type=values.get("content-type")
    )


def _response(recorded: CassetteResponse) -> HttpResponse:
    if "chunks" in recorded:
        stream = cast(_StreamResponse, recorded)
        return HttpResponse(
            int(stream["status"]),
            stream["headers"].copy(),
            b"".join(utf8(chunk) for chunk in stream["chunks"]),
        )
    return HttpResponse(
        int(recorded["status"]), {"content-type": "application/json"}, utf8(dumps(recorded["body"]))
    )


class HttpReplayer:
    def __init__(self, state: State) -> None:
        self.state = state

    def __call__(self, request: HttpRequest, /) -> HttpResponse:
        value, key = _request(self.state, request)
        recorded = self.state.select(value, key)
        assert recorded is not None  # a replay state answers a miss with a 404 reply
        return _response(recorded)


def check_sync_function(function: object, name: str, who: str) -> None:
    if (
        not callable(function)
        or inspect.iscoroutinefunction(function)
        or inspect.iscoroutinefunction(type(function).__call__)
    ):
        raise misuse_error(
            f"{who}: {name} must be a synchronous function, got {describe_value(function)}"
        )


class _CassetteTransport:
    def __init__(self, inner: HttpTransport, close_file: FileClose | None = None) -> None:
        self._inner = inner
        self._close_file = close_file

    def __call__(self, request: HttpRequest, /) -> HttpResponse:
        if self._close_file is not None:
            self._close_file.check_open()
        return self._inner(request)

    def close(self) -> None:
        """Save the recording once; do nothing in replay and live modes."""
        if self._close_file is not None:
            self._close_file.close()


class HttpRecorder:
    def __init__(
        self,
        state: State,
        inner: HttpTransport,
        save: Callable[[Cassette], None] | None,
        *,
        close_file: FileClose | None = None,
    ) -> None:
        self.state = state
        self.inner = inner
        self.save = save
        self._close_file = close_file
        self._failure: str | None = None

    def _fail(self, action: str, error: Exception) -> InfrastructureError:
        message = f"{self.state.who}: {action}: {failure_diagnostic(error)}"
        with self.state.lock:
            if self._failure is None:
                self._failure = message
            return InfrastructureError(self._failure)

    def _save(self) -> None:
        if self.save is None:
            return
        try:
            result = self.save(self.state.cassette)
        except Exception as error:
            raise self._fail("cannot save cassette", error) from error
        if inspect.isawaitable(result):
            if inspect.iscoroutine(result):
                result.close()
            raise misuse_error(f"{self.state.who}: save must return synchronously")

    def __call__(self, request: HttpRequest, /) -> HttpResponse:
        if (failure := self._failure) is not None:
            raise InfrastructureError(failure)
        value, key = _request(self.state, request)
        selected = self.state.select(value, key)
        if selected is not None:
            return _response(selected)
        response = self.inner(request)
        eligible = response_kind(
            value["method"],
            response.status,
            (value for name, value in response.headers.items() if name.lower() == "content-type"),
        )
        if eligible is None:
            return response
        kind, content_type = eligible
        try:
            check_response_bytes(len(response.body))
            recorded: CassetteResponse | None
            text = response.body.decode("utf-8")
            if kind == "json":
                recorded = json_response(response.status, text)
            else:
                recorded = {
                    "status": int.__int__(response.status),
                    "headers": {"content-type": content_type},
                    "chunks": [text] if text else [],
                }
        except (OverflowError, ValueError) as error:
            if self._close_file is None:
                raise self._fail("cannot capture response", error) from error
            self._close_file.fail(error)
            return response
        if recorded is not None:
            self.state.add(value, key, recorded)
            self._save()
        return response
