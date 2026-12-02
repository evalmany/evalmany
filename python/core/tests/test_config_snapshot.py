"""Config validation keeps an independent snapshot through dataset hashing and recording."""

from __future__ import annotations

import copy
import hashlib
import json
from typing import Any

import pytest

from python.core.tests.support import SPEC, MemoryReporter, asynctest
from trialkit.core import Dataset, EvalCase, EvalDefinition, ScoreValue, run_eval, scorer
from trialkit.core.util import canonical_json

CONTRACT = json.loads((SPEC / "fixtures/config-validation-snapshot.json").read_text("utf-8"))


@pytest.mark.parametrize("mutation", CONTRACT["mutations"])
@asynctest
async def test_config_snapshot_survives_mutation_after_validation(mutation: str) -> None:
    source = copy.deepcopy(CONTRACT["config"])
    reporter = MemoryReporter()

    class Input(dict[str, int]):
        def __getitem__(self, key: str) -> int:
            # Dataset hashing runs after config validation but before RunStarted is recorded.
            if mutation == "cycle":
                source["model"]["cycle"] = source
            elif mutation == "nonFinite":
                source["model"]["messages"][0]["content"] = float("inf")
            else:
                source["model"]["messages"][0]["content"] = "changed"
            return super().__getitem__(key)

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            "config snapshot",
            Dataset(cases=[EvalCase(id="a", input=Input(x=1))]),
            lambda _: "ok",
            [passing],
        ),
        config=source,
        reporters=[reporter],
    )
    assert result.summary.ok
    assert result.reporter_errors == ()
    started = reporter.events[0]
    assert started["config"] == CONTRACT["config"]
    expected_hash = hashlib.sha256(canonical_json(CONTRACT["config"]).encode("utf-8")).hexdigest()
    assert started["configHash"] == "sha256:" + expected_hash
