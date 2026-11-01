import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

from trialkit.core import Dataset, EvalCase, dataset_hash
from trialkit.core.hashing import hashed_cases
from trialkit.core.util import canonical_json, sha256_hex


def read_spec(path: str) -> Any:
    return json.loads((Path(__file__).resolve().parents[3] / "spec" / path).read_text("utf-8"))


_HASH = read_spec("fixtures/dataset-hash.json")


def _fixture_dataset() -> Dataset[Any, Any]:
    """The dataset of the shared fixture. A JSON `null` and an absent field are both `None`."""
    cases = [
        EvalCase(
            id=case["id"],
            input=case["input"],
            expected=case.get("expected"),
            tags=tuple(case.get("tags", ())),
            metadata=case.get("metadata", {}),
            skip=case.get("skip"),
            xfail=case.get("xfail"),
        )
        for case in _HASH["dataset"]["cases"]
    ]
    return Dataset(id=_HASH["dataset"]["id"], cases=cases)


def test_hash_of_the_dataset_of_the_shared_fixture() -> None:
    dataset = _fixture_dataset()
    assert canonical_json(hashed_cases(dataset)) == _HASH["canonical"]
    digest = hashlib.sha256(_HASH["canonical"].encode("utf-8")).hexdigest()
    assert f"sha256:{digest}" == _HASH["hash"]
    assert dataset_hash(dataset) == _HASH["hash"]


def test_dataset_hash_is_the_prefixed_sha256_of_the_canonical_json() -> None:
    dataset = _fixture_dataset()
    assert dataset_hash(dataset) == "sha256:" + sha256_hex(canonical_json(hashed_cases(dataset)))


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
    assert hashed_cases(Dataset(id="d", cases=[case])) == [
        {
            "id": "a",
            "input": {"x": 1},
            "expected": "b",
            "tags": ["t"],
            "metadata": {"k": 3},
            "skip": "not ready",
            "xfail": "bug",
        }
    ]


def test_dataset_hash_leaves_out_a_field_that_has_no_value() -> None:
    bare = EvalCase(id="a", input="x")
    assert hashed_cases(Dataset(id="d", cases=[bare])) == [{"id": "a", "input": "x"}]


@pytest.mark.parametrize("tags", [(), []])
def test_a_field_that_is_empty_hashes_like_an_absent_field(tags: Any) -> None:
    bare = Dataset(id="d", cases=[EvalCase(id="a", input="x")])
    empty = Dataset(id="d", cases=[EvalCase(id="a", input="x", tags=tags, metadata={})])
    assert dataset_hash(empty) == dataset_hash(bare)


@pytest.mark.parametrize("expected", [0, False, "", [], {}])
def test_an_expected_value_that_is_not_none_stays_in_the_hash(expected: Any) -> None:
    bare = Dataset(id="d", cases=[EvalCase(id="a", input="x")])
    given = Dataset(id="d", cases=[EvalCase(id="a", input="x", expected=expected)])
    assert hashed_cases(given) == [{"id": "a", "input": "x", "expected": expected}]
    assert dataset_hash(given) != dataset_hash(bare)


def test_dataset_hash_keeps_a_none_input_as_null() -> None:
    dataset = Dataset(id="d", cases=[EvalCase(id="a", input=None)])
    assert canonical_json(hashed_cases(dataset)) == '[{"id":"a","input":null}]'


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
def test_rejects_a_dataset_whose_values_are_not_json_values(value: object) -> None:
    with pytest.raises(TypeError, match=r"^dataset\.cases\[0\]\.input must be a JSON value: "):
        dataset_hash(Dataset(id="d", cases=[EvalCase(id="a", input=value)]))


@dataclass
class Ticket:
    text: str


@pytest.mark.parametrize(
    ("fields", "path", "kind"),
    [
        ({"input": Ticket("x")}, "input", "Ticket"),
        ({"input": "x", "expected": Ticket("x")}, "expected", "Ticket"),
        ({"input": "x", "metadata": {"ticket": Ticket("x")}}, "metadata", "Ticket"),
        ({"input": "x", "skip": b"later"}, "skip", "bytes"),
        ({"input": "x", "xfail": b"bug"}, "xfail", "bytes"),
    ],
)
def test_names_the_case_and_the_field_of_a_value_that_is_not_json(
    fields: dict[str, Any], path: str, kind: str
) -> None:
    cases = [
        EvalCase(id="first", input="fine"),
        EvalCase(id="second", input={"also": [1, 2.5, None]}),
        EvalCase(id="bad", **fields),
    ]

    with pytest.raises(TypeError) as raised:
        dataset_hash(Dataset(id="d", cases=cases))

    assert str(raised.value) == (
        f"dataset.cases[2].{path} must be a JSON value: a {kind} is not a JSON value"
    )


def test_names_a_lone_surrogate_in_an_input() -> None:
    # The reason is the same text in TypeScript, so a shared fixture can pin it.
    dataset = Dataset(id="d", cases=[EvalCase(id="a", input="cut \ud83d")])

    with pytest.raises(TypeError) as raised:
        dataset_hash(dataset)

    assert str(raised.value) == (
        "dataset.cases[0].input must be a JSON value: a string has a lone surrogate"
    )
