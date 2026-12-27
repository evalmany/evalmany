"""A model or decisions client that is not one is misuse, in the same words as TypeScript.

The rows are in spec/fixtures/model-misuse.json; packages/judge/test/model-misuse.test.ts runs
them too.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

import evalmany.judge as judge_api
from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    run_eval,
    scorer,
)
from evalmany.judge import (
    classifier_judge,
    conversation_dag_judge,
    conversation_steps_judge,
    dag_judge,
    decision_judge,
    generate_steps,
    metric_judge,
    pairwise_judge,
    refine_attack,
    rubric_judge,
    simulate_attacker,
    simulate_user,
    steps_judge,
    trajectory_judge,
)
from evalmany.judge import embedding as embedding_api
from evalmany.judge import generate as generate_api
from evalmany.judge import vision as vision_api
from evalmany.judge.embedding import embedding_similarity
from evalmany.judge.generate import generate_attacks, generate_cases, generate_labels
from evalmany.judge.metrics import faithfulness_v1
from evalmany.judge.vision import image_coherence_v1, image_metric_judge

FIXTURE: dict[str, Any] = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/model-misuse.json").read_text("utf-8")
)
NAMES: dict[str, str] = {row["fn"]: row["python"] for row in FIXTURE["calls"]}


@scorer(name="accept", version="1")
def accept(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
    return ScoreValue(1.0, passed=True, reason="accepted")


CALLS: dict[str, Callable[..., Any]] = {
    "rubric_judge": rubric_judge,
    "classifier_judge": classifier_judge,
    "trajectory_judge": trajectory_judge,
    "pairwise_judge": pairwise_judge,
    "conversation_dag_judge": conversation_dag_judge,
    "conversation_steps_judge": conversation_steps_judge,
    "dag_judge": dag_judge,
    "decision_judge": decision_judge,
    "generate_attacks": generate_attacks,
    "generate_cases": generate_cases,
    "generate_labels": generate_labels,
    "generate_steps": generate_steps,
    "refine_attack": lambda **options: refine_attack(
        respond=lambda _: "answer", grader=accept, **options
    ),
    "simulate_attacker": lambda **options: simulate_attacker(respond=lambda _: "answer", **options),
    "steps_judge": steps_judge,
    "simulate_user": lambda **options: simulate_user(respond=lambda _: "answer", **options),
    "embedding_similarity": embedding_similarity,
    "image_metric_judge": lambda **options: image_metric_judge(
        image_coherence_v1, evidence=lambda case, output: {"parts": []}, **options
    ),
    "metric_judge": lambda **options: metric_judge(
        faithfulness_v1, evidence=lambda case, output: {}, **options
    ),
}


class BadClient(dict[str, Any]):
    """A dict, so that its text is `{"id": 7}`, with a counting function for each client port."""

    def __init__(self, value: dict[str, Any], attempts: list[str]) -> None:
        super().__init__(value)
        self.__dict__.update(value)
        self.generate = self.decide = self.embed = lambda *args, **kwargs: attempts.append("call")


@pytest.mark.parametrize(
    "row",
    FIXTURE["calls"],
    ids=lambda row: f"{row['python']}-{row['option']}",
)
def test_ends_the_trial_in_misuse(row: dict[str, Any]) -> None:
    attempts: list[str] = []
    options = {**row["options"], row["option"]: BadClient(FIXTURE["value"], attempts)}

    async def task(_: object) -> str:
        result = CALLS[row["python"]](**options)
        if inspect.isawaitable(result):
            await result
        return "unreached"

    definition = EvalDefinition(
        name="model-misuse",
        dataset=Dataset(cases=[EvalCase("case", None)]),
        task=task,
        scorers=[accept],
    )

    trial = asyncio.run(run_eval(definition)).cases[0].trials[0]

    names = {"fn": row["python"], **NAMES}
    assert trial.outcome == "error"
    assert trial.error_class == "misuse"
    assert trial.error is not None
    assert trial.error.message == re.sub(
        r"\{(\w+)\}", lambda token: names[token[1]], row["message"]
    )
    assert attempts == []


def test_has_a_row_for_each_public_function_that_is_not_exempt() -> None:
    exports = {
        name
        for api in (judge_api, generate_api, vision_api, embedding_api)
        for name in api.__all__
        if inspect.isfunction(getattr(api, name))
    }
    exempt = [row["python"] for rows in FIXTURE["exempt"].values() for row in rows]
    known = {*NAMES.values(), *exempt}

    assert sorted(exports - known) == []
