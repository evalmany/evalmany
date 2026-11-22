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
from types import TracebackType
from typing import ClassVar, Literal, TypeVar

from trialkit.core._jsontext import describe_value, whole_number
from trialkit.core._results import ErrorInfo

# The brand is a plain attribute, not a class check: it survives a second copy of this package, and
# an error that another package defines can carry it as well.
_BRAND = "trialkit"
_MAX_CAUSE_DEPTH = 3
_MAX_ERROR_VALUES = 64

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
# These SDK names also count when a second copy of a package defines the class.
_ERROR_NAMES = frozenset(
    {
        "AbortError",
        "TimeoutError",
        "APIConnectionTimeoutError",
        "APIConnectionError",
        "APIUserAbortError",
        "APITimeoutError",
        "TimeoutException",
        "ReadTimeout",
        "ConnectTimeout",
        "WriteTimeout",
        "PoolTimeout",
        "ConnectError",
        "RemoteProtocolError",
        "ServerDisconnectedError",
        "ClientConnectorError",
        # VCR.py raises it for a request that the cassette has no reply for. Only Python has it:
        # a replay of `@trialkit/replay` answers 404, which is a status.
        "CannotOverwriteExistingCassetteException",
    }
)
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

    It checks the brand, common SDK timeout, abort and connection names, exhausted SDK retry
    errors, built-in network types and errno values, and HTTP statuses from 400 to 599 on the value
    or its response. An integral float such as 503.0 counts as 503.

    It also reads the errors behind the value: its cause or unsuppressed context, `lastError`,
    each entry of `errors`, and `BaseExceptionGroup.exceptions`. It walks at most three links and
    64 values, breadth-first. It matches names without importing an SDK, and never raises. A
    mistake in the use of trialkit (`is_misuse`) is not an infrastructure error.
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
    """Walk the bounded error graph in breadth-first order."""
    pending: list[tuple[object, int]] = [(error, 0)]
    seen: set[int] = set()
    index = 0
    while index < len(pending):
        link, depth = pending[index]
        index += 1
        if link is None or id(link) in seen:
            continue
        seen.add(id(link))
        if _is_infrastructure_link(link):
            return True
        if depth == _MAX_CAUSE_DEPTH:
            continue
        for child in (_behind(link), _read_attribute(link, "lastError")):
            if child is not None and len(pending) < _MAX_ERROR_VALUES:
                pending.append((child, depth + 1))
        groups = (
            _read_attribute(link, "errors"),
            _read_attribute(link, "exceptions") if isinstance(link, BaseExceptionGroup) else None,
        )
        for errors in groups:
            if not isinstance(errors, list | tuple):
                continue
            try:
                count = min(len(errors), _MAX_ERROR_VALUES - len(pending))
            except Exception:
                count = 0
            for item in range(count):
                try:
                    child = errors[item]
                except Exception:
                    child = None
                pending.append((child, depth + 1))
    return False


def _read_attribute(value: object, name: str) -> object:
    try:
        return getattr(value, name, None)
    except Exception:
        return None


def _behind(error: object) -> object:
    """The error that this one came from: its cause, else the error that was being handled."""
    cause = _read_attribute(error, "__cause__")
    if cause is not None:
        return cause
    if _read_attribute(error, "__suppress_context__"):
        return None
    return _read_attribute(error, "__context__")


def _is_infrastructure_link(error: object) -> bool:
    """One value of the graph, without its linked errors."""
    if _read_attribute(error, _BRAND) == "infrastructure":
        return True
    if isinstance(error, _INFRASTRUCTURE_TYPES):
        return True
    if isinstance(error, OSError):
        try:
            network = _read_attribute(error, "errno") in _NETWORK_ERRNOS
        except Exception:
            network = False
        if network:
            return True
    if _is_infrastructure_name(_read_attribute(error, "name"), error):
        return True
    if any(_is_infrastructure_name(cls.__name__, error) for cls in type(error).__mro__):
        return True
    return _has_http_error_status(error) or _has_http_error_status(
        _read_attribute(error, "response")
    )


def _is_infrastructure_name(name: object, error: object) -> bool:
    if not isinstance(name, str):
        return False
    if name in _ERROR_NAMES:
        return True
    return name in {"RetryError", "AI_RetryError"} and (
        _read_attribute(error, "reason") == "maxRetriesExceeded"
    )


def _has_http_error_status(holder: object) -> bool:
    for attribute in _STATUS_ATTRIBUTES:
        status = whole_number(_read_attribute(holder, attribute))
        if status is not None and 400 <= status <= 599:
            return True
    return False


class SkipSignal(BaseException):
    """Raised by `ctx.skip()`: ends the case with the outcome `skip`.

    It is a `BaseException`, so that an `except Exception` in a task does not swallow it.
    """

    def __init__(self, reason: str) -> None:
        if not isinstance(reason, str):
            raise misuse(
                TypeError(f"ctx.skip: reason must be a string, got {describe_value(reason)}")
            )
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
        stack: str | None = "".join(
            traceback.format_exception(
                type(error), error, _visible_traceback(error.__traceback__), chain=False
            )
        )
    except Exception:
        stack = None
    cause: ErrorInfo | None = None
    if depth < _MAX_CAUSE_DEPTH:
        behind = _behind(error)
        if isinstance(behind, BaseException):
            cause = to_error_info(behind, depth + 1)
    return ErrorInfo(name=name, message=message, stack=stack, cause=cause)


def _visible_traceback(source: TracebackType | None) -> TracebackType | None:
    """Keep user frames without mutating the exception's original traceback."""
    frames: list[TracebackType] = []
    while source is not None:
        if not source.tb_frame.f_locals.get("__tracebackhide__", False):
            frames.append(source)
        source = source.tb_next
    result: TracebackType | None = None
    for frame in reversed(frames):
        result = TracebackType(result, frame.tb_frame, frame.tb_lasti, frame.tb_lineno)
    return result
