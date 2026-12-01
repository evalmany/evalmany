"""Shared reference values, lexical boundaries and scorer integration."""

from __future__ import annotations

import asyncio
import math
from collections.abc import Callable, Iterator, Sequence
from typing import Any

import pytest

from trialkit.core import Dataset, EvalCase, EvalDefinition, Scorer, run_eval
from trialkit.scorers import bleu, membership, rouge
from trialkit.scorers._lexical import bleu_tokens, normalize_membership, rouge_tokens

from .support import read_fixture, score

FIXTURE = read_fixture("lexical.json")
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
        assert judge.version == "3"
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


def test_checks_all_normalized_membership_references_before_output() -> None:
    row = FIXTURE["membershipReferenceLimit"]
    oversized = row["text"] * row["count"] + row["suffix"]
    for references in (["cat", oversized], [oversized, "cat"]):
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
        assert "1000 tokens" in (case.reason or "")
        assert calls == 0
        with pytest.raises(ValueError, match="1000 tokens"):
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
        {"name": ""},
        {"name": None},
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
