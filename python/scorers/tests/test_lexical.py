"""Shared reference values, lexical boundaries and scorer integration."""

from __future__ import annotations

import asyncio
import math
from collections.abc import Callable, Iterator, Sequence
from typing import Any

import pytest

from trialkit.core import Dataset, EvalCase, EvalDefinition, Scorer, run_eval
from trialkit.core.util import trim_text
from trialkit.scorers import _lexical, bleu, membership, rouge
from trialkit.scorers._common import ECMA_WHITESPACE
from trialkit.scorers._lexical import bleu_tokens, normalize_membership, rouge_tokens

from .support import read_fixture, score

FIXTURE = read_fixture("lexical.json")
VERSIONS = read_fixture("scorers.json")["versions"]
FACTORIES = [rouge, bleu, membership]
Factory = Callable[..., Scorer[Any, Any, Any]]


@pytest.mark.parametrize("row", FIXTURE["tokens"], ids=lambda row: row["why"])
def test_shared_tokens(row: dict[str, Any]) -> None:
    assert rouge_tokens(row["text"], stem=row["stem"]) == row["rouge"]
    assert bleu_tokens(row["text"]) == row["bleu"]
    assert normalize_membership(row["text"]) == row["normalized"]


@pytest.mark.parametrize("kind", ["rouge", "bleu", "membership"])
def test_shared_scores(kind: str) -> None:
    for row in FIXTURE[kind]:
        if kind == "rouge":
            judge = rouge(variant=row["variant"], stem=row["stem"])
        elif kind == "bleu":
            judge = bleu(weights=row.get("weights"), threshold=row.get("threshold", 0.5))
        else:
            judge = membership()
        result = score(judge, row["output"], row["expected"])
        assert judge.version == VERSIONS[kind]
        assert result.value == pytest.approx(row["value"], abs=1e-14), row["why"]
        assert result.passed is row["pass"], row["why"]
        assert result.reason is not None
        assert "expected" in result.reason
        if "reason" in row:
            assert result.value == row["value"], row["why"]
            assert result.reason == row["reason"], row["why"]
            run = asyncio.run(
                run_eval(
                    EvalDefinition(
                        name="bleu-boundary",
                        dataset=Dataset(cases=[EvalCase("boundary", "", row["expected"])]),
                        task=lambda _, *, selected=row["output"]: selected,
                        scorers=[judge],
                    )
                )
            )
            assert run.cases[0].outcome == ("pass" if row["pass"] else "fail")
            assert run.cases[0].trials[0].scores[0].value == row["value"]


@pytest.mark.parametrize("row", FIXTURE["weightSums"], ids=lambda row: str(row["weights"]))
def test_bleu_weights_sum_tolerance(row: dict[str, Any]) -> None:
    if row["accepted"]:
        bleu(weights=row["weights"])
    else:
        with pytest.raises(ValueError, match="weights must sum to 1"):
            bleu(weights=row["weights"])


def test_subnormal_brevity_penalty_is_kept() -> None:
    reference = " ".join(["x", *["y"] * 721])
    value = score(bleu(weights=[1]), "x", reference).value
    assert 0 < value < 1e-300


def test_checks_all_raw_membership_references_before_normalization_and_output() -> None:
    row = FIXTURE["membershipReferenceLimit"]
    oversized = row["text"] * row["count"] + row["suffix"]
    raw = FIXTURE["membershipRawPrecedence"]
    for references, error in (
        (["cat", oversized], "1000 tokens"),
        ([oversized, "cat"], "1000 tokens"),
        ([oversized, raw["text"] * raw["count"]], "10000 code points"),
    ):
        calls = 0

        def output(_: Any) -> str:
            nonlocal calls
            calls += 1
            return "cat"

        run = asyncio.run(
            run_eval(
                EvalDefinition(
                    name="normalized-references",
                    dataset=Dataset(cases=[EvalCase("c", "", references)]),
                    task=lambda _: "cat",
                    scorers=[membership(output=output)],
                )
            )
        )
        case = run.cases[0]
        assert (case.outcome, case.errors, case.failures) == ("error", 1, 0)
        assert error in (case.reason or "")
        assert calls == 0
        with pytest.raises(ValueError, match=error):
            membership(expected=references)


@pytest.mark.parametrize("row", FIXTURE["referenceLimits"], ids=lambda row: row["why"])
def test_missing_reference_precedes_text_limits(row: dict[str, Any]) -> None:
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="membership-reference-first",
                dataset=Dataset(
                    cases=[
                        EvalCase[str, Any]("bare", "q"),
                        EvalCase("null", "q", None),
                        EvalCase("present", "q", "a"),
                    ]
                ),
                task=lambda _: row["text"] * row["count"],
                scorers=[membership()],
            )
        )
    )
    assert [item.outcome for item in result.cases] == ["error", "error", "fail"]
    for item in result.cases[:2]:
        assert f"membership: case {item.case_id} has no expected value" in (item.reason or "")
        assert item.trials[0].error is not None
        assert item.trials[0].error.name == "TypeError"
    assert row["error"] in (result.cases[2].reason or "")


@pytest.mark.parametrize("factory", FACTORIES)
def test_creation_validates_options(factory: Factory) -> None:
    invalid_options: list[dict[str, Any]] = [
        {"typo": True},
        {"output": 1},
        {"expected": 1},
    ]
    for options in invalid_options:
        with pytest.raises((TypeError, ValueError)):
            factory(**options)


@pytest.mark.parametrize("factory", FACTORIES)
def test_reference_validation(factory: Factory) -> None:
    invalid = [[], ["cat"], None] if factory is rouge else [[], ["cat", 1], None, ["cat"] * 101]
    for expected in invalid:
        with pytest.raises((TypeError, ValueError)):
            factory(expected=expected)
        with pytest.raises((TypeError, ValueError)):
            score(factory(), "cat", expected)
    with pytest.raises(TypeError, match="no expected value"):
        score(factory(), "cat")
    with pytest.raises(TypeError, match="expected picker returned no value for case case-1"):
        score(factory(expected=lambda _: None), "cat", "cat")
    with pytest.raises(TypeError, match="output must be a string"):
        score(factory(), 1, "cat")


@pytest.mark.parametrize("factory", FACTORIES)
def test_input_limits(factory: Factory) -> None:
    limit = " ".join(["x"] * 1000)
    assert score(factory(), limit, limit).passed is True
    assert score(factory(), "x" * 10000, "x" * 10000).value > 0
    for oversized in [f"{limit} x", "x" * 10001, "😀" * 10001]:
        with pytest.raises(ValueError, match="exceeds"):
            score(factory(), oversized, "x")
        with pytest.raises(ValueError, match="exceeds"):
            score(factory(), "x", oversized)
        with pytest.raises(ValueError, match="exceeds"):
            factory(expected=oversized)
    if factory is not rouge:
        with pytest.raises(ValueError, match="exceeds"):
            factory(expected=["x", f"{limit} x"])
        assert score(factory(), "x", ["x"] * 100).value > 0


@pytest.mark.parametrize("factory", FACTORIES)
def test_pickers_fixed_references_and_names(factory: Factory) -> None:
    judge = factory(
        name="custom", output=lambda value: value["text"], expected=lambda value: value["reference"]
    )
    assert judge.name == "custom"
    assert score(judge, {"text": "cat sat on mat"}, {"reference": "cat sat on mat"}).passed is True
    assert score(factory(expected="cat sat on mat"), "cat sat on mat").passed is True
    assert score(factory(output=None), "cat sat on mat", "cat sat on mat") == score(
        factory(), "cat sat on mat", "cat sat on mat"
    )


@pytest.mark.parametrize("factory", FACTORIES)
def test_run_outcomes_and_inferred_types(factory: Factory) -> None:
    def task(value: str) -> dict[str, str | int]:
        return {"text": 1 if value == "bad" else "cat sat on mat"}

    definition = EvalDefinition(
        name="lexical",
        dataset=Dataset(
            cases=[
                EvalCase[str, Any]("pass", "pass", "cat sat on mat"),
                EvalCase("bad-reference", "pass", 1),
                EvalCase("missing", "pass"),
                EvalCase("bad-output", "bad", "cat sat on mat"),
            ]
        ),
        task=task,
        scorers=[factory(output=lambda value: value["text"])],
    )
    result = asyncio.run(run_eval(definition))
    assert [row.outcome for row in result.cases] == ["pass", "error", "error", "fail"]


@pytest.mark.parametrize("factory", [rouge, bleu])
def test_thresholds(factory: Factory) -> None:
    for threshold in [math.nan, math.inf, -math.inf, -0.1, 1.1, True, "0.5", None]:
        with pytest.raises((TypeError, ValueError), match="threshold"):
            factory(threshold=threshold)
    assert score(factory(threshold=0), "", "").passed is True
    assert score(factory(threshold=1), "cat sat on mat", "cat sat on mat").passed is True
    assert score(rouge(threshold=0.5, stem=False), "cat dog", "cat bird").passed is True
    assert score(rouge(threshold=0.5001, stem=False), "cat dog", "cat bird").passed is False


def test_rouge_options_and_stemming_default() -> None:
    invalid_options: list[dict[str, Any]] = [
        {"variant": "rouge3"},
        {"variant": None},
        {"stem": 1},
        {"stem": None},
    ]
    for options in invalid_options:
        with pytest.raises(TypeError):
            rouge(**options)
    assert score(rouge(), "relate", "relational").value == 1


def test_weights_and_reference_snapshots() -> None:
    invalid_weights: list[Any] = [
        [],
        [0],
        [1, 1],
        [1, 0, 0, 0, 0],
        [-1, 2],
        [math.nan],
        [math.inf],
        ["1"],
        [True],
    ]
    for weights in invalid_weights:
        with pytest.raises((TypeError, ValueError), match="weights"):
            bleu(weights=weights)
    weights = [1.0]
    references = ["cat"]
    judge = bleu(weights=weights, expected=references)
    weights[0] = 0
    references[0] = "dog"
    assert score(judge, "cat").value == 1
    members = ["cat"]
    member = membership(expected=members)
    members[0] = "dog"
    assert score(member, "cat").passed is True
    for order in range(1, 5):
        assert score(bleu(weights=[0] * (order - 1) + [1]), "a b c d", "a b c d").value == 1
    assert score(bleu(weights=None), "cat", "cat") == score(bleu(), "cat", "cat")
    assert score(membership(expected=("cat", "dog")), "dog").passed is True


@pytest.mark.parametrize("fixed", [True, False])
def test_bleu_tokenizes_references_once_per_selection(
    *, fixed: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[str] = []

    def count(text: str) -> list[str]:
        calls.append(text)
        return bleu_tokens(text)

    monkeypatch.setattr(_lexical, "bleu_tokens", count)
    references = ["cat", "dog"]
    scorer = bleu(weights=[1], expected=references if fixed else lambda selected: selected)
    assert calls == (references if fixed else [])
    for _ in range(2):
        result = score(scorer, "cat hat", references)
        assert (result.value, result.passed) == (0.5, True)
    assert calls == (
        [*references, "cat hat", "cat hat"]
        if fixed
        else [*references, "cat hat", *references, "cat hat"]
    )


@pytest.mark.parametrize("factory", [bleu, membership])
def test_checks_all_reference_types_before_raw_limits(factory: Factory) -> None:
    with pytest.raises(TypeError, match="expected must be a string or an array"):
        factory(expected=["x" * 10001, 1])


@pytest.mark.parametrize("factory", [bleu, membership])
@pytest.mark.parametrize("fixed", [True, False])
def test_reference_verdict_and_reason_use_one_owned_snapshot(
    factory: Factory, *, fixed: bool
) -> None:
    class ChangingReferences(list[str]):
        reads = 0

        def __iter__(self) -> Iterator[str]:
            self.reads += 1
            return iter(["reference" if self.reads == 1 else "different"])

    references = ChangingReferences(["reference"])
    options = {"weights": [1]} if factory is bleu else {}
    scorer = factory(expected=references if fixed else lambda _: references, **options)
    result = score(scorer, "reference", "pick this case")
    assert result.passed
    assert result.value == 1
    assert '["reference"]' in (result.reason or "")
    assert references.reads == 1


@pytest.mark.parametrize("factory", [bleu, membership])
@pytest.mark.parametrize("row", FIXTURE["referenceSnapshots"], ids=lambda row: row["why"])
def test_reference_snapshot_is_bounded(factory: Factory, row: dict[str, Any]) -> None:
    declared_count: int | float = row.get("declaredCount", 1)

    class References(list[str]):
        reads = 0

        def __len__(self) -> int:
            # The fixture can supply a value Python's len() rejects before the scorer iterates.
            return declared_count  # type: ignore[return-value]

        def __iter__(self) -> Iterator[str]:
            for index in range(row["count"]):
                self.reads += 1
                if index == row.get("oversizedAt"):
                    yield "x" * 10_001
                else:
                    yield "match" if index == row["matchAt"] else "other"

    references = References(["seed"])
    options = {"weights": [1]} if factory is bleu else {}
    if not isinstance(declared_count, int) or declared_count < 0:
        error = ValueError if isinstance(declared_count, int) else TypeError
        with pytest.raises(error):
            factory(expected=references, **options)
        assert references.reads == 0
        return
    if row["rejectedCount"] is None:
        result = score(factory(expected=references, **options), "match")
        assert result.passed
        assert result.value == 1
    else:
        with pytest.raises(TypeError) as caught:
            factory(expected=references, **options)
        assert str(caught.value) == (
            f"{factory.__name__}: expected must be a string or an array of 1 to 100 strings, "
            f"got {row['rejectedCount']} entries"
        )
    assert references.reads == (0 if declared_count > 100 else min(row["count"], 101))


def test_long_y_without_recursion_and_ngram_boundaries() -> None:
    text = "y" * 10000
    assert score(rouge(), text, text).value == 1
    assert score(bleu(weights=[0, 1]), "a\0b c z", "a b\0c z").value == pytest.approx(0.05)


class LyingSequence(Sequence[float]):
    def __len__(self) -> int:
        return 1

    def __getitem__(self, index: Any) -> Any:
        raise AssertionError("unsupported sequences must not be traversed")


def test_range_weights_fail_at_creation() -> None:
    with pytest.raises(ValueError, match="weights must be a list or tuple"):
        bleu(weights=range(1, 2))  # type: ignore[arg-type]  # Invalid runtime input.


def test_bytes_weights_fail_at_creation() -> None:
    with pytest.raises(ValueError, match="weights must be a list or tuple"):
        bleu(weights=b"\x01")  # type: ignore[arg-type]  # Invalid runtime input.


def test_custom_sequence_weights_fail_at_creation() -> None:
    with pytest.raises(ValueError, match="weights must be a list or tuple"):
        bleu(weights=LyingSequence())  # type: ignore[arg-type]  # Invalid runtime input.


def test_public_weight_types_accept_integer_and_float_containers() -> None:
    integers: list[int] = [1]
    floats: list[float] = [1.0]
    as_tuple: tuple[float, ...] = (1.0,)
    for judge in [bleu(weights=integers), bleu(weights=floats), bleu(weights=as_tuple)]:
        assert score(judge, "cat", "cat").value == 1


def test_weights_read_bounded_builtin_list_storage() -> None:
    class LyingList(list[float]):
        def __len__(self) -> int:
            return 1

        def __iter__(self) -> Iterator[float]:
            raise AssertionError("custom iteration must not run")

    assert score(bleu(weights=LyingList([0.25] * 4)), "a b c d", "a b c d").value == 1

    class LyingLength(list[float]):
        def __len__(self) -> int:
            return 1

    with pytest.raises(ValueError, match="weights"):
        bleu(weights=LyingLength([0.2] * 5))
    assert score(bleu(weights=(0.5, 0.5)), "a b", "a b").value == 1


def test_whitespace_set_is_the_set_that_core_trims() -> None:
    different = [
        f"U+{code:04X}"
        for code in range(0x10000)
        if (chr(code) in ECMA_WHITESPACE) != (trim_text(chr(code)) == "")
    ]
    assert different == []
