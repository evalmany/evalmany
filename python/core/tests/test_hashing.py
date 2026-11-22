import hashlib
import inspect
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Any

import pytest

from python.core.tests.support import assert_frames_of_core_are_hidden, nested, revive
from trialkit.core import Dataset, EvalCase, dataset_hash
from trialkit.core._hashing import canonical_cases, config_hash, hashed_cases
from trialkit.core._jsontext import CONFIG_LEVELS, MAX_DEPTH, TOO_DEEP
from trialkit.core.util import canonical_json, sha256_hex


def read_spec(path: str) -> Any:
    return json.loads((Path(__file__).resolve().parents[3] / "spec" / path).read_text("utf-8"))


_HASH = read_spec("fixtures/dataset-hash.json")


def _dataset_of(block: dict[str, Any]) -> Dataset[Any, Any]:
    """The dataset of a block of the fixture. A JSON `null` and an absent field are both `None`."""
    cases = [
        EvalCase(
            id=case["id"],
            input=case.get("input"),
            expected=case.get("expected"),
            tags=case.get("tags"),
            metadata=case.get("metadata"),
            skip=case.get("skip"),
            xfail=case.get("xfail"),
        )
        for case in revive(block["cases"])
    ]
    return Dataset(id=block.get("id"), cases=cases)


def _fixture_dataset() -> Dataset[Any, Any]:
    return _dataset_of(_HASH["dataset"])


def test_hash_of_the_dataset_of_the_shared_fixture() -> None:
    dataset = _fixture_dataset()
    assert canonical_json(hashed_cases(dataset)) == _HASH["canonical"]
    digest = hashlib.sha256(_HASH["canonical"].encode("utf-8")).hexdigest()
    assert f"sha256:{digest}" == _HASH["hash"]
    assert dataset_hash(dataset) == _HASH["hash"]


def test_a_field_that_is_null_has_no_value_as_an_absent_field_has_none() -> None:
    block = _HASH["nullFields"]
    dataset = _dataset_of(block["dataset"])

    assert canonical_json(hashed_cases(dataset)) == block["canonical"]
    assert dataset_hash(dataset) == block["hash"]


@pytest.mark.parametrize("row", _HASH["invalid"]["cases"], ids=lambda row: row["why"])
def test_dataset_hash_refuses_what_the_fixture_refuses_with_the_place_and_the_reason(
    row: dict[str, Any],
) -> None:
    with pytest.raises(TypeError) as raised:
        dataset_hash(_dataset_of(row["dataset"]))

    assert str(raised.value) == row["error"]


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


def test_canonical_cases_is_the_text_that_the_hash_covers() -> None:
    dataset = _fixture_dataset()

    assert dataset_hash(dataset) == "sha256:" + sha256_hex(canonical_cases(dataset))
    assert canonical_cases(dataset) == canonical_json(hashed_cases(dataset))


@pytest.mark.parametrize("first_index", [0, 4, 7])
def test_canonical_cases_names_the_first_case_by_the_index_that_the_caller_gives(
    first_index: int,
) -> None:
    dataset = Dataset(id="d", cases=[EvalCase(id="a", input=float("nan"))])

    with pytest.raises(TypeError) as raised:
        canonical_cases(dataset, first_index)

    assert str(raised.value) == (
        f"dataset.cases[{first_index}].input must be a JSON value: NaN is not valid JSON"
    )


def test_canonical_cases_counts_on_from_the_first_index() -> None:
    cases = [EvalCase(id="a", input="fine"), EvalCase(id="b", input=Ticket("x"))]

    with pytest.raises(TypeError) as raised:
        canonical_cases(Dataset(id="d", cases=cases), 5)

    assert str(raised.value) == (
        "dataset.cases[6].input must be a JSON value: a Ticket is not a JSON value"
    )


# --- config_hash ---------------------------------------------------------------------------------

CONFIG = {"model": "openai:gpt-5", "effort": "low", "tools": ["search", "calc"], "n": 2}


def test_config_hash_is_the_prefixed_sha256_of_the_canonical_json() -> None:
    assert canonical_json(CONFIG) == (
        '{"effort":"low","model":"openai:gpt-5","n":2,"tools":["search","calc"]}'
    )
    assert config_hash(CONFIG) == "sha256:" + sha256_hex(canonical_json(CONFIG))
    # The digest of `{}` is the SHA-256 of the two bytes `{}`, as `input-hash.json` has it.
    assert config_hash({}) == (
        "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
    )


def test_config_hash_does_not_depend_on_the_order_of_the_keys() -> None:
    one = {"model": "m", "options": {"effort": "low", "n": 1}}
    other = {"options": {"n": 1, "effort": "low"}, "model": "m"}

    assert list(one) != list(other)
    assert config_hash(one) == config_hash(other)


@pytest.mark.parametrize(
    "changed",
    [
        {**CONFIG, "model": "openrouter:z-ai/glm-5.3-flash"},
        {**CONFIG, "extra": None},
        {**CONFIG, "tools": ["calc", "search"]},
        {**CONFIG, "n": "2"},
        {**CONFIG, "n": 2.5},
        {"model": "openai:gpt-5", "effort": "low", "tools": ["search", "calc"]},
    ],
    ids=["a value", "a key", "the order of a list", "a type", "a number", "a missing key"],
)
def test_config_hash_changes_with_the_content(changed: dict[str, Any]) -> None:
    assert config_hash(changed) != config_hash(CONFIG)


def test_config_hash_gives_the_json_that_a_value_writes_one_hash() -> None:
    # JavaScript has one kind of number, and JSON has no tuple.
    assert config_hash({"t": 1.0, "k": ("a", "b")}) == config_hash({"t": 1, "k": ["a", "b"]})
    assert config_hash({"z": -0.0}) == config_hash({"z": 0})


@pytest.mark.parametrize(
    ("value", "reason"),
    [
        (float("nan"), "NaN is not valid JSON"),
        (float("inf"), "Infinity is not valid JSON"),
        (float("-inf"), "-Infinity is not valid JSON"),
        ("cut \ud83d", "a string has a lone surrogate"),
        ({"\ud83d": 1}, "a string has a lone surrogate"),
        ({1, 2}, "a set is not a JSON value"),
        (b"ab", "a bytes is not a JSON value"),
        (Ticket("x"), "a Ticket is not a JSON value"),
        ({1: "a"}, "an object key must be a string, not an int"),
    ],
    ids=lambda value: type(value).__name__,
)
@pytest.mark.parametrize("where", ["a member", "an item of a list"])
def test_config_hash_refuses_a_value_that_is_not_json_and_says_why(
    where: str, value: Any, reason: str
) -> None:
    config = {"k": value} if where == "a member" else {"k": [1, value]}

    with pytest.raises(TypeError) as raised:
        config_hash(config)

    assert str(raised.value) == f"config must be JSON: {reason}"
    assert_frames_of_core_are_hidden(raised.value)


def test_config_hash_refuses_a_number_that_javascript_cannot_hold() -> None:
    # Python has integers of any size, and JavaScript reads one that no double holds as `Infinity`.
    # The reason is that text, not the digits of the int, also for an int that `str` cannot print.
    for big, reason in ((10**400, "Infinity"), (-(10**400), "-Infinity"), (10**5000, "Infinity")):
        with pytest.raises(TypeError) as raised:
            config_hash({"big": big})

        assert str(raised.value) == f"config must be JSON: {reason} is not valid JSON"


def test_config_hash_takes_a_value_that_the_event_can_hold_and_refuses_one_more_level() -> None:
    deepest = MAX_DEPTH - CONFIG_LEVELS

    assert config_hash(nested(deepest, "objects")).startswith("sha256:")
    with pytest.raises(TypeError) as raised:
        config_hash(nested(deepest + 1, "objects"))
    assert str(raised.value) == f"config must be JSON: {TOO_DEEP}"


def test_config_hash_names_a_cycle_instead_of_reporting_depth() -> None:
    config: dict[str, Any] = {}
    config["self"] = config

    with pytest.raises(TypeError) as raised:
        config_hash(config)

    assert str(raised.value) == "config must be JSON: a value contains a cycle"


def test_config_hash_does_not_use_the_stack_of_the_caller_for_each_level() -> None:
    limit = sys.getrecursionlimit()
    sys.setrecursionlimit(len(inspect.stack(0)) + 60)
    try:
        assert config_hash(nested(MAX_DEPTH - CONFIG_LEVELS, "objects")).startswith("sha256:")
        with pytest.raises(TypeError, match=TOO_DEEP):
            config_hash(nested(100_000, "objects"))
    finally:
        sys.setrecursionlimit(limit)


@pytest.mark.parametrize("row", _HASH["pythonMappings"], ids=lambda row: row["why"])
def test_python_read_only_mapping_fields_follow_the_shared_json_rule(
    row: dict[str, Any],
) -> None:
    fields: dict[str, Any] = {"input": "x", row["field"]: MappingProxyType(row["value"])}
    dataset: Dataset[Any, Any] = Dataset(cases=[EvalCase(id="a", **fields)])
    if "error" in row:
        with pytest.raises(TypeError) as caught:
            dataset_hash(dataset)
        assert str(caught.value) == row["error"]
    else:
        assert canonical_cases(dataset) == row["canonical"]
        assert dataset_hash(dataset) == row["hash"]
