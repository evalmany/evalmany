"""Errors: the infrastructure brand, the skip signal, and the description of a thrown error."""

from __future__ import annotations

import traceback
from typing import ClassVar

from trialkit.core.results import ErrorInfo
from trialkit.core.util import describe_value

# The brand is a plain attribute, not a class check: it survives a second copy of this package, and
# an error that another package defines can carry it as well.
_BRAND = "trialkit"
_MAX_CAUSE_DEPTH = 3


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


class SkipSignal(BaseException):
    """Raised by `ctx.skip()`: ends the case with the outcome `skip`.

    It is a `BaseException`, so that an `except Exception` in a subject does not swallow it.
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
