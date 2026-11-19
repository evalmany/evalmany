"""Runs `spec/fixtures/config-hash.json`, which the TypeScript tests run as well.

The hash of the config of a run is `sha256:` and the SHA-256 of its canonical JSON, so a config has
one `configHash` in both languages, whatever the order of its keys. The scenario `config.json` is
in `test_scenarios.py`, and the groups of `validation.json` that name `config` are in
`test_spec_fixtures.py`. `spec/hashes.md` describes the config hash.
"""

from __future__ import annotations

from typing import Any

import pytest

from python.core.tests.support import MemoryReporter, asynctest, read_spec, single_case_eval
from trialkit.core import run_eval
from trialkit.core._hashing import config_hash
from trialkit.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings
from trialkit.core.util import canonical_json

_FIXTURE = read_spec("fixtures/config-hash.json")
_ROWS = pytest.mark.parametrize("row", _FIXTURE["cases"], ids=lambda row: row["why"])


async def echo(text: str) -> str:
    return text


def test_the_fixture_has_rows_and_a_hash_with_two_orders_of_keys() -> None:
    hashes = [row["configHash"] for row in _FIXTURE["cases"]]

    assert len(hashes) >= 9
    assert len(set(hashes)) < len(hashes)


@_ROWS
def test_the_config_hash_is_the_hash_of_the_canonical_json_of_the_config(
    row: dict[str, Any],
) -> None:
    assert canonical_json(row["config"]) == row["canonical"]
    assert config_hash(row["config"]) == row["configHash"]


@_ROWS
@asynctest
async def test_a_run_of_the_definition_form_records_the_config_and_its_hash(
    row: dict[str, Any],
) -> None:
    reporter = MemoryReporter()

    await run_eval(
        single_case_eval(lambda _, ctx: "right"), reporters=[reporter], config=row["config"]
    )

    started = reporter.events[0]
    assert started["type"] == "RunStarted"
    assert started["config"] == row["config"]
    # The record keeps the keys in the order of the caller, and the hash does not depend on it.
    assert list(started["config"]) == list(row["config"])
    assert started["configHash"] == row["configHash"]


@_ROWS
@asynctest
async def test_a_run_of_the_test_form_records_the_config_and_its_hash(row: dict[str, Any]) -> None:
    reporter = MemoryReporter()
    settings = eval_settings("fixture", task=echo, config=row["config"], reporters=[reporter])
    suite = create_eval_suite(settings, [("c", CaseMarks())])

    async def body(test: EvalTestContext) -> None:
        await test.run("x")

    await suite.cases[0].run(body)
    await suite.close()

    started = reporter.events[0]
    assert started["type"] == "RunStarted"
    assert started["config"] == row["config"]
    assert list(started["config"]) == list(row["config"])
    assert started["configHash"] == row["configHash"]
