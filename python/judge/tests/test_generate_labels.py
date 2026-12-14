"""A label draft from selected strings is analysis, not a score."""

from __future__ import annotations

import asyncio
import json
from dataclasses import asdict
from pathlib import Path
from typing import Any

import pytest

from python.judge.tests.support import token_usage
from trialkit.core import InfrastructureError
from trialkit.judge import ModelReply, ModelRequest, from_function
from trialkit.judge.generate import generate_labels

SPEC = Path(__file__).resolve().parents[3] / "spec"
SHARED = json.loads((SPEC / "fixtures/generate-labels.json").read_text(encoding="utf-8"))
TEMPLATE = json.loads(
    (SPEC / "generation-templates/classifier-labels.v1.json").read_text(encoding="utf-8")
)
EXAMPLES = SHARED["examples"]
RUBRIC = SHARED["rubric"]


def test_one_bounded_call_drafts_labels_from_only_the_selected_text() -> None:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        payload = {"labels": SHARED["labels"]}
        return ModelReply(
            text=json.dumps(payload),
            model="labels-v1",
            json=payload,
            usage=token_usage(SHARED["usage"]),
        )

    draft = asyncio.run(
        generate_labels(model=from_function("fake:labels", reply), rubric=RUBRIC, examples=EXAMPLES)
    )
    assert [asdict(row) for row in draft.rows] == [
        {**label, "metadata": SHARED["metadata"]} for label in SHARED["labels"]
    ]
    assert draft.usage == token_usage(SHARED["usage"])
    (request,) = requests
    assert [(part.role, part.content) for part in request.messages] == [
        ("system", TEMPLATE["system"]),
        ("user", SHARED["user"]),
    ]
    assert request.json_schema == {"name": "classifier-labels", "schema": TEMPLATE["schema"]}
    assert request.max_output_tokens == 4096
    assert request.temperature is None


def test_usage_is_optional_but_must_be_valid_when_reported() -> None:
    payload = {"labels": SHARED["labels"]}
    bad = ModelReply(text="", model="fake", json=payload, usage=token_usage(SHARED["invalidUsage"]))
    model = from_function("fake:labels", lambda _: bad)
    with pytest.raises(InfrastructureError, match="invalid usage"):
        asyncio.run(generate_labels(model=model, rubric=RUBRIC, examples=EXAMPLES))
    model = from_function("fake:labels", lambda _: ModelReply(text="", model="fake", json=payload))
    draft = asyncio.run(generate_labels(model=model, rubric=RUBRIC, examples=EXAMPLES))
    assert draft.usage is None


@pytest.mark.parametrize("row", SHARED["invalid"], ids=lambda row: row["id"])
def test_invalid_suggestion_rejects_the_whole_draft(row: dict[str, Any]) -> None:
    model = from_function(
        "fake:labels", lambda _: ModelReply(text="", model="fake", json=row["reply"])
    )
    with pytest.raises(InfrastructureError, match=row["error"]):
        asyncio.run(generate_labels(model=model, rubric=RUBRIC, examples=EXAMPLES))


def test_disagreement_and_provider_failure_are_errors() -> None:
    reply = ModelReply(
        text=json.dumps({"labels": SHARED["labels"][:1]}),
        model="fake",
        json={"labels": SHARED["labels"]},
    )
    with pytest.raises(InfrastructureError, match="must match"):
        asyncio.run(
            generate_labels(
                model=from_function("fake:labels", lambda _: reply),
                rubric=RUBRIC,
                examples=EXAMPLES,
            )
        )
    calls: list[ModelRequest] = []

    def fail(request: ModelRequest) -> ModelReply:
        calls.append(request)
        raise ValueError("unavailable")

    with pytest.raises(InfrastructureError, match="unavailable"):
        asyncio.run(
            generate_labels(
                model=from_function("fake:labels", fail), rubric=RUBRIC, examples=EXAMPLES
            )
        )
    assert len(calls) == 1


def test_invalid_options_and_oversized_prompt_fail_before_the_call() -> None:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake")

    model = from_function("fake:labels", reply)
    with pytest.raises(TypeError, match="rubric"):
        asyncio.run(generate_labels(model=model, rubric=" ", examples=EXAMPLES))
    invalid: list[Any] = [[], ["\ufeff"], ["\ud800"], [42], "text"]
    for examples in invalid:
        with pytest.raises(TypeError, match="examples"):
            asyncio.run(generate_labels(model=model, rubric=RUBRIC, examples=examples))
    with pytest.raises(ValueError, match="65536"):
        asyncio.run(generate_labels(model=model, rubric=RUBRIC, examples=["é" * 32_768]))
    assert not requests
