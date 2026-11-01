"""Errors: the infrastructure and misuse brands, the skip signal, and the error description."""

from __future__ import annotations

import traceback
from typing import ClassVar, TypeVar

from trialkit.core.results import ErrorInfo
from trialkit.core.util import describe_value

# The brand is a plain attribute, not a class check: it survives a second copy of this package, and
# an error that another package defines can carry it as well.
_BRAND = "trialkit"
_MAX_CAUSE_DEPTH = 3

E = TypeVar("E", bound=BaseException)


class InfrastructureError(Exception):
    """An error about infrastructure (a timeout, a 5xx reply, an unreadable reply), not quality.

    Core ends a trial in `error` for any exception. It never reads the brand: the brand tells
    reporters and adapters which errors are about infrastructure. Raise it with `from` to keep the
    cause: `raise InfrastructureError("judge returned 503") from error`.
    """

    trialkit: ClassVar[str] = "infrastructure"


def is_infrastructure_error(value: object) -> bool:
    """True when the value has the infrastructure brand. It checks the brand, not the class."""
    try:
        return bool(getattr(value, _BRAND, None) == "infrastructure")
    except Exception:
        return False


def misuse(error: E) -> E:
    """Brands an error that core makes about a wrong call, and returns it.

    A wrong call is a mistake in the test or in the eval, not a quality result and not an
    infrastructure problem: `run` with an input that is not JSON, a `score` that nobody awaited, a
    scorer that is not valid, a bad value for `ctx.attach`. The trial ends in `error`, as for any
    exception, and a runner adapter shows the test error with the class of the error (a
    `TypeError`), and not as an `InfrastructureError`. An error that the task, a scorer or the body
    raises itself has no brand, because core did not make it.
    """
    setattr(error, _BRAND, "misuse")
    return error


def is_misuse(value: object) -> bool:
    """True when `misuse` branded the value. It checks the brand, not the class."""
    try:
        return bool(getattr(value, _BRAND, None) == "misuse")
    except Exception:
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
