"""The app: one model call that routes a support message and drafts the reply.

`draft_reply` is the entry of the app, so it is the task of the eval. `Model` is the seam: the app
takes any object with `complete(system, user)`, so production passes a client and the eval passes
the fake of `fake_model.py`.
"""

from __future__ import annotations

import json
from typing import Any, Protocol, TypedDict

INTENTS = ("account", "billing", "bug", "other")

SYSTEM = (
    "You route support messages for a subscription app. Reply with one JSON object: "
    '"intent" is one of "account", "billing", "bug", "other"; '
    '"escalate" is true when a person must take over; '
    '"draft" is the reply to the customer, two sentences at most. '
    "Escalate a refund, a duplicate charge, and anything that loses data. "
    "A message with two problems: route the first one."
)


class Model(Protocol):
    """The one call that the app makes: a system prompt and the message, and the reply text."""

    def complete(self, system: str, user: str) -> str: ...


class Reply(TypedDict):
    intent: str
    escalate: bool
    draft: str


class BadReply(ValueError):
    """The reply is not a routable answer.

    The trial fails: a reply that the app cannot use is what the eval measures. It is no outage, so
    it is no `error`.
    """


def draft_reply(model: Model, message: str) -> Reply:
    return parse_reply(model.complete(SYSTEM, message))


def parse_reply(raw: str) -> Reply:
    try:
        parsed: Any = json.loads(raw)
    except json.JSONDecodeError as error:
        raise BadReply(f"the reply is not JSON: {raw!r}") from error
    return _checked(parsed)


def _checked(value: Any) -> Reply:
    if not isinstance(value, dict):
        raise BadReply(f"the reply is not an object: {value!r}")
    intent, escalate, draft = value.get("intent"), value.get("escalate"), value.get("draft")
    if intent not in INTENTS:
        raise BadReply(f'"intent" is not one of {INTENTS}: {intent!r}')
    if not isinstance(escalate, bool):
        raise BadReply(f'"escalate" is not a boolean: {escalate!r}')
    if not isinstance(draft, str) or not draft.strip():
        raise BadReply(f'"draft" is not a reply: {draft!r}')
    return {"intent": intent, "escalate": escalate, "draft": draft}
