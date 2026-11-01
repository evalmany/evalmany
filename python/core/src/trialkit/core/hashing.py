from __future__ import annotations

from typing import TYPE_CHECKING, Any

from trialkit.core.util import canonical_json, sha256_hex

if TYPE_CHECKING:
    from trialkit.core.definitions import Dataset, EvalCase


def dataset_hash(dataset: Dataset[Any, Any]) -> str:
    """`sha256:<hex>` of the canonical JSON of the cases of the dataset.

    The content of each case is `hashed_cases`. The dataset id is not part of the hash. A value
    that is not JSON raises a `TypeError`.
    """
    text = canonical_json(hashed_cases(dataset))
    return "sha256:" + sha256_hex(text)


def hashed_cases(dataset: Dataset[Any, Any]) -> list[dict[str, Any]]:
    """The content of each case that the dataset hash covers.

    A case has `id`, `input`, `expected`, `tags`, `metadata`, `skip` and `xfail`. A field that has
    no value is left out, so an absent field and an empty one hash alike: `expected`, `skip` or
    `xfail` that is `None`, and `tags` or `metadata` that is empty. TypeScript leaves out the same
    fields (`expected: null`, `[]` and `{}` there), so a dataset has one hash in both languages.
    Any other value stays, an `input` that is `None` included.
    """
    return [_case_content(case) for case in dataset.cases]


def _case_content(case: EvalCase[Any, Any]) -> dict[str, Any]:
    content: dict[str, Any] = {"id": case.id, "input": case.input}
    for field in ("expected", "skip", "xfail"):
        if getattr(case, field) is not None:
            content[field] = getattr(case, field)
    for field in ("tags", "metadata"):
        if getattr(case, field):
            content[field] = getattr(case, field)
    return content
