"""The model port: what a judge or a case generator asks of a model, and what it gets back."""

from __future__ import annotations

import inspect
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, TypedDict

from trialkit.core._results import TokenUsage
from trialkit.core._util import call_in_thread


class JsonSchema(TypedDict):
    """A JSON Schema that the reply must follow, and the name that providers ask for."""

    name: str
    schema: Mapping[str, Any]


@dataclass(frozen=True, slots=True)
class ModelMessage:
    role: Literal["system", "user", "assistant"]
    content: str


@dataclass(frozen=True, slots=True)
class ModelRequest:
    messages: Sequence[ModelMessage]
    # Ask for JSON that follows this schema, when the provider supports structured output.
    json_schema: JsonSchema | None = None
    temperature: float | None = None
    max_output_tokens: int | None = None


@dataclass(frozen=True, slots=True)
class ModelReply:
    text: str
    # The model that answered, as the provider reports it.
    model: str
    # The parsed JSON, when the provider returned structured output.
    json: Any = None
    usage: TokenUsage | None = None


class ModelClient(Protocol):
    @property
    def id(self) -> str:
        """`<provider>:<model>`, for example `openrouter:z-ai/glm-5.3-flash`."""

    async def generate(self, request: ModelRequest) -> ModelReply:
        """Returns the reply to the request.

        A client returns text only for a finished answer. A reply that is cut at a token or context
        limit, refused, filtered, failed or empty is no answer: the client raises an
        `InfrastructureError` with the reason of the provider, so that the trial ends in `error`
        and no scorer reads half an answer.
        """


@dataclass(frozen=True, slots=True)
class _FunctionClient:
    id: str
    function: Callable[[ModelRequest], ModelReply | Awaitable[ModelReply]] = field(repr=False)

    async def generate(self, request: ModelRequest) -> ModelReply:
        result: ModelReply | Awaitable[ModelReply]
        if inspect.iscoroutinefunction(self.function):
            result = self.function(request)
        else:
            result = await call_in_thread(lambda: self.function(request))
        return await result if inspect.isawaitable(result) else result


def from_function(
    id: str, generate: Callable[[ModelRequest], ModelReply | Awaitable[ModelReply]]
) -> ModelClient:
    """Makes a `ModelClient` from a function, for a client that has no adapter.

    The function may be async. A plain function runs in a worker thread, so a blocking call does
    not stop the event loop.
    """
    return _FunctionClient(id, generate)
