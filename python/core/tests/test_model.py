"""Tests of the model port in `evalmany.core`: `from_function` and the reply types."""

from __future__ import annotations

import asyncio
import threading
from typing import Any

import pytest

from evalmany.core import (
    JsonSchema,
    ModelMessage,
    ModelReply,
    ModelRequest,
    TokenUsage,
    from_function,
)

REQUEST = ModelRequest(messages=(ModelMessage("user", "hi"),))


@pytest.mark.parametrize(("id", "option"), [("", "id"), (7, "id"), ("fake:model", "generate")])
def test_invalid_adapter_arguments_fail_at_creation(id: Any, option: str) -> None:
    with pytest.raises(TypeError, match=rf"from_function: {option} must be"):
        from_function(id, 7)  # type: ignore[arg-type]


def test_a_plain_function_runs_in_a_worker_thread() -> None:
    seen: list[threading.Thread] = []

    def generate(request: ModelRequest) -> ModelReply:
        seen.append(threading.current_thread())
        return ModelReply(text="ok", model="m")

    client = from_function("fake:model", generate)
    reply = asyncio.run(client.generate(REQUEST))

    assert client.id == "fake:model"
    assert reply.text == "ok"
    assert seen[0] is not threading.main_thread()


def test_an_async_function_gives_its_reply_with_its_usage_as_a_token_usage() -> None:
    async def generate(request: ModelRequest) -> ModelReply:
        return ModelReply(text="async", model="m", usage=TokenUsage(input_tokens=2, cost=0.5))

    reply = asyncio.run(from_function("fake:model", generate).generate(REQUEST))

    assert reply.usage == TokenUsage(input_tokens=2, cost=0.5)


def test_a_json_schema_has_a_name_and_a_schema() -> None:
    assert JsonSchema.__required_keys__ == {"name", "schema"}
