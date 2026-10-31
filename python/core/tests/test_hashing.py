import decimal
import json
from pathlib import Path
from typing import Any, TypedDict

import pytest

from trialkit.core import canonical_json, dataset_hash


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


def test_dataset_hash_matches_shared_fixture() -> None:
    assert dataset_hash(_HASH["dataset"]["cases"]) == _HASH["hash"]


@pytest.mark.parametrize("value", [float("nan"), object(), b"ab", {1, 2}, {1: "a"}, 10**400])
def test_rejects_values_that_are_not_json_values(value: object) -> None:
    with pytest.raises(TypeError, match="canonical_json"):
        canonical_json(value)
