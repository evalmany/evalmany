"""Case sampling (`spec/sampling.md`): the selection that `spec/fixtures/sampling.json` pins, the
options that refuse a bad rule at creation, and what a run, a suite and an event record."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    run_eval,
)
from evalmany.core.adapter import (
    CaseMarks,
    create_eval_suite,
    create_suite,
    eval_settings,
    start_run,
)
from python.core.tests.support import MemoryReporter, asynctest, equals, read_spec

FIXTURE = read_spec("fixtures/sampling.json")
ROWS = FIXTURE["dataset"]
CASES = [EvalCase(row["id"], row["id"], row["id"], tags=row.get("tags")) for row in ROWS]
RULE: Any = {"cases": 3, "seed": "pr"}
SELECTED = ["i", "a", "k"]


async def answer(case_id: str, ctx: TrialContext) -> str:
    return case_id


DEFINITION = EvalDefinition(
    name="sample", dataset=Dataset(cases=CASES), task=answer, scorers=[equals]
)


class SelectedCases:
    """A set check that records the ids of the cases that it covers."""

    name = "selected cases"

    def __init__(self) -> None:
        self.seen: list[str] = []

    def evaluate(self, results: Sequence[Any]) -> ScoreValue:
        self.seen = [result.case_id for result in results]
        return ScoreValue(1.0, True)  # noqa: FBT003


def completed(reporter: MemoryReporter, case_id: str) -> dict[str, Any]:
    (event,) = [
        e for e in reporter.events if e["type"] == "CaseCompleted" and e["caseId"] == case_id
    ]
    return event


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=[row["name"] for row in FIXTURE["cases"]])
@asynctest
async def test_a_run_selects_the_cases_of_the_shared_fixture_in_dataset_order(
    row: dict[str, Any],
) -> None:
    reporter = MemoryReporter()
    check = SelectedCases()
    matched: list[str] = []

    def keep(case: EvalCase[Any, Any]) -> bool:
        matched.append(case.id)
        return True

    result = await run_eval(
        EvalDefinition(
            name="sample",
            dataset=Dataset(cases=CASES),
            task=answer,
            scorers=[equals],
            checks=[check],
        ),
        sample=row["sample"],
        reporters=[reporter],
        filter=keep,
    )

    selected = row["selected"]
    assert result.summary.ok
    assert result.summary.cases["pass"] == len(selected)
    assert result.summary.cases["skip"] == 0
    assert [case.case_id for case in result.cases] == selected
    assert check.seen == selected
    assert matched == selected
    assert reporter.events[0]["sample"] == {**row["sample"], "ids": selected, "total": len(CASES)}
    assert reporter.events[0]["dataset"]["size"] == len(CASES)
    started = [e["caseId"] for e in reporter.events if e["type"] == "CaseStarted"]
    assert started == selected
    assert {e["caseId"] for e in reporter.events if "caseId" in e} <= set(selected)


@asynctest
async def test_explicit_surrogate_pairs_in_a_seed_select_and_record_as_scalar_text() -> None:
    scalar = MemoryReporter()
    paired = MemoryReporter()
    await run_eval(DEFINITION, sample={"cases": 8, "seed": "grün🌱"}, reporters=[scalar])
    await run_eval(DEFINITION, sample={"cases": 8, "seed": "grün\ud83c\udf31"}, reporters=[paired])

    assert paired.events[0]["sample"] == scalar.events[0]["sample"]


@asynctest
async def test_a_sample_keeps_the_identity_of_the_full_dataset_and_a_full_run_records_no_sample() -> (  # noqa: E501
    None
):
    reporter = MemoryReporter()
    full = await run_eval(DEFINITION, reporters=[reporter])
    sampled = await run_eval(DEFINITION, sample=RULE)

    assert "sample" not in reporter.events[0]
    assert sampled.dataset_hash == full.dataset_hash


@asynctest
async def test_a_manual_run_lists_the_selected_cases_and_refuses_a_sampled_out_case() -> None:
    run = await start_run(DEFINITION, sample=RULE)

    assert [case.id for case in run.cases] == SELECTED
    with pytest.raises(RuntimeError, match=r"not in the sampled case list.*use run\.cases"):
        await run.run_case(CASES[1])
    for case in run.cases:
        await run.run_case(case)
    assert (await run.finish()).summary.ok


@asynctest
async def test_a_manual_run_without_a_sample_lists_every_case() -> None:
    run = await start_run(DEFINITION)

    assert [case.id for case in run.cases] == [row["id"] for row in ROWS]
    with pytest.raises(RuntimeError, match="not in the dataset of run"):
        await run.run_case(EvalCase("zzz", "zzz"))
    await run.finish()


@asynctest
async def test_a_definition_suite_has_a_test_for_each_selected_case_and_copies_the_rule() -> None:
    reporter = MemoryReporter()
    sample: Any = dict(RULE)
    suite = create_suite(DEFINITION, sample=sample, reporters=[reporter], concurrency=2)
    sample.update(cases=1, seed="nightly")

    assert [test.name for test in suite.tests] == SELECTED
    for test in suite.tests:
        assert (await test.run()).status == "pass"
    assert await suite.close() == []
    assert reporter.events[0]["sample"] == {**RULE, "ids": SELECTED, "total": len(CASES)}
    assert [test.name for test in suite.new_session(MemoryReporter()).tests] == SELECTED


@asynctest
async def test_a_test_form_suite_has_a_test_for_each_selected_case() -> None:
    reporter = MemoryReporter()
    sample: Any = dict(RULE)
    settings = eval_settings("sample", task=answer, sample=sample, reporters=[reporter])
    sample.update(cases=1, seed="nightly")
    suite = create_eval_suite(
        settings, [(row["id"], CaseMarks(tags=row.get("tags", ()))) for row in ROWS]
    )
    assert settings.options.sample is not None
    settings.options.sample["cases"] = 1
    settings.options.sample["seed"] = "mutated after declaration"

    assert [test.name for test in suite.cases] == SELECTED
    for test in suite.cases:

        async def body(context: Any, name: str = test.name) -> None:
            await context.run(name)

        assert (await test.run(body)).status == "pass"
    assert await suite.close() == []
    assert reporter.events[0]["sample"] == {**RULE, "ids": SELECTED, "total": len(CASES)}


@asynctest
async def test_the_completion_of_a_selected_case_that_skips_before_it_starts_keeps_its_tags() -> (
    None
):
    reporter = MemoryReporter()
    await run_eval(
        DEFINITION, sample=RULE, filter=lambda case: case.id != "a", reporters=[reporter]
    )

    skipped = completed(reporter, "a")
    assert skipped["outcome"] == "skip"
    assert skipped["tags"] == ["text", "long", "text"]
    assert "tags" not in completed(reporter, "i")


@asynctest
async def test_a_case_that_skips_without_a_sample_keeps_its_tags() -> None:
    reporter = MemoryReporter()
    await run_eval(DEFINITION, filter=lambda case: case.id not in ("a", "i"), reporters=[reporter])

    assert completed(reporter, "a")["outcome"] == "skip"
    assert completed(reporter, "a")["tags"] == ["text", "long", "text"]
    assert "tags" not in completed(reporter, "i")
    assert "tags" not in completed(reporter, "k")


@pytest.mark.parametrize(
    ("sample", "error", "message"),
    [
        ([], TypeError, r"sample must be a dict with cases and seed, got \[\]"),
        ({"cases": 0, "seed": "pr"}, ValueError, "sample.cases must be an integer from 1 to"),
        ({"cases": 1.5, "seed": "pr"}, ValueError, "sample.cases .* got 1.5"),
        ({"cases": True, "seed": "pr"}, ValueError, "sample.cases .* got true"),
        ({"cases": float("inf"), "seed": "pr"}, ValueError, "sample.cases .* got Infinity"),
        ({"cases": 2**53, "seed": "pr"}, ValueError, "sample.cases .* got 9007199254740992"),
        ({"seed": "pr"}, ValueError, "sample.cases .* got undefined"),
        ({"cases": 2}, TypeError, "sample.seed .* got undefined"),
        ({"cases": 2, "seed": ""}, TypeError, 'sample.seed .* got ""'),
        ({"cases": 2, "seed": 7}, TypeError, "sample.seed .* got 7"),
        ({"cases": 2, "seed": "\ud800"}, TypeError, r'sample.seed .* got "\\ud800"'),
        ({"cases": 2, "seed": "pr", "seats": 1}, TypeError, 'sample has no option "seats"'),
    ],
)
@asynctest
async def test_a_bad_sample_is_refused_at_creation_by_every_entry_point(
    sample: Any, error: type[Exception], message: str
) -> None:
    with pytest.raises(error, match=message):
        await start_run(DEFINITION, sample=sample)
    with pytest.raises(error, match=message):
        await run_eval(DEFINITION, sample=sample)
    with pytest.raises(error, match=message):
        create_suite(DEFINITION, sample=sample)
    with pytest.raises(error, match=message):
        eval_settings("sample", task=answer, sample=sample)


@asynctest
async def test_a_whole_float_counts_as_the_number_of_cases() -> None:
    reporter = MemoryReporter()
    float_rule: Any = {"cases": 3.0, "seed": "pr"}
    await run_eval(DEFINITION, sample=float_rule, reporters=[reporter])

    assert reporter.events[0]["sample"]["cases"] == 3
    assert reporter.events[0]["sample"]["ids"] == SELECTED


@asynctest
async def test_a_sample_that_covers_the_dataset_records_every_case_and_selects_in_order() -> None:
    reporter = MemoryReporter()
    await run_eval(DEFINITION, sample={"cases": 15, "seed": "pr"}, reporters=[reporter])

    assert reporter.events[0]["sample"]["ids"] == [row["id"] for row in ROWS]
