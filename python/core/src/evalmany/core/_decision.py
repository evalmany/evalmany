"""Provider-neutral bounded questions about JSON state."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, NotRequired, Protocol, TypedDict

from evalmany.core._results import TokenUsage
from evalmany.core._util import call_function


class YesNoQuestion(TypedDict):
    """A named yes/no question. Question names in a request must be distinct."""

    kind: Literal["yesNo"]
    name: str
    text: str


class ScoreQuestion(TypedDict):
    """A named score question; answer probabilities follow the order of `levels`."""

    kind: Literal["score"]
    name: str
    text: str
    levels: Sequence[str]


class ChoiceQuestion(TypedDict):
    """A named choice question; answer probabilities have exactly the requested option keys."""

    kind: Literal["choice"]
    name: str
    text: str
    options: Sequence[str]


DecisionQuestion = YesNoQuestion | ScoreQuestion | ChoiceQuestion


class YesNoAnswer(TypedDict):
    """An answer with the requested name and kind, and a finite probability in [0, 1]."""

    kind: Literal["yesNo"]
    name: str
    probability: float


class ScoreAnswer(TypedDict):
    """Probabilities in `levels` order; sum to 1 within `1e-6`.

    Probabilities and optional confidence are finite values in [0, 1].
    The name and kind must match the requested question.
    """

    kind: Literal["score"]
    name: str
    probabilities: Sequence[float]
    confidence: NotRequired[float]


class ChoiceAnswer(TypedDict):
    """Probabilities with exactly the requested option keys; sum to 1 within `1e-6`.

    Probabilities and optional confidence are finite values in [0, 1].
    The name and kind must match the requested question.
    """

    kind: Literal["choice"]
    name: str
    probabilities: Mapping[str, float]
    confidence: NotRequired[float]


DecisionAnswer = YesNoAnswer | ScoreAnswer | ChoiceAnswer


@dataclass(frozen=True, slots=True)
class DecisionRequest:
    """JSON state and named questions sent to the decision client. Names must be distinct."""

    state: Any
    questions: Sequence[DecisionQuestion]


@dataclass(frozen=True, slots=True)
class DecisionReply:
    """The reply model and exactly one answer per question name; answer order does not matter."""

    model: str
    answers: Sequence[DecisionAnswer]
    usage: TokenUsage | None = None


class DecisionClient(Protocol):
    """An app-owned decision client. See `spec/decisions.md` for the full protocol.

    Allow asyncio task cancellation to propagate; this port has no separate signal parameter.
    """

    # The requested client identity; the reply records the model that answered separately.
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
