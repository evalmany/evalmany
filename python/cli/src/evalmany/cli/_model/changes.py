"""What changed between two runs of a series: the trial policy, and the marked labels."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from evalmany.cli._history.types import RunPolicy
from evalmany.cli._model.value import apart, label_value
from evalmany.cli._util import label
from evalmany.core.util import canonical_json

_POLICY_FIELDS = ("trials", "verdict", "earlyStop", "errorRetries")


def policy_changes(before: RunPolicy, after: RunPolicy) -> list[dict[str, Any]]:
    """The fields of the trial policy whose values differ, compared as canonical JSON."""
    return [
        {"field": name, "previous": before[name], "latest": after[name]}  # type: ignore[literal-required]
        for name in _POLICY_FIELDS
        if canonical_json(before[name]) != canonical_json(after[name])  # type: ignore[literal-required]
    ]


def label_changes(
    before: Mapping[str, str], after: Mapping[str, str], names: Sequence[str]
) -> list[dict[str, str]]:
    """The named labels whose values differ.

    A label is the same when its text is the same, so `-` and `""` are values, and a missing label
    is not. A missing label shows as `-`. When the two texts would be the same, each shows as its
    exact text: `-` and `"-"`.
    """
    changes: list[dict[str, str]] = []
    for name in names:
        texts = apart(label_value(label(before, name)), label_value(label(after, name)))
        if texts is not None:
            changes.append({"label": name, "previous": texts[0], "latest": texts[1]})
    return changes
