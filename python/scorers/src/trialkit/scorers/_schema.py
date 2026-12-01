"""A scorer for a callable output validator."""

from __future__ import annotations

import inspect
from collections.abc import Callable, Mapping
from typing import Any

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.adapter import misuse
from trialkit.core.internal import call_in_thread
from trialkit.core.util import describe_value

from ._common import pick


def schema(
    *,
    schema: Callable[[Any], Any],
    name: str = "schema",
    output: Callable[[Any], Any] | None = None,
) -> Scorer[Any, Any, Any]:
    """Validate the selected output with a plain or async callable.

    A result with `issues=None`, or a `value` and no `issues`, passes.
    A list or tuple of valid issues in `issues` fails. Read results by mapping keys or attributes;
    any other result is misuse. Validator exceptions use the normal infrastructure/quality rule.
    """
    if not callable(schema):
        raise TypeError(f"{name}: schema must be a validator callable")
    validator = schema

    @scorer(name=name, version="2")
    async def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        if inspect.iscoroutinefunction(validator):
            value = raw if output is None else await call_in_thread(lambda: pick(raw, output))
            result = validator(value)
        else:
            result = await call_in_thread(lambda: validator(pick(raw, output)))
        if inspect.isawaitable(result):
            result = await result
        issues = _issues(name, result)
        if issues is None:
            return ScoreValue(1, passed=True, reason="expected output to match the schema; it does")
        count = "1 issue" if len(issues) == 1 else f"{len(issues)} issues"
        more = f"; and {len(issues) - 5} more" if len(issues) > 5 else ""
        shown = "; ".join(_describe(issue) for issue in issues[:5])
        reason = f"expected output to match the schema; {count}: {shown}{more}"
        return ScoreValue(0, passed=False, reason=reason)

    return compare


_MISSING = object()


def _read(source: Any, name: str, default: Any = None) -> Any:
    """A key of a mapping, or an attribute of another object; `default` when it has none.

    A result is read by its shape, not by its class: a validator may return a dict or an object of
    its own class, and an attribute may be a property.
    """
    if isinstance(source, Mapping):
        return source.get(name, default)
    return getattr(source, name, default)


def _issues(name: str, result: Any) -> list[Any] | None:
    """The issues of a failed validation, or `None` for a success.

    A result needs an `issues` or a `value`. When `issues` is not `None`, it is a list of objects
    that have a string `message`. Any other result is misuse: a validator that is wrong.
    """
    issues = _read(result, "issues", _MISSING)
    if issues is None or (issues is _MISSING and _read(result, "value", _MISSING) is not _MISSING):
        return None
    if isinstance(issues, list | tuple) and all(_is_issue(issue) for issue in issues):
        return list(issues)
    raise misuse(
        TypeError(
            f"{name}: validator returned {describe_value(result)}; "
            "expected an object with issues or a value"
        )
    )


def _is_issue(issue: Any) -> bool:
    if not isinstance(_read(issue, "message"), str):
        return False
    path = _read(issue, "path")
    return path is None or (isinstance(path, list | tuple) and all(map(_is_segment, path)))


def _is_segment(part: Any) -> bool:
    key = _read(part, "key", part)
    return isinstance(key, str | int | float) and not isinstance(key, bool)


def _describe(issue: Any) -> str:
    path = ".".join(str(_read(part, "key", part)) for part in _read(issue, "path") or ())
    message = _read(issue, "message")
    return f"{path}: {message}" if path else message
