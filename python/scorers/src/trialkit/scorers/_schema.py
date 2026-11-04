"""A scorer for a Standard Schema-style validator."""

from __future__ import annotations

import inspect
from collections.abc import Callable, Mapping
from typing import Any

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.util import call_in_thread

from ._common import pick


def schema(
    *, schema: Mapping[str, Any], name: str = "schema", output: Callable[[Any], Any] | None = None
) -> Scorer[Any, Any, Any]:
    standard = schema.get("~standard") if isinstance(schema, Mapping) else None
    validate = standard.get("validate") if isinstance(standard, Mapping) else None
    if not callable(validate):
        raise TypeError(
            f"{name}: schema must follow Standard Schema v1 "
            "(an object with a '~standard'.validate function)"
        )
    validator: Callable[[Any], Any] = validate

    @scorer(name=name, version="1")
    async def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        value = pick(raw, output)
        if inspect.iscoroutinefunction(validator):
            result = validator(value)
        else:
            result = await call_in_thread(lambda: validator(value))
        if inspect.isawaitable(result):
            result = await result
        issues = result.get("issues")
        if issues is None:
            return ScoreValue(1, passed=True, reason="expected output to match the schema; it does")
        shown = []
        for issue in issues[:5]:
            path = ".".join(
                str(part.get("key") if isinstance(part, Mapping) else part)
                for part in issue.get("path", [])
            )
            shown.append(f"{path}: {issue['message']}" if path else issue["message"])
        count = "1 issue" if len(issues) == 1 else f"{len(issues)} issues"
        more = f"; and {len(issues) - 5} more" if len(issues) > 5 else ""
        reason = f"expected output to match the schema; {count}: {'; '.join(shown)}{more}"
        return ScoreValue(0, passed=False, reason=reason)

    return compare
