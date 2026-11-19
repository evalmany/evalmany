"""The scorer operation used by the differential runner."""

from __future__ import annotations

import inspect
import re
from typing import Any

from trialkit.core import EvalCase, TrialContext
from trialkit.core._errors import is_misuse
from trialkit.scorers import (
    edit_distance,
    exact,
    includes,
    numeric,
    regex,
    schema,
    set_match,
    tool_calls,
    tool_policy,
)

FACTORIES = {
    "exact": exact,
    "includes": includes,
    "numeric": numeric,
    "regex": regex,
    "editDistance": edit_distance,
    "setMatch": set_match,
    "toolCalls": tool_calls,
    "toolPolicy": tool_policy,
    "schema": schema,
}


async def score_request(row: dict[str, Any]) -> dict[str, Any]:
    try:
        settings = {
            {
                "ignoreCase": "ignore_case",
                "maxCalls": "max_calls",
                "allowRepeated": "allow_repeated",
                "maxConsecutive": "max_consecutive",
                "argsMatch": "args_match",
                "resultsMatch": "results_match",
            }.get(key, key): value
            for key, value in row.get("options", {}).items()
        }
        if settings.get("order") == "inOrder":
            settings["order"] = "in_order"
        if row["scorer"] == "regex":
            flags = settings.pop("flags", "")
            mask = sum({"i": re.I, "m": re.M, "s": re.S}[flag] for flag in flags)
            settings["pattern"] = re.compile(settings["pattern"], mask)
        if row["scorer"] == "schema":
            settings["schema"] = lambda _: row.get("validatorResult")
        scorer = FACTORIES[row["scorer"]](**settings)
        case: EvalCase[Any, Any] = EvalCase("c", "q", row.get("expected"))
        context = TrialContext("c", 1, lambda *_: None)
        for span in row.get("spans", []):
            context.span(span)
        result = scorer.score(case, row.get("output"), context)
        if inspect.isawaitable(result):
            result = await result
        return {"ok": {"value": result.value, "pass": result.passed, "reason": result.reason}}
    except Exception as error:
        # Only API spelling differs: the operation receives the language-neutral wire name.
        reason = (
            str(error)
            .replace('"in_order"', '"inOrder"')
            .replace("args_match", "argsMatch")
            .replace("results_match", "resultsMatch")
        )
        return {"error": {"kind": "misuse" if is_misuse(error) else "invalid", "reason": reason}}
