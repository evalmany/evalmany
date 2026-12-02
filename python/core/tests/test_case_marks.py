"""Run the shared case-mark verdicts through all three public entry points."""

from __future__ import annotations

import hashlib
from typing import Any

import pytest

from python.core.tests.support import asynctest, read_spec, revive
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    cases_from_rows,
    dataset_hash,
    run_eval,
    scorer,
)
from trialkit.core._hashing import canonical_cases
from trialkit.core.adapter import CaseMarks, create_eval_suite, eval_settings

FIXTURE = read_spec("fixtures/case-marks.json")


@scorer(name="ok", version="1")
def passing(case: Any, output: Any, ctx: Any) -> ScoreValue:
    return ScoreValue(1, passed=True)


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["why"])
@asynctest
async def test_shared_marks_have_one_verdict_for_each_entry_point(row: dict[str, Any]) -> None:
    marks = revive(row["marks"])
    case = EvalCase(id="case", input=1, **marks)
    definition = EvalDefinition(
        name=f"marks-{row['why']}",
        dataset=Dataset(cases=[case]),
        task=lambda value: value,
        scorers=[passing],
    )
    verdicts = []
    try:
        await run_eval(definition)
        verdicts.append(True)
    except TypeError:
        verdicts.append(False)
    try:
        create_eval_suite(
            eval_settings(definition.name, task=definition.task),
            [("case", CaseMarks(**marks))],
        )
        verdicts.append(True)
    except TypeError:
        verdicts.append(False)
    try:
        cases_from_rows([{"id": "case", "input": 1, **marks}], source="fixture")
        verdicts.append(True)
    except TypeError:
        verdicts.append(False)
    assert verdicts == [row["valid"]] * 3


@asynctest
async def test_registration_hashes_and_runs_only_the_validated_marks() -> None:
    reads: list[str] = []

    class Metadata(dict[str, Any]):
        def __getitem__(self, key: str) -> Any:
            reads.append(key)
            return "public" if len(reads) == 1 else ["changed"]

    metadata = Metadata(label=["private"])
    tags = ["registered"]
    selected: list[tuple[object, tuple[str, ...]]] = []

    def select(case: EvalCase[Any, Any]) -> bool:
        selected.append((case.metadata.get("label"), tuple(case.tags)))
        tags.append("later")
        metadata["label"] = ["later"]
        return True

    @scorer(name="snapshot", version="1")
    def check(case: EvalCase[Any, Any], output: Any, ctx: Any) -> ScoreValue:
        passed = case.metadata.get("label") == "public" and tuple(case.tags) == ("registered",)
        return ScoreValue(1.0 if passed else 0.0, passed=passed)

    dataset = Dataset(cases=[EvalCase("case", 0, tags=tags, metadata=metadata)])
    definition = EvalDefinition("snapshot", dataset, lambda value: value, [check])
    result = await run_eval(definition, filter=select)
    assert result.summary.ok
    assert selected == [("public", ("registered",))]
    assert result.dataset_hash == dataset_hash(
        Dataset(cases=[EvalCase("case", 0, tags=["registered"], metadata={"label": "public"})])
    )
    assert reads == ["label"]


def test_empty_string_metadata_has_the_shared_hash_even_though_it_is_not_a_valid_mark() -> None:
    block = FIXTURE["invalidMetadataHash"]
    case = EvalCase(**block["dataset"]["cases"][0])
    dataset = Dataset(cases=[case])
    canonical = block["canonical"]
    assert canonical_cases(dataset) == canonical
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    assert dataset_hash(dataset) == f"sha256:{digest}"
