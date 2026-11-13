"""The evidence of a metric template: what each field must be, and the text that it becomes."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from trialkit.core.errors import misuse
from trialkit.core.util import canonical_json, describe_value, trim_text

# The name of these rules. A metric judge records it as `evidence` in its settings, so that a
# change of a rule shows in `settingsHash`. Change it with the rules, in both languages.
EVIDENCE_RULE = "fields@1"

# What a mapping gives for a field that is not there; a message shows it as `undefined`, as in
# TypeScript.
_MISSING: Any = object()
# Canonical JSON cannot write a lone surrogate. Python holds a valid pair as one code point, so a
# surrogate in a `str` is always a lone one.
_LONE_SURROGATE = re.compile(r"[\ud800-\udfff]")

_Refuse = Callable[[str, str, object], TypeError]
_Read = Callable[[str, object, _Refuse], str]


def _nonblank(field: str, value: object, refuse: _Refuse) -> str:
    if not isinstance(value, str) or not trim_text(value):
        raise refuse(f"evidence.{field}", "a nonblank string", value)
    return value


def _string(field: str, value: object, refuse: _Refuse) -> str:
    if not isinstance(value, str):
        raise refuse(f"evidence.{field}", "a string", value)
    return value


def _sources(field: str, value: object, refuse: _Refuse) -> str:
    if not isinstance(value, list | tuple):
        raise refuse(f"evidence.{field}", "an array of strings", value)
    for index, item in enumerate(value):
        if not isinstance(item, str):
            raise refuse(f"evidence.{field}[{index}]", "a string", item)
        if _LONE_SURROGATE.search(item):
            raise refuse(f"evidence.{field}[{index}]", "a string without a lone surrogate", item)
    return canonical_json([{"id": number, "text": text} for number, text in enumerate(value, 1)])


# How each field of a metric template is read (spec/judge-templates/README.md). The keys are the
# evidence fields that a template can name, in the order of the specification.
_READERS: Mapping[str, _Read] = {
    "request": _nonblank,
    "answer": _string,
    "sources": _sources,
    "reference": _nonblank,
}
EVIDENCE_FIELDS: tuple[str, ...] = tuple(_READERS)


def read_evidence(
    version: str, fields: Sequence[str], evidence: object, case_id: str
) -> dict[str, str]:
    """The text of each field of a metric template, in the order of `fields`.

    `evidence` must be a mapping. A key that is not in `fields` is ignored. The first problem
    raises a misuse error that names the metric `version`, the place, the case and the value, so
    that the trial ends in `error` before the model call.
    """

    def refuse(place: str, rule: str, value: object) -> TypeError:
        shown = "undefined" if value is _MISSING else describe_value(value)
        return misuse(
            TypeError(
                f"metric_judge: {version}: {place} must be {rule} for case {case_id}, got {shown}"
            )
        )

    if not isinstance(evidence, Mapping):
        raise refuse("the evidence", "an object", evidence)
    return {
        field: _READERS[field](field, evidence.get(field, _MISSING), refuse) for field in fields
    }


def reference_needed(version: str, case_id: str) -> TypeError:
    """The misuse error for a case without `expected`, when the metric takes a `reference`.

    `None` is `expected` not given: a case with `expected=None` is the same as a case without it.
    """
    return misuse(
        TypeError(
            f"metric_judge: {version}: evidence.reference needs an expected value for case "
            f"{case_id}, got undefined"
        )
    )
