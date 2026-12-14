"""Validate cited labels against the evidence the model saw, not the raw case."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal

from trialkit.core import ScoreValue
from trialkit.core.internal import is_well_formed
from trialkit.core.util import describe_value, trim_text

from ._reply import fields_problem, reply_unreadable


@dataclass(frozen=True, slots=True)
class MatchPrompt:
    messages: tuple[str, str]
    mode: Literal["one", "all"]
    fields: Mapping[str, str]


def _read_matches(
    items: object, prompt: MatchPrompt, choices: Mapping[str, float]
) -> list[dict[str, Any]]:
    if not isinstance(items, list):
        raise reply_unreadable("judge", '"matches" must be an array')
    if prompt.mode == "one" and len(items) > 1:
        raise reply_unreadable("judge", '"matches" must contain at most one label')
    by_label: dict[str, dict[str, Any]] = {}
    for index, item in enumerate(items):
        where = f"matches[{index}]"
        if not isinstance(item, dict):
            raise reply_unreadable("judge", f"{where} must be an object")
        problem = fields_problem(item, ("label", "field", "quote"))
        if problem:
            raise reply_unreadable("judge", f"{where} {problem}")
        label, field, quote = item["label"], item["field"], item["quote"]
        if not isinstance(label, str) or label not in choices:
            raise reply_unreadable("judge", f"{where} has unknown label {describe_value(label)}")
        if label in by_label:
            raise reply_unreadable("judge", f"{where} has duplicate label {describe_value(label)}")
        if not isinstance(field, str) or field not in prompt.fields:
            raise reply_unreadable(
                "judge", f"{where} must cite a selected field, got {describe_value(field)}"
            )
        if not isinstance(quote, str) or not is_well_formed(quote) or not trim_text(quote):
            raise reply_unreadable("judge", f"{where}.quote must be nonblank, well-formed text")
        by_label[label] = {
            "label": label,
            "field": field,
            "quote": quote,
            "found": quote in prompt.fields[field],
        }
    return [by_label[label] for label in choices if label in by_label]


def match_score(
    payload: dict[str, Any],
    prompt: MatchPrompt,
    choices: Mapping[str, float],
    pass_by_label: Mapping[str, bool] | None,
    expected: list[str] | None,
) -> ScoreValue:
    matches = _read_matches(payload["matches"], prompt, choices)
    data: dict[str, Any] = {"matches": matches}
    if prompt.mode == "one" and matches:
        data["label"] = matches[0]["label"]
    value = min((choices[item["label"]] for item in matches), default=0.0)
    if expected is not None:
        data["expectedLabels"] = expected
        # Both lists are in choice order. Only a single match can accept alternatives.
        if prompt.mode == "one" and matches:
            passed = matches[0]["label"] in expected
        else:
            passed = [item["label"] for item in matches] == expected
    else:
        assert pass_by_label is not None
        passed = bool(matches) and all(pass_by_label[item["label"]] for item in matches)
    return ScoreValue(value, passed, payload["reason"], data)
