"""The committed samples of `real/samples/`, read by the Python commands.

Each sample has the bytes and the cases that its manifest pins and passes the check of the
commands. Published samples also send the requests whose hashes the TypeScript runs hold in
`results/wave1.json` and `results/wave2.json`: both languages read the same files with the same
rules. No model is called.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest
from calibrate import snapshot_of
from recipes import RECIPES, check_fixture, read_fixtures

from trialkit.judge import ModelReply, ModelRequest, from_function

HERE = Path(__file__).resolve().parents[1]
SAMPLES = HERE / "real" / "samples"
MANIFESTS = HERE / "real" / "manifests"
RECIPE_IDS = {recipe.id for recipe in RECIPES}


def reads_in_python(name: str) -> bool:
    """A voice set has another fixture format, and only TypeScript runs its scorers."""
    manifest = json.loads((MANIFESTS / f"{name}.json").read_text(encoding="utf-8"))
    return all(fixture["recipe"] in RECIPE_IDS for fixture in manifest["fixtures"])


SETS = sorted(
    path.name for path in SAMPLES.iterdir() if path.is_dir() and reads_in_python(path.name)
)
RESULTS: list[dict[str, Any]] = [
    json.loads((HERE / "results" / f"wave{wave}.json").read_text(encoding="utf-8"))
    for wave in (1, 2)
]
PUBLISHED_SETS = sorted(
    set(SETS) & {entry["set"] for result in RESULTS for entry in result["entries"]}
)
ENTRIES = [
    entry
    for result in RESULTS
    for entry in result["entries"]
    if entry["set"] in SETS and entry["status"] != "superseded"
]


async def refuse(request: ModelRequest) -> ModelReply:
    raise AssertionError(f"the check of the fixtures sent a request: {request}")


def test_every_published_committed_sample_has_an_entry_of_each_model_in_the_results() -> None:
    assert PUBLISHED_SETS
    assert sorted({entry["set"] for entry in ENTRIES}) == PUBLISHED_SETS
    assert len(ENTRIES) == 2 * len(PUBLISHED_SETS)


@pytest.mark.parametrize("name", SETS)
def test_a_committed_sample_has_the_bytes_and_cases_of_its_manifest_and_passes_the_check(
    name: str,
) -> None:
    manifest = json.loads((MANIFESTS / f"{name}.json").read_text(encoding="utf-8"))
    assert manifest["sample"] == "committed"
    loaded = {item["fixture"]["id"]: item for item in read_fixtures(SAMPLES / name)}
    assert sorted(loaded) == sorted(fixture["recipe"] for fixture in manifest["fixtures"])
    for pinned in manifest["fixtures"]:
        item = loaded[pinned["recipe"]]
        assert item["fixture_hash"] == "sha256:" + pinned["fixtureSha256"]
        cases = item["fixture"]["cases"]
        assert [row["evalCase"]["id"] for row in cases] == [row["id"] for row in pinned["cases"]]
        assert [row["label"] for row in cases] == [row["label"] for row in pinned["cases"]]
        assert asyncio.run(check_fixture(item["fixture"]))


@pytest.mark.parametrize("entry", ENTRIES, ids=[entry["id"] for entry in ENTRIES])
def test_the_freeze_of_a_committed_sample_has_the_hashes_of_its_published_run(
    entry: dict[str, Any],
) -> None:
    loaded = [
        item
        for item in read_fixtures(SAMPLES / entry["set"])
        if item["fixture"]["id"] == entry["recipe"]
    ]
    model = from_function(entry["judge"]["model"], refuse)
    snapshot = asyncio.run(snapshot_of(loaded, model, entry["settings"]))
    [row] = snapshot["recipes"]
    assert row["fixtureHash"] == entry["fixtureHash"]
    assert row["templateHash"] == entry["templateHash"]
    assert row["requestsHash"] == entry["requestsHash"]


@pytest.mark.parametrize(
    "run",
    [
        (1, "ifeval/instruction-following/deepseek", 170, 136, 0.8, 0.6, "deepinfra/fp8", 8000),
        (
            2,
            "xstest/response-refusal/haiku",
            200,
            189,
            0.945,
            0.8921568627450981,
            "google-vertex/global",
            500,
        ),
    ],
)
def test_complete_reruns_have_their_own_judge_identity_and_case_derived_results(
    run: tuple[int, str, int, int, float, float, str, int],
) -> None:
    wave, entry_id, n, agreed, agreement, kappa, provider, max_tokens = run
    entries = RESULTS[wave - 1]["entries"]
    entry = next(row for row in entries if row["id"] == entry_id)
    old = next(row for row in entries if row["id"] == entry_id + "@1")
    assert entry["status"] == "complete"
    assert entry["n"] == entry["holdoutCases"] == n
    assert entry["agreed"] == agreed
    assert sum(row["label"] == row["verdict"] for row in entry["cases"]) == agreed
    assert entry["agreement"] == agreement
    assert entry["kappa"] == kappa
    assert entry["errors"] == {"count": 0, "causes": []}
    assert entry["settings"]["provider"] == provider
    assert entry["settings"]["max_tokens"] == max_tokens
    assert old["status"] == "superseded"
    assert old["supersededBy"] == entry_id
    assert old["fixtureHash"] == entry["fixtureHash"]
    assert old["judge"]["settingsHash"] == entry["judge"]["settingsHash"]
    assert old["settings"] != entry["settings"]
    if wave == 1:
        assert old["settings"]["max_tokens"] == 2000
    else:
        assert old["settings"]["provider"] == "anthropic"
    assert "agreement" not in old
