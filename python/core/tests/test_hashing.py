import decimal
import json
from pathlib import Path
from typing import Any, TypedDict

import pytest

from trialkit.core import Dataset, EvalCase, canonical_json, dataset_hash
from trialkit.core.hashing import hash_cases


def read_spec(path: str) -> Any:
    return json.loads((Path(__file__).resolve().parents[3] / "spec" / path).read_text("utf-8"))


class CanonicalCase(TypedDict):
    value: Any
    canonical: str


_NUMBERS: list[CanonicalCase] = read_spec("fixtures/numbers.json")["cases"]
_CANONICAL = read_spec("fixtures/canonical-json.json")
_HASH = read_spec("fixtures/dataset-hash.json")


@pytest.mark.parametrize("case", _NUMBERS, ids=lambda c: c["canonical"])
def test_formats_numbers_like_ecmascript(case: CanonicalCase) -> None:
    assert canonical_json(case["value"]) == case["canonical"]


def test_formats_numbers_the_same_in_any_decimal_context() -> None:
    with decimal.localcontext(decimal.Context(prec=5)):
        for case in _NUMBERS:
            assert canonical_json(case["value"]) == case["canonical"]


@pytest.mark.parametrize("case", _CANONICAL["cases"], ids=lambda c: c["canonical"])
def test_formats_strings_and_objects_like_typescript(case: CanonicalCase) -> None:
    assert canonical_json(case["value"]) == case["canonical"]


@pytest.mark.parametrize("text", _CANONICAL["invalid"])
def test_rejects_lone_surrogates(text: str) -> None:
    with pytest.raises(TypeError, match="lone surrogate"):
        canonical_json(text)
    with pytest.raises(TypeError, match="lone surrogate"):
        canonical_json({text: 1})


def test_hash_of_the_cases_of_the_shared_fixture() -> None:
    assert hash_cases(_HASH["dataset"]["cases"]) == _HASH["hash"]
    assert canonical_json(_HASH["dataset"]["cases"]) == _HASH["canonical"]


def test_dataset_hash_equals_the_hash_of_the_same_cases_as_mappings() -> None:
    # The cases `a` and `b` of the shared fixture. Case `c` has `expected: null`, which an
    # `EvalCase` cannot say: `expected=None` means that the case has no expected value.
    a, b, _ = _HASH["dataset"]["cases"]
    dataset = Dataset(
        id="any id",
        cases=[
            EvalCase(id="a", input=a["input"], expected=a["expected"], tags=tuple(a["tags"])),
            EvalCase(id="b", input=b["input"], metadata=b["metadata"]),
        ],
    )
    assert dataset_hash(dataset) == hash_cases([a, b])


def test_dataset_hash_has_the_fields_that_a_case_has() -> None:
    case = EvalCase(
        id="a",
        input={"x": 1},
        expected="b",
        tags=["t"],
        metadata={"k": 3},
        skip="not ready",
        xfail="bug",
    )
    full = {
        "id": "a",
        "input": {"x": 1},
        "expected": "b",
        "tags": ["t"],
        "metadata": {"k": 3},
        "skip": "not ready",
        "xfail": "bug",
    }
    assert dataset_hash(Dataset(id="d", cases=[case])) == hash_cases([full])


def test_dataset_hash_leaves_out_a_field_that_has_no_value() -> None:
    bare = EvalCase(id="a", input="x")
    assert dataset_hash(Dataset(id="d", cases=[bare])) == hash_cases([{"id": "a", "input": "x"}])


def test_dataset_hash_keeps_a_none_input_as_null() -> None:
    dataset = Dataset(id="d", cases=[EvalCase(id="a", input=None)])
    assert dataset_hash(dataset) == hash_cases([{"id": "a", "input": None}])


def test_dataset_hash_ignores_the_dataset_id_and_key_order_but_not_the_content() -> None:
    one = Dataset(id="a", cases=[EvalCase(id="1", input={"x": 1, "y": 2})])
    two = Dataset(id="b", cases=[EvalCase(id="1", input={"y": 2, "x": 1})])
    other = Dataset(id="a", cases=[EvalCase(id="1", input={"x": 1, "y": 3})])
    assert dataset_hash(one) == dataset_hash(two)
    assert dataset_hash(one) != dataset_hash(other)


def test_a_changed_skip_or_xfail_mark_changes_the_hash() -> None:
    plain = Dataset(id="d", cases=[EvalCase(id="a", input="x")])
    skipped = Dataset(id="d", cases=[EvalCase(id="a", input="x", skip="later")])
    marked = Dataset(id="d", cases=[EvalCase(id="a", input="x", xfail="bug")])
    assert len({dataset_hash(plain), dataset_hash(skipped), dataset_hash(marked)}) == 3


@pytest.mark.parametrize("value", [float("nan"), object(), b"ab", {1, 2}, {1: "a"}, 10**400])
def test_rejects_values_that_are_not_json_values(value: object) -> None:
    with pytest.raises(TypeError, match="canonical_json"):
        canonical_json(value)
    with pytest.raises(TypeError, match="canonical_json"):
        dataset_hash(Dataset(id="d", cases=[EvalCase(id="a", input=value)]))
