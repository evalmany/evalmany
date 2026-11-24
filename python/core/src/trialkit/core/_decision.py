"""Provider-neutral bounded questions about JSON state."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, NotRequired, Protocol, TypedDict

from trialkit.core._results import TokenUsage
from trialkit.core._util import call_function


class YesNoQuestion(TypedDict):
    kind: Literal["yesNo"]
    name: str
    text: str


class ScoreQuestion(TypedDict):
    kind: Literal["score"]
    name: str
    text: str
    levels: Sequence[str]


class ChoiceQuestion(TypedDict):
    kind: Literal["choice"]
    name: str
    text: str
    options: Sequence[str]


DecisionQuestion = YesNoQuestion | ScoreQuestion | ChoiceQuestion


class YesNoAnswer(TypedDict):
    kind: Literal["yesNo"]
    name: str
    probability: float


class ScoreAnswer(TypedDict):
    kind: Literal["score"]
    name: str
    probabilities: Sequence[float]
    confidence: NotRequired[float]


class ChoiceAnswer(TypedDict):
    kind: Literal["choice"]
    name: str
    probabilities: Mapping[str, float]
    confidence: NotRequired[float]


DecisionAnswer = YesNoAnswer | ScoreAnswer | ChoiceAnswer


@dataclass(frozen=True, slots=True)
class DecisionRequest:
    state: Any
    questions: Sequence[DecisionQuestion]


@dataclass(frozen=True, slots=True)
class DecisionReply:
    model: str
    answers: Sequence[DecisionAnswer]
    usage: TokenUsage | None = None


class DecisionClient(Protocol):
    @property
    def id(self) -> str: ...

    async def decide(self, request: DecisionRequest) -> DecisionReply: ...


@dataclass(frozen=True, slots=True)
class _FunctionClient:
    id: str
    function: Callable[[DecisionRequest], DecisionReply | Awaitable[DecisionReply]] = field(
        repr=False
    )

    async def decide(self, request: DecisionRequest) -> DecisionReply:
        reply: DecisionReply = await call_function(self.function, request)
        return reply


def from_decision_function(
    id: str, decide: Callable[[DecisionRequest], DecisionReply | Awaitable[DecisionReply]]
) -> DecisionClient:
    """Adapt a synchronous or asynchronous function to the decision port."""
    if not isinstance(id, str) or not id:
        raise TypeError("from_decision_function: id must be a non-empty string")
    if not callable(decide):
        raise TypeError("from_decision_function: decide must be a function")
    return _FunctionClient(id, decide)
