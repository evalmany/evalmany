from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING, Any

from trialkit.core._definitions import InputlessDataset
from trialkit.core._jsontext import (
    CONFIG_LEVELS,
    RUN_VALUE_LEVELS,
    InvalidJson,
    json_problem,
    snapshot_json,
)
from trialkit.core._util import canonical_json, sha256_hex

if TYPE_CHECKING:
    from trialkit.core._definitions import Dataset, EvalCase

# The fields of a case that the hash covers, in the order of the dataclass.
_FIELDS = ("id", "input", "expected", "tags", "metadata", "skip", "xfail")


def dataset_hash(dataset: Dataset[Any, Any]) -> str:
    """`sha256:<hex>` of the canonical JSON of the cases of the dataset.

    The content of each case is `hashed_cases`. The dataset id is not part of the hash. A value
    that is not JSON raises a `TypeError` that names the place: `dataset.cases[2].input must be a
    JSON value: a Ticket is not a JSON value`.
    """
    __tracebackhide__ = True
    return dataset_digest(dataset)


def dataset_digest(
    dataset: Dataset[Any, Any],
    case_paths: Sequence[str] | None = None,
    *,
    expected_snapshot: dict[str, Any] | None = None,
) -> str:
    __tracebackhide__ = True
    return "sha256:" + sha256_hex(
        canonical_cases(dataset, case_paths=case_paths, expected_snapshot=expected_snapshot)
    )


def case_json_problem(value: object) -> str | None:
    """The hash's JSON rule for one case field, including the levels around it."""
    return json_problem(value, RUN_VALUE_LEVELS, canonical=True)


def canonical_cases(
    dataset: Dataset[Any, Any],
    first_index: int = 0,
    *,
    case_paths: Sequence[str] | None = None,
    expected_snapshot: dict[str, Any] | None = None,
) -> str:
    """The canonical JSON of `hashed_cases`, which `dataset_hash` hashes.

    A value that is not JSON raises the `TypeError` of `dataset_hash`. `first_index` is the index of
    the first case in the dataset that the message names.
    """
    __tracebackhide__ = True
    try:
        rows = hashed_cases(dataset)
        for row in rows:
            if "input" in row and (problem := case_json_problem(row["input"])):
                raise TypeError(f"canonical_json: {problem}")
            if "expected" in row:
                try:
                    expected = snapshot_json(row["expected"], RUN_VALUE_LEVELS)
                except InvalidJson as error:
                    raise TypeError(f"canonical_json: {error}") from None
                if problem := case_json_problem(expected):
                    raise TypeError(f"canonical_json: {problem}")
                row["expected"] = expected
                if expected_snapshot is not None:
                    expected_snapshot[row["id"]] = expected
        return canonical_json(rows)
    except TypeError as error:
        raise TypeError(_where(dataset, error, first_index, case_paths)) from None


def input_hash(value: Any) -> str:
    """`sha256:<hex>` of the canonical JSON of the input of a case: `CaseCompleted.inputHash`.

    TypeScript gives the same text for the same input (`spec/fixtures/input-hash.json`). A value
    that is not JSON raises the `TypeError` of `canonical_json`.
    """
    return "sha256:" + sha256_hex(canonical_json(value))


def config_hash(config: Mapping[str, Any]) -> str:
    """`sha256:<hex>` of the canonical JSON of the config of a run: `RunStarted.configHash`.

    TypeScript gives the same text for the same config (`spec/fixtures/config-hash.json`). The
    event holds the config, so the config has at most 499 levels of lists and dicts (see
    `CONFIG_LEVELS`). A value that is not JSON raises a `TypeError` that says why: `config must be
    JSON: NaN is not valid JSON`. A lone surrogate is such a value, because the hash needs the
    UTF-8 bytes of each string.
    """
    __tracebackhide__ = True
    problem = json_problem(config, CONFIG_LEVELS)
    if problem is not None:
        raise TypeError(f"config must be JSON: {problem}")
    try:
        return "sha256:" + sha256_hex(canonical_json(config))
    except TypeError as error:
        reason = str(error).removeprefix("canonical_json: ")
        raise TypeError(f"config must be JSON: {reason}") from None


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
    return [_case_content(case, with_input=with_input) for case in dataset.cases]


def _case_content(case: EvalCase[Any, Any], *, with_input: bool = True) -> dict[str, Any]:
    content: dict[str, Any] = {"id": case.id}
    if with_input:
        content["input"] = case.input
    for field in ("expected", "skip", "xfail"):
        if field == "expected" and not with_input:
            continue
        value = getattr(case, field)
        if value is not None:
            content[field] = value
    for field in ("tags", "metadata"):
        value = getattr(case, field)
        if value is not None and not (
            isinstance(value, Mapping | list | tuple) and len(value) == 0
        ):
            content[field] = value
    return content


def _where(
    dataset: Dataset[Any, Any],
    error: TypeError,
    first_index: int,
    case_paths: Sequence[str] | None,
) -> str:
    """The text of the error, with the case and the field whose value is not JSON."""
    with_input = not isinstance(dataset, InputlessDataset)
    for index, case in enumerate(dataset.cases):
        path = (
            case_paths[index] if case_paths is not None else f"dataset.cases[{first_index + index}]"
        )
        content = _case_content(case, with_input=with_input)
        for field in _FIELDS:
            if field not in content:
                continue
            if field in ("input", "expected"):
                problem_text = case_json_problem(content[field])
                if problem_text is not None:
                    return f"{path}.{field} must be a JSON value: {problem_text}"
            try:
                # The list and case around the field count toward the hash's depth limit.
                canonical_json([{field: content[field]}])
            except TypeError as problem:
                reason = str(problem).removeprefix("canonical_json: ")
                return f"{path}.{field} must be a JSON value: {reason}"
    return str(error)
