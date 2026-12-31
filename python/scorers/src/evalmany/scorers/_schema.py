"""A scorer for a callable output validator, a Pydantic v2 model class or a `TypeAdapter`."""

from __future__ import annotations

import inspect
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any, Protocol

from evalmany.core import (
    EvalCase,
    Scorer,
    ScoreValue,
    TrialContext,
    is_infrastructure_error,
    scorer,
)
from evalmany.core.adapter import misuse
from evalmany.core.internal import call_in_thread, js_number

from ._common import check_name, pick


class _PydanticModel(Protocol):
    """A Pydantic v2 model class, found by its method: evalmany does not import Pydantic."""

    def model_validate(self, obj: Any, /) -> Any: ...


class _PydanticAdapter(Protocol):
    """A Pydantic v2 `TypeAdapter`, found by its method."""

    def validate_python(self, value: Any, /) -> Any: ...


def schema(
    *,
    schema: Callable[[Any], Any] | _PydanticModel | _PydanticAdapter,
    name: str = "schema",
    output: Callable[[Any], Any] | None = None,
) -> Scorer[Any, Any, Any]:
    """Validate the selected output with a Pydantic model class, a `TypeAdapter` or a callable.

    A Pydantic `ValidationError` fails the score, with a path and a message for each error.
    A callable is plain or async. A result with `issues=None`, or a `value` and no `issues`,
    passes. A list or tuple of valid issues in `issues` fails. Read results by mapping keys or
    attributes; any other result is misuse. Validator exceptions use the normal
    infrastructure/quality rule.
    """
    check_name("schema", name)
    validator = _validator(name, schema)

    def validate(value: Any) -> ScoreValue | Awaitable[Any]:
        result = validator(pick(value, output))
        return result if inspect.isawaitable(result) else _score(name, result)

    @scorer(name=name, version="1")
    async def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        if inspect.iscoroutinefunction(validator):
            value = raw if output is None else await call_in_thread(lambda: pick(raw, output))
            result = await validator(value)
        else:
            checked = await call_in_thread(lambda: validate(raw))
            if not inspect.isawaitable(checked):
                return checked
            result = await checked
        return await call_in_thread(lambda: _score(name, result))

    return compare


def _validator(name: str, source: Any) -> Callable[[Any], Any]:
    """The callable that checks a value.

    A class with `model_validate` (a Pydantic model) or an object that is no class with
    `validate_python` (a `TypeAdapter`) is Pydantic. Any other callable is the validator itself.
    """
    method_name = "model_validate" if isinstance(source, type) else "validate_python"
    method = getattr(source, method_name, None)
    if callable(method):
        return _pydantic_result(name, method_name, method)
    if not callable(source):
        raise TypeError(
            f"{name}: schema must be a validator callable, a Pydantic v2 model class "
            "or a TypeAdapter"
        )
    return source  # type: ignore[no-any-return]


def _pydantic_result(
    name: str, method_name: str, validate: Callable[[Any], Any]
) -> Callable[[Any], Any]:
    """Turns a Pydantic validation into a result: the value, or the issues of its error."""

    def check(value: Any) -> dict[str, Any]:
        try:
            validated = validate(value)
        except Exception as error:
            errors = getattr(error, "errors", None)
            if type(error).__name__ != "ValidationError" or not callable(errors):
                raise
            issues = [
                {
                    "message": _read(item, "msg"),
                    "path": loc
                    if isinstance(loc := _read(item, "loc"), list | tuple)
                    else _MISSING,
                }
                for item in errors()
            ]
            return {"issues": issues}
        if inspect.isawaitable(validated):
            if inspect.iscoroutine(validated):
                validated.close()
            raise misuse(
                TypeError(
                    f"{name}: {method_name} returned an awaitable; pass a synchronous "
                    "Pydantic validator, or an async function that returns issues or a value"
                )
            )
        return {"value": validated}

    return check


def _score(name: str, result: Any) -> ScoreValue:
    summary = _summary(name, result)
    if summary is None:
        return ScoreValue(1, passed=True, reason="expected output to match the schema; it does")
    return ScoreValue(0, passed=False, reason=f"expected output to match the schema; {summary}")


_MISSING = object()
_MAX_ISSUES = 5
_REQUIRED = {
    "result": "an object with issues or a value",
    "issues": "an array or null",
    "issue": "an object with a string message",
    "path": "an array or null",
    "segment": "a property key or an object with a key",
}


class _InvalidResult(Exception):
    """A shape check failed, rather than a read of the validator's result."""


@dataclass(slots=True)
class _Location:
    field: str = "result"
    issue: int = 0
    segment: int = 0


def _read(source: Any, name: str, default: Any = None) -> Any:
    """A key of a mapping, or an attribute of another object; `default` when it has none.

    A result is read by its shape, not by its class: a validator may return a dict or an object of
    its own class, and an attribute may be a property.
    """
    if isinstance(source, dict):
        return dict.get(source, name, default)
    if isinstance(source, Mapping):
        try:
            return source[name]
        except KeyError as error:
            if type(error) is not KeyError or is_infrastructure_error(error):
                raise
            return default
    return getattr(source, name, default)


def _summary(name: str, result: Any) -> str | None:
    """Check all slots and retain only the reasons that will be displayed."""
    location = _Location()
    try:
        issues = _read(result, "issues", _MISSING)
        if issues is None:
            return None
        if issues is _MISSING:
            if _read(result, "value", _MISSING) is not _MISSING:
                return None
            raise _InvalidResult
        location.field = "issues"
        if not isinstance(issues, list | tuple):
            raise _InvalidResult
        count = len(issues)
        shown: list[str] = []
        for item in range(count):
            location.field = "issue"
            location.issue = item
            reason = _issue_reason(issues[item], location, show=item < _MAX_ISSUES)
            if reason is not None:
                shown.append(reason)
        more = f"; and {count - _MAX_ISSUES} more" if count > _MAX_ISSUES else ""
        noun = "issue" if count == 1 else "issues"
        return f"{count} {noun}: {'; '.join(shown)}{more}"
    except Exception as error:
        if is_infrastructure_error(error):
            raise
        field = location.field
        where = field
        if field in {"issue", "path", "segment"}:
            where = f"issues[{location.issue}]"
            if field != "issue":
                where += ".path"
            if field == "segment":
                where += f"[{location.segment}]"
        reason = f"{name}: validator returned invalid {where}; expected {_REQUIRED[field]}"
        raise misuse(TypeError(reason)) from (None if isinstance(error, _InvalidResult) else error)


def _issue_reason(issue: Any, location: _Location, *, show: bool) -> str | None:
    message = _read(issue, "message")
    if not isinstance(message, str):
        raise _InvalidResult
    location.field = "path"
    path = _read(issue, "path")
    if path is None:
        return message if show else None
    if not isinstance(path, list | tuple):
        raise _InvalidResult
    length = len(path)
    keys: list[str] | None = [] if show else None
    location.field = "segment"
    for segment in range(length):
        location.segment = segment
        part = path[segment]
        key = _read(part, "key", part)
        if not isinstance(key, str | int | float) or isinstance(key, bool):
            raise _InvalidResult
        if keys is not None:
            keys.append(key if isinstance(key, str) else js_number(key))
    if keys is None:
        return None
    return f"{'.'.join(keys)}: {message}" if length else message
