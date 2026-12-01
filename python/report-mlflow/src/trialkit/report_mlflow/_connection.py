"""How to reach the server: the options that `mlflow_reporter`, `upload_jsonl` and `load_prompt`
share, and their check.

This is the Python twin of `connection.ts` in `@trialkit/report-mlflow`.
"""

from __future__ import annotations

import urllib.parse
from dataclasses import dataclass, field
from typing import TypeGuard, cast

from trialkit.core.internal import whole_number
from trialkit.core.util import describe_value

from ._api import Token, describe_kind
from ._http import Transport, urllib_transport

DEFAULT_REQUEST_TIMEOUT_MS = 30_000
# The same upper limit as `trial_timeout_ms` of the runner, and as `requestTimeoutMs` in TypeScript.
_MAX_TIMEOUT_MS = 2**31 - 1


@dataclass(frozen=True, slots=True)
class Connection:
    """The connection options after the check, in the form that `MlflowApi` takes."""

    base: str
    # `repr` leaves the token out. It is a secret, and the `repr` of a function can show what the
    # function holds (`functools.partial` shows its arguments).
    token: Token | None = field(repr=False)
    transport: Transport
    timeout_ms: int


def check_connection(
    who: str, *, host: object, token: object, request_timeout_ms: object, transport: object
) -> Connection:
    """Checks the connection options when a function is called, so that a mistake never waits for
    a request. `who` is the name of the function, for the messages."""
    if token is not None and not callable(token) and not is_text(token):
        raise TypeError(
            f"{who}: token must be a non-empty string or a function, got {describe_kind(token)}"
        )
    if transport is not None and not callable(transport):
        raise TypeError(f"{who}: transport must be a function, got {describe_value(transport)}")
    if request_timeout_ms is None:
        request_timeout_ms = DEFAULT_REQUEST_TIMEOUT_MS
    timeout = whole_number(request_timeout_ms)
    if timeout is None or not 1 <= timeout <= _MAX_TIMEOUT_MS:
        raise ValueError(
            f"{who}: request_timeout_ms must be an integer from 1 to {_MAX_TIMEOUT_MS}, "
            f"got {describe_value(request_timeout_ms)}"
        )
    return Connection(
        base=_check_host(host, who),
        token=cast("Token | None", token),
        transport=cast("Transport", transport) if transport is not None else urllib_transport,
        timeout_ms=timeout,
    )


def is_text(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and value.strip() != ""


def check_text(value: object, option: str, who: str) -> str:
    """The string, when it is not empty. Raises a `TypeError` that names the option otherwise."""
    if is_text(value):
        return value
    raise TypeError(f"{who}: {option} must be a non-empty string, got {describe_value(value)}")


def _check_host(host: object, who: str) -> str:
    """The server URL without the slashes at its end."""
    # The messages say what is wrong with the host, never what it is: a host can hold a password.
    if not is_text(host):
        raise _bad_host(who, describe_kind(host))
    text = host.strip()
    url = _web_url(text)
    if url is None:
        raise _bad_host(who, "a string that is not an http(s) URL")
    if url.username or url.password:
        raise _bad_host(who, "a URL with a user name or password")
    if "?" in text or "#" in text:
        raise _bad_host(who, "a URL with a query or a fragment")
    return text.rstrip("/")


def _bad_host(who: str, got: str) -> TypeError:
    return TypeError(
        f"{who}: host must be the http(s) URL of the server, such as https://mlflow.example.com, "
        f"got {got}"
    )


def _web_url(text: str) -> urllib.parse.SplitResult | None:
    """The URL that the text is, when it is an http(s) URL that has a host."""
    if any(char.isspace() for char in text):
        return None
    try:
        url = urllib.parse.urlsplit(text)
        # Reading the port checks it: a port that is no number, or too big, raises a `ValueError`.
        _ = url.port
    except ValueError:
        return None
    return url if url.scheme in ("http", "https") and url.hostname else None
