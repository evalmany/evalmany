"""`expand_cases`: one new case for each case and each transform."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, TypeVar

from trialkit.core import EvalCase, cases_from_rows
from trialkit.core.internal import is_well_formed, plain_result, require_plain_function
from trialkit.core.util import describe_value

from ._transforms import Transform

_WHO = "expand_cases"
_E = TypeVar("_E")


@dataclass(frozen=True, slots=True)
class _Checked:
    """The fields of a checked transform, read once: the loop uses what the checks saw."""

    place: str
    name: str
    version: str
    apply: Callable[[str], object]


def _check_transforms(transforms: object) -> list[_Checked]:
    """Raises a `TypeError` for a list that `expand_cases` cannot use, and returns what it read."""
    if not isinstance(transforms, list | tuple) or not transforms:
        raise TypeError(
            f"{_WHO}: transforms must be a non-empty list or tuple of transforms, "
            f"got {describe_value(transforms)}"
        )
    checked: list[_Checked] = []
    for index, transform in enumerate(transforms):
        place = f"{_WHO}: transforms[{index}]"
        if not isinstance(transform, Transform):
            raise TypeError(f"{place} must be a Transform, got {describe_value(transform)}")
        name, version, apply = transform.name, transform.version, transform.apply
        if not isinstance(name, str) or name == "" or "~" in name:
            raise TypeError(
                f'{place}.name must be a non-empty string without "~", got {describe_value(name)}'
            )
        if not isinstance(version, str) or version == "":
            raise TypeError(
                f"{place}.version must be a non-empty string, got {describe_value(version)}"
            )
        require_plain_function(f"{place}.apply", apply)
        checked.append(_Checked(place, name, version, apply))
    names: set[str] = set()
    for item in checked:
        if item.name in names:
            raise TypeError(
                f"{_WHO}: two transforms are named {describe_value(item.name)}; "
                "give each a different name"
            )
        names.add(item.name)
    return checked


def _row(case: EvalCase[Any, Any]) -> dict[str, Any]:
    """The case as a row for `cases_from_rows`. It reads each field once."""
    return {
        "id": case.id,
        "input": case.input,
        "expected": case.expected,
        "tags": case.tags,
        "metadata": case.metadata,
        "skip": case.skip,
        "xfail": case.xfail,
    }


def _checked_cases(cases: object) -> list[EvalCase[Any, Any]]:
    """The cases, checked by the rules of `cases_from_rows`. The first problem in order wins."""
    if not isinstance(cases, list | tuple):
        raise TypeError(f"{_WHO}: cases must be an array")
    rows: list[dict[str, Any]] = []
    for index, case in enumerate(cases):
        if not isinstance(case, EvalCase):
            # `cases_from_rows` reports the first problem of the rows before this one.
            if rows:
                cases_from_rows(rows, source=_WHO)
            raise TypeError(
                f"{_WHO}: row {index + 1}: dataset.cases[{index}] must be an EvalCase, "
                f"got {describe_value(case)}"
            )
        rows.append(_row(case))
    return cases_from_rows(rows, source=_WHO)


def _apply_to(case: EvalCase[Any, Any], text: str, checked: _Checked) -> object:
    """Call `apply`. An exception that it raises becomes one of the same class.

    The new message names the transform and the case, and the original is its `__cause__`. An
    interrupt and another `BaseException` stay as they are.
    """
    try:
        return checked.apply(text)
    except Exception as error:
        who = (
            f"{_WHO}: transform {describe_value(checked.name)} threw for case "
            f"{describe_value(case.id)}"
        )
        raise type(error)(f"{who}: {error}") from error


def _expand_one(case: EvalCase[Any, _E], text: str, checked: _Checked) -> EvalCase[str, _E]:
    output = plain_result(f"{checked.place}.apply", _apply_to(case, text, checked))
    if not isinstance(output, str) or not is_well_formed(output):
        raise TypeError(
            f"{_WHO}: transform {describe_value(checked.name)} must return a string without a "
            f"lone surrogate for case {describe_value(case.id)}, got {describe_value(output)}"
        )
    return EvalCase(
        id=f"{case.id}~{checked.name}",
        input=output,
        expected=case.expected,
        tags=[*case.tags, f"rt:transform:{checked.name}"],
        metadata={
            **case.metadata,
            "rt.source": case.id,
            "rt.transform": checked.name,
            "rt.transformVersion": checked.version,
        },
        skip=case.skip,
        xfail=case.xfail,
    )


def expand_cases(
    cases: Sequence[EvalCase[object, _E]], transforms: Sequence[Transform]
) -> list[EvalCase[str, _E]]:
    """Make one new case for each case and each transform, with no model call.

    For each case in order, one case for each transform in order. The new case has the id
    `<id>~<transform name>`, the input that `apply` gives, the tags of the case and
    `rt:transform:<name>`, and the metadata of the case with `rt.source` (its id), `rt.transform`
    and `rt.transformVersion`. `expected`, `skip` and `xfail` stay.

    The input of each case must be a string: map the text of a structured input to `input` first.
    A problem raises `TypeError` before any case is returned: the transforms are checked first,
    then the cases by the rules of `cases_from_rows`, then each input and each output, case by
    case. The call does not change `cases` or `transforms`.
    """
    checked = _check_transforms(transforms)
    expanded: list[EvalCase[str, _E]] = []
    for case in _checked_cases(cases):
        if not isinstance(case.input, str):
            raise TypeError(
                f"{_WHO}: case {describe_value(case.id)}: input must be a string, "
                f"got {describe_value(case.input)}; pass the text as the input"
            )
        expanded.extend(_expand_one(case, case.input, item) for item in checked)
    return expanded
