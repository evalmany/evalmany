"""Errors: the brands, the class of a thrown error, the skip signal, and the error description.

A trial ends in `error` only for a problem that is not the answer of the model: an infrastructure
error (a timeout, the stop of a trial, an HTTP error response, a network failure, an error with
the brand of `InfrastructureError`), and a mistake in the use of trialkit itself (`misuse`). Any
other error that the task, a scorer, a set check or the test body raises is a quality result: the
trial (or the check) fails, and the message of the error is the reason.
"""

from __future__ import annotations

import asyncio
import errno
import socket
import traceback
from typing import ClassVar, Literal, TypeVar

from trialkit.core.results import ErrorInfo
from trialkit.core.util import describe_value, whole_number

# The brand is a plain attribute, not a class check: it survives a second copy of this package, and
# an error that another package defines can carry it as well.
_BRAND = "trialkit"
_MAX_CAUSE_DEPTH = 3

E = TypeVar("E", bound=BaseException)


def _network_types() -> tuple[type[BaseException], ...]:
    """The classes of a network that fails: a connection that is lost or refused, a timeout, a
    name that does not resolve, and a TLS error."""
    types: list[type[BaseException]] = [
        ConnectionError,
        TimeoutError,
        socket.gaierror,
        socket.herror,
    ]
    try:
        import ssl
    except ImportError:  # a build of Python without TLS
        pass
    else:
        types.append(ssl.SSLError)
    return tuple(types)


# The stop of an asyncio task counts too: a trial that stops is no answer of the model.
_INFRASTRUCTURE_TYPES: tuple[type[BaseException], ...] = (asyncio.CancelledError, *_network_types())
# The errno codes of an `OSError` that no class of its own has. Windows has a copy of each code
# with the prefix `WSA`, and a socket there gives that one.
_NETWORK_ERRNOS = frozenset(
    getattr(errno, prefix + name)
    for name in (
        "ECONNABORTED",
        "ECONNREFUSED",
        "ECONNRESET",
        "EHOSTDOWN",
        "EHOSTUNREACH",
        "ENETDOWN",
        "ENETRESET",
        "ENETUNREACH",
        "EPIPE",
        "ETIMEDOUT",
    )
    for prefix in ("", "WSA")
    if hasattr(errno, prefix + name)
)
# The names of the same rule in TypeScript: a timeout, and the abort of a signal. A library may
# define a class with one of them that is not the built-in one.
_ERROR_NAMES = frozenset({"AbortError", "TimeoutError"})
# Where an HTTP error keeps the status of its response: on itself, or on its `response`.
_STATUS_ATTRIBUTES = ("status_code", "status")


class InfrastructureError(Exception):
    """An error about infrastructure (a timeout, an HTTP error, an unreadable reply), not quality.

    A trial that raises it ends in `error`: its brand tells core that the answer of the model is not
    the cause. Raise it with `from` to keep the cause: `raise InfrastructureError("judge returned
    503") from error`. `is_infrastructure_error` also knows the errors of a network and of HTTP
    that no one branded.
    """

    trialkit: ClassVar[str] = "infrastructure"


def is_infrastructure_error(value: object) -> bool:
    """True when the value is an error about infrastructure, and not about the quality of an answer.

    It reads the structure of the error and not only its class, because the class may come from
    another package or from a second copy of this one. An error counts when it has the brand
    `trialkit = "infrastructure"` (`InfrastructureError`), or when it is:

    - a timeout (`TimeoutError`, also `asyncio.TimeoutError`), or a class that is named
      `TimeoutError` or `AbortError`;
    - the stop of an asyncio task (`asyncio.CancelledError`);
    - a failed network: a `ConnectionError`, a `socket.gaierror`, a `socket.herror`, an
      `ssl.SSLError`, or an `OSError` with a network `errno` (`ECONNRESET`, `ECONNREFUSED`,
      `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `EPIPE` and the like);
    - an HTTP error: a whole number from 400 to 599 in its `status_code` or `status`, or in those
      of its `response`. `503` and `503.0` count alike, as they do in TypeScript, which has one
      kind of number. An answer of the model is never an HTTP error, so a 401 (a bad key) and a 400
      (a prompt that is too long) are no quality result either.

    The value and the errors behind it count, up to three levels (`raise ... from cause`, and the
    error that was being handled when this one was raised), so an SDK error that wraps a lost
    connection counts. The function never raises, whatever the value is. A mistake in the use of
    trialkit (`is_misuse`) is not an infrastructure error.
    """
    try:
        return _is_infrastructure(value)
    except Exception:
        return False


def misuse(error: E) -> E:
    """Brands an error that core makes about a wrong call, and returns it.

    A wrong call is a mistake in the test or in the eval, not a quality result and not an
    infrastructure problem: `run` with an input that is not JSON, a `score` that nobody awaited, a
    scorer that is not valid, a bad value for `ctx.attach`. The trial ends in `error`, and a runner
    adapter shows the test error with the class of the error (a `TypeError`), and not as an
    `InfrastructureError`. An error that the task, a scorer or the body raises itself has no brand,
    because core did not make it.
    """
    setattr(error, _BRAND, "misuse")
    return error


def is_misuse(value: object) -> bool:
    """True when `misuse` branded the value. It checks the brand, not the class."""
    try:
        return bool(getattr(value, _BRAND, None) == "misuse")
    except Exception:
        return False


def error_class(error: object) -> Literal["error", "fail"]:
    """What core makes of an error that the task, a scorer, a set check or the body raised.

    `"error"` for an infrastructure error (`is_infrastructure_error`) and for a mistake in the use
    of trialkit (`is_misuse`): neither says anything about the quality of the answers. `"fail"` for
    every other error, for example the `JSONDecodeError` of a reply that is not JSON, a `KeyError`
    for a field that the model left out, or a `TypeError` in the code of the app. Its message is
    then the reason of the failure. `spec/fixtures/error-classes.json` pins the rule in both
    languages.
    """
    return "error" if is_infrastructure_error(error) or is_misuse(error) else "fail"


def _is_infrastructure(error: object) -> bool:
    """Walks from the error to the errors behind it, and stops at the first one that counts."""
    seen: set[int] = set()
    link: object = error
    for _ in range(_MAX_CAUSE_DEPTH + 1):
        if link is None or id(link) in seen:
            return False
        seen.add(id(link))
        if _is_infrastructure_link(link):
            return True
        link = _behind(link)
    return False


def _behind(error: object) -> object:
    """The error that this one came from: its cause, else the error that was being handled."""
    cause = getattr(error, "__cause__", None)
    if cause is not None:
        return cause
    if getattr(error, "__suppress_context__", False):
        return None
    return getattr(error, "__context__", None)


def _is_infrastructure_link(error: object) -> bool:
    """One error of the chain, without its causes."""
    if getattr(error, _BRAND, None) == "infrastructure":
        return True
    if isinstance(error, _INFRASTRUCTURE_TYPES):
        return True
    if isinstance(error, OSError) and error.errno in _NETWORK_ERRNOS:
        return True
    if any(cls.__name__ in _ERROR_NAMES for cls in type(error).__mro__):
        return True
    return _has_http_error_status(error) or _has_http_error_status(getattr(error, "response", None))


def _has_http_error_status(holder: object) -> bool:
    for attribute in _STATUS_ATTRIBUTES:
        status = whole_number(getattr(holder, attribute, None))
        if status is not None and 400 <= status <= 599:
            return True
    return False


class SkipSignal(BaseException):
    """Raised by `ctx.skip()`: ends the case with the outcome `skip`.

    It is a `BaseException`, so that an `except Exception` in a task does not swallow it.
    """

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def to_error_info(error: BaseException, depth: int = 0) -> ErrorInfo:
    """Describes a raised error. It never raises, even when `__str__` of the error raises."""
    try:
        name = type(error).__name__
    except Exception:
        name = "Error"
    try:
        message = str(error)
    except Exception:
        message = describe_value(error)
    try:
        stack: str | None = "".join(traceback.format_exception(error))
    except Exception:
        stack = None
    cause: ErrorInfo | None = None
    if depth < _MAX_CAUSE_DEPTH:
        try:
            behind = error.__cause__
        except Exception:
            behind = None
        if behind is not None:
            cause = to_error_info(behind, depth + 1)
    return ErrorInfo(name=name, message=message, stack=stack, cause=cause)
