"""Replay-generated validation errors are setup misuse, not model quality failures."""

import inspect
from collections.abc import Callable
from functools import wraps
from typing import ParamSpec, TypeVar

from trialkit.core.adapter import misuse
from trialkit.core.util import describe_value, error_message

_P = ParamSpec("_P")
_R = TypeVar("_R")


def misuse_error(message: str) -> TypeError:
    return misuse(TypeError(message))


def failure_diagnostic(error: BaseException) -> str:
    """Bound retained text without letting formatting replace an active exception."""
    kind = type(error).__name__[:64]
    try:
        return f"{kind}: {error_message(error)[:256]}"
    except BaseException:
        return kind


def validate_keywords(function: Callable[_P, _R]) -> Callable[_P, _R]:
    """Keep native signatures while classifying unknown factory keywords as misuse."""
    names = inspect.signature(function).parameters

    @wraps(function)
    def wrapped(*args: _P.args, **kwargs: _P.kwargs) -> _R:
        for name in kwargs:
            if name not in names:
                raise misuse_error(
                    f"{function.__name__}: {describe_value(name)} is not an option; "
                    "remove it or use a documented keyword option"
                )
        return function(*args, **kwargs)

    return wrapped
