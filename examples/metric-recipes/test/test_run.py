"""How a run is made: the options of the command, the calls at the same time, and the pilot.

A fake model answers, so nothing here calls a provider.
"""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from calibrate import MAX_CONCURRENCY, calibrate_recipes, parse_arguments, snapshot_of
from recipes import (
    PILOT_CASES,
    LoadedRecipe,
    Run,
    calibrate_recipe,
    pilot_cases,
    pilot_fixtures,
    recipe_of,
)
from support import FakeModel, fake_model, real_fixture, reply_for

from trialkit.core import TokenUsage
from trialkit.judge import ModelClient, ModelReply, ModelRequest, from_function

USAGE = "Usage: uv run --no-sync python examples/metric-recipes/calibrate.py MODEL_MODULE"


def test_a_run_of_development_or_holdout_has_its_freeze_and_the_defaults_of_the_options() -> None:
    args = parse_arguments(["judge.py", "development", "freeze.json", "report.json"])
    assert (args.module_path, args.run, args.freeze_path, args.report_path, args.fixtures) == (
        "judge.py",
        Run("development", 1),
        "freeze.json",
        "report.json",
        [],
    )
    assert parse_arguments(["judge.py", "holdout", "freeze.json", "report.json"]).run.mode == (
        "holdout"
    )


def test_a_pilot_has_no_freeze() -> None:
    args = parse_arguments(["judge.py", "pilot", "report.json"])
    assert (args.module_path, args.run, args.freeze_path, args.report_path, args.fixtures) == (
        "judge.py",
        Run("pilot", 1),
        None,
        "report.json",
        [],
    )


def test_the_options_are_read_anywhere_among_the_positional_arguments_and_folders_can_repeat(
    tmp_path: Path,
) -> None:
    args = parse_arguments(
        [
            "--concurrency",
            "8",
            "judge.py",
            "--fixtures",
            str(tmp_path),
            "holdout",
            "freeze.json",
            "--fixtures",
            str(tmp_path.parent),
            "report.json",
        ]
    )
    assert args.run == Run("holdout", 8)
    assert (args.freeze_path, args.report_path) == ("freeze.json", "report.json")
    assert args.fixtures == [str(tmp_path), str(tmp_path.parent)]


@pytest.mark.parametrize("text", ["1", "8", "32", "08", "008"])
def test_concurrency_accepts(text: str) -> None:
    assert parse_arguments(["m", "pilot", "r", "--concurrency", text]).run.concurrency == int(text)


@pytest.mark.parametrize(
    "text",
    ["0", "33", "100", "-1", "1.5", "abc", "", "٣", "+4", " 4", "1e1", "0004", "4 ", "4\n"],
)
def test_concurrency_refuses(text: str) -> None:
    quoted = json.dumps(text, ensure_ascii=False)
    message = f"--concurrency must be an integer from 1 to {MAX_CONCURRENCY}, got {quoted}"
    with pytest.raises(ValueError, match=r"^" + re.escape(message) + r"$"):
        parse_arguments(["m", "pilot", "r", "--concurrency", text])


@pytest.mark.parametrize(
    ("argv", "message"),
    [
        (["m", "pilot", "r", "--concurrency"], "--concurrency needs a value"),
        (["m", "pilot", "r", "--fixtures"], "--fixtures needs a value"),
        (["m", "pilot", "r", "--fixtures", "--concurrency", "2"], "--fixtures needs a value"),
        (
            ["m", "pilot", "r", "--concurrency", "2", "--concurrency", "3"],
            "--concurrency is given twice",
        ),
        (["m", "pilot", "r", "--fast"], 'Unknown option "--fast"'),
        (["m", "pilot", "r", "--concurrency=4"], 'Unknown option "--concurrency=4"'),
    ],
)
def test_the_options_are_refused(argv: list[str], message: str) -> None:
    with pytest.raises(ValueError, match=r"^" + re.escape(message) + r"$"):
        parse_arguments(argv)


def test_a_folder_option_that_names_no_folder_or_a_file_is_refused(tmp_path: Path) -> None:
    file = tmp_path / "file.json"
    file.write_text("{}", encoding="utf-8")
    for bad in (file, tmp_path / "missing"):
        message = f"--fixtures must name a folder, got {json.dumps(str(bad))}"
        with pytest.raises(ValueError, match=r"^" + re.escape(message) + r"$"):
            parse_arguments(["m", "pilot", "r", "--fixtures", str(bad)])


@pytest.mark.parametrize(
    "argv",
    [
        [],
        ["m"],
        ["m", "development"],
        ["m", "development", "freeze.json"],
        ["m", "development", "freeze.json", "report.json", "extra"],
        ["m", "pilot"],
        ["m", "pilot", "freeze.json", "report.json"],
        ["m", "both", "report.json"],
    ],
)
def test_the_usage_is_printed_for_the_wrong_arguments(argv: list[str]) -> None:
    with pytest.raises(ValueError, match=re.escape(USAGE)) as refused:
        parse_arguments(argv)
    assert "Options: --fixtures DIR (can repeat), --concurrency N" in str(refused.value)


def test_an_unknown_option_wins_over_the_usage() -> None:
    with pytest.raises(ValueError, match=r'^Unknown option "--fast"$'):
        parse_arguments(["m", "both", "--fast"])


def tracked_model() -> tuple[ModelClient, Callable[[], int]]:
    """A model that tells how many calls were open at once. It yields to the event loop only."""
    state = {"open": 0, "peak": 0}

    async def generate(_request: ModelRequest) -> ModelReply:
        state["open"] += 1
        state["peak"] = max(state["peak"], state["open"])
        await asyncio.sleep(0)
        state["open"] -= 1
        return reply_for(label=True)

    return from_function("fake:judge", generate), lambda: state["peak"]


FIXTURE = real_fixture("faithfulness")


@pytest.mark.parametrize(("concurrency", "peak"), [(1, 1), (3, 3), (8, 8)])
def test_a_run_makes_that_many_calls_at_the_same_time_at_most_and_reaches_it(
    concurrency: int, peak: int
) -> None:
    model, reached = tracked_model()
    report = asyncio.run(
        calibrate_recipe(FIXTURE, model, {}, Run("development", concurrency=concurrency))
    )
    assert report["n"] == 30
    assert reached() == peak


def test_a_run_makes_one_call_at_a_time_by_default() -> None:
    model, reached = tracked_model()
    asyncio.run(calibrate_recipe(FIXTURE, model, {}, Run("development")))
    assert reached() == 1


def test_the_results_stay_in_the_order_of_the_cases_when_a_later_case_answers_first() -> None:
    calls = 0
    gate = asyncio.Event()

    async def generate(_request: ModelRequest) -> ModelReply:
        nonlocal calls
        calls += 1
        # The first call waits for the second to finish.
        if calls == 1:
            await gate.wait()
        elif calls == 2:
            gate.set()
        return reply_for(label=True)

    async def run() -> dict[str, Any]:
        model = from_function("fake:judge", generate)
        return await calibrate_recipe(FIXTURE, model, {}, Run("development", concurrency=2))

    report = asyncio.run(run())
    ids = [row["evalCase"]["id"] for row in FIXTURE["cases"] if row["split"] == "development"]
    assert [result["caseId"] for result in report["results"]] == ids
    assert report["complete"]


def test_the_report_is_the_same_at_one_call_and_at_eight() -> None:
    one = asyncio.run(calibrate_recipe(FIXTURE, tracked_model()[0], {}, Run("holdout")))
    eight = asyncio.run(
        calibrate_recipe(FIXTURE, tracked_model()[0], {}, Run("holdout", concurrency=8))
    )
    assert eight == one


def loaded(*recipe_ids: str) -> list[LoadedRecipe]:
    return [{"fixture": real_fixture(recipe_id), "fixture_hash": "x"} for recipe_id in recipe_ids]


def pilot_model(usage: TokenUsage | None = None) -> FakeModel:
    """A model that passes every verdict, says `sufficient`, and reports `usage` when given."""

    def reply(request: ModelRequest) -> ModelReply:
        assert request.json_schema is not None
        answer = reply_for(
            label="sufficient" if request.json_schema["name"] == "context-sufficiency" else True
        )
        return answer if usage is None else replace(answer, usage=usage)

    return fake_model(reply)


def test_a_pilot_grades_20_development_cases_of_each_of_three_recipes_and_nothing_of_holdout() -> (
    None
):
    fixtures = pilot_fixtures(
        loaded("faithfulness", "answer-relevance", "context-sufficiency", "citation-grounding")
    )
    model = pilot_model()
    snapshot = asyncio.run(snapshot_of(fixtures, model.model, {}))
    report = asyncio.run(calibrate_recipes(fixtures, model.model, snapshot, Run("pilot")))
    assert report["split"] == "pilot"
    assert [row["id"] for row in report["recipes"]] == [
        "faithfulness",
        "context-sufficiency",
        "citation-grounding",
    ]
    assert len(model.requests) == 3 * PILOT_CASES
    for item in report["reports"]:
        fixture = next(
            entry["fixture"] for entry in fixtures if entry["fixture"]["id"] == item["id"]
        )
        expected = [
            row["evalCase"]["id"] for row in pilot_cases(recipe_of(item["id"]), fixture["cases"])
        ]
        assert [result["caseId"] for result in item["results"]] == expected
        assert item["n"] == PILOT_CASES
        assert item["errors"] == []
    assert report["complete"]
    for request in model.requests:
        assert all("holdout" not in message.content for message in request.messages)


def test_a_pilot_reports_the_cost_and_the_reasoning_tokens_that_the_replies_give() -> None:
    fixtures = pilot_fixtures(loaded("faithfulness", "context-sufficiency", "citation-grounding"))
    usage = TokenUsage(input_tokens=10, output_tokens=4, reasoning_tokens=3, cost=0.001)
    model = pilot_model(usage)
    snapshot = asyncio.run(snapshot_of(fixtures, model.model, {}))
    report = asyncio.run(calibrate_recipes(fixtures, model.model, snapshot, Run("pilot")))
    for item in report["reports"]:
        assert item["usage"]["inputTokens"] == 200
        assert item["usage"]["outputTokens"] == 80
        assert item["usage"]["reasoningTokens"] == 60
        assert item["usage"]["cost"] == pytest.approx(0.02, abs=1e-12)
