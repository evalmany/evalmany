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


def test_empty_string_metadata_has_the_shared_hash_even_though_it_is_not_a_valid_mark() -> None:
    block = FIXTURE["invalidMetadataHash"]
    case = EvalCase(**block["dataset"]["cases"][0])
    dataset = Dataset(cases=[case])
    canonical = block["canonical"]
    assert canonical_cases(dataset) == canonical
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    assert dataset_hash(dataset) == f"sha256:{digest}"
