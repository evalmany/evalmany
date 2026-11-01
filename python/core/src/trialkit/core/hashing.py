from __future__ import annotations

from typing import TYPE_CHECKING, Any

from trialkit.core.definitions import InputlessDataset
from trialkit.core.util import canonical_json, sha256_hex

if TYPE_CHECKING:
    from trialkit.core.definitions import Dataset, EvalCase

# The fields of a case that the hash covers, in the order of the dataclass.
_FIELDS = ("id", "input", "expected", "tags", "metadata", "skip", "xfail")


def dataset_hash(dataset: Dataset[Any, Any]) -> str:
    """`sha256:<hex>` of the canonical JSON of the cases of the dataset.

    The content of each case is `hashed_cases`. The dataset id is not part of the hash. A value
    that is not JSON raises a `TypeError` that names the place: `dataset.cases[2].input must be a
    JSON value: a Ticket is not a JSON value`.
    """
    __tracebackhide__ = True
    try:
        text = canonical_json(hashed_cases(dataset))
    except TypeError as error:
        raise TypeError(_where(dataset, error)) from None
    return "sha256:" + sha256_hex(text)


def input_hash(value: Any) -> str:
    """`sha256:<hex>` of the canonical JSON of the input of a case: `CaseCompleted.inputHash`.

    TypeScript gives the same text for the same input (`spec/fixtures/input-hash.json`). A value
    that is not JSON raises the `TypeError` of `canonical_json`.
    """
    return "sha256:" + sha256_hex(canonical_json(value))


def hashed_cases(dataset: Dataset[Any, Any]) -> list[dict[str, Any]]:
    """The content of each case that the dataset hash covers.

    A case has `id`, `input`, `expected`, `tags`, `metadata`, `skip` and `xfail`. A field that has
    no value is left out, so an absent field and an empty one hash alike: `expected`, `skip` or
    `xfail` that is `None`, and `tags` or `metadata` that is empty. TypeScript leaves out the same
    fields (`expected: null`, `[]` and `{}` there), so a dataset has one hash in both languages.
    Any other value stays, an `input` that is `None` included. The dataset of the test form
    (`InputlessDataset`) has no `input` and no `expected`: its cases are an `id` and marks.
    """
    with_input = not isinstance(dataset, InputlessDataset)
    return [_case_content(case, with_input) for case in dataset.cases]


def _case_content(case: EvalCase[Any, Any], with_input: bool = True) -> dict[str, Any]:
    content: dict[str, Any] = {"id": case.id}
    if with_input:
        content["input"] = case.input
    for field in ("expected", "skip", "xfail"):
        if getattr(case, field) is not None and (with_input or field != "expected"):
            content[field] = getattr(case, field)
    for field in ("tags", "metadata"):
        if getattr(case, field):
            content[field] = getattr(case, field)
    return content


def _where(dataset: Dataset[Any, Any], error: TypeError) -> str:
    """The text of the error, with the case and the field whose value is not JSON."""
    with_input = not isinstance(dataset, InputlessDataset)
    for index, case in enumerate(dataset.cases):
        content = _case_content(case, with_input)
        for field in _FIELDS:
            if field not in content:
                continue
            try:
                # The field is a member of its case, and the case is an item of the list, as in the
                # text of the hash, so that the two levels count for the limit of the depth.
                canonical_json([{field: content[field]}])
            except TypeError as problem:
                reason = str(problem).removeprefix("canonical_json: ")
                return f"dataset.cases[{index}].{field} must be a JSON value: {reason}"
    return str(error)
