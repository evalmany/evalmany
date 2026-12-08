"""How to reach the server: the options that `mlflow_reporter`, `upload_jsonl` and `load_prompt`
share, and their check.

This is the Python twin of `connection.ts` in `@trialkit/report-mlflow`.
"""

from __future__ import annotations

import ipaddress
import re
from dataclasses import dataclass, field
from typing import TypeGuard, cast

from trialkit.core.internal import whole_number
from trialkit.core.util import describe_value

from ._api import Token, describe_kind
from ._http import Transport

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
    transport: Transport | None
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
    if isinstance(token, str) and not _is_well_formed(token):
        # The message never shows the token.
        raise TypeError(f"{who}: token must not have a lone surrogate")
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
        transport=cast("Transport | None", transport),
        timeout_ms=timeout,
    )


def is_text(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and value.strip() != ""


def check_text(value: object, option: str, who: str) -> str:
    """The string, when it is not empty and UTF-8 can encode it. Raises a `TypeError` that names
    the option otherwise: a lone surrogate would fail later, in the URL of a request."""
    if not is_text(value):
        raise TypeError(f"{who}: {option} must be a non-empty string, got {describe_value(value)}")
    if not _is_well_formed(value):
        raise TypeError(
            f"{who}: {option} must not have a lone surrogate, got {describe_value(value)}"
        )
    return value


def _is_well_formed(text: str) -> bool:
    """Whether UTF-8 can encode the text: it has no lone surrogate."""
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


_NOT_URL = "a string that is not an http(s) URL"
_NOT_PRINTABLE_ASCII = (
    "a string with a space, a control character, a backslash or a non-ASCII character inside "
    "(write a host name in punycode and percent-encode a path)"
)
_PRINTABLE_ASCII = re.compile(r"[!-~]+")
_AUTHORITY = re.compile(r"https?://([^/?#]*)", re.IGNORECASE)
_SERVER = re.compile(r"(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9_.-]+)(?::([0-9]+))?")
_DOTTED_QUAD = re.compile(
    r"(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}"
    r"(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])"
)


def _check_host(host: object, who: str) -> str:
    """The server URL without the slashes at its end. `spec/mlflow.md` has the rule."""
    # The messages say what is wrong with the host, never what it is: a host can hold a password.
    if not isinstance(host, str):
        raise _bad_host(who, describe_kind(host))
    text = host.strip(" \t\n\r")
    if text == "":
        raise _bad_host(who, "a blank string")
    if _PRINTABLE_ASCII.fullmatch(text) is None or "\\" in text:
        raise _bad_host(who, _NOT_PRINTABLE_ASCII)
    match = _AUTHORITY.match(text)
    if match is None:
        raise _bad_host(who, _NOT_URL)
    authority = match.group(1)
    if "@" in authority:
        raise _bad_host(who, "a URL with a user name or password")
    if "?" in text or "#" in text:
        raise _bad_host(who, "a URL with a query or a fragment")
    if not _is_server(authority):
        raise _bad_host(who, _NOT_URL)
    return text.rstrip("/")


def _bad_host(who: str, got: str) -> TypeError:
    return TypeError(
        f"{who}: host must be the http(s) URL of the server, such as https://mlflow.example.com, "
        f"got {got}"
    )


def _is_server(authority: str) -> bool:
    """Whether the text is `host` or `host:port`: a name, a dotted quad or a valid IPv6 literal."""
    match = _SERVER.fullmatch(authority)
    if match is None:
        return False
    host, port = match.groups()
    if port is not None and int(port) > 65535:
        return False
    if host.startswith("["):
        return _is_ipv6(host[1:-1])
    return re.fullmatch(r"[0-9.]+", host) is None or _DOTTED_QUAD.fullmatch(host) is not None


def _is_ipv6(literal: str) -> bool:
    try:
        ipaddress.IPv6Address(literal)
    except ValueError:
        return False
    return True
