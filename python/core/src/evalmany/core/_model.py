"""The model port: what a judge or a case generator asks of a model, and what it gets back."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, TypedDict

from evalmany.core._jsontext import describe_value
from evalmany.core._results import TokenUsage
from evalmany.core._util import call_function


class JsonSchema(TypedDict):
    """A JSON Schema that the reply must follow, and the name that providers ask for."""

    name: str
    schema: Mapping[str, Any]


@dataclass(frozen=True, slots=True)
class ModelMessage:
    """One message of a model request."""

    role: Literal["system", "user", "assistant"]
    content: str


@dataclass(frozen=True, slots=True)
class ModelRequest:
    """What a model client sends. Unset `temperature` and `max_output_tokens` send no field."""

    messages: Sequence[ModelMessage]
    # Ask for JSON that follows this schema, when the provider supports structured output.
    json_schema: JsonSchema | None = None
    temperature: float | None = None
    max_output_tokens: int | None = None


@dataclass(frozen=True, slots=True)
class ModelReply:
    """A finished reply: its text, the answering model, and optional usage."""

    text: str
    # The model that answered, as the provider reports it.
    model: str
    # The parsed JSON, when the provider returned structured output.
    json: Any = None
    usage: TokenUsage | None = None


class ModelClient(Protocol):
    """The port to a model provider. Judges and model-based scorers use it."""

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
        reply: ModelReply = await call_function(self.function, request)
        return reply


def from_function(
    id: str, generate: Callable[[ModelRequest], ModelReply | Awaitable[ModelReply]]
) -> ModelClient:
    """Makes a `ModelClient` from a function, for a client that has no adapter.

    The function may be async. A plain function runs in a worker thread, so a blocking call does
    not stop the event loop.
    """
    if not isinstance(id, str) or id == "":
        raise TypeError(f"from_function: id must be a non-empty string, got {describe_value(id)}")
    if not callable(generate):
        raise TypeError(
            f"from_function: generate must be a function, got {describe_value(generate)}"
        )
    return _FunctionClient(id, generate)
