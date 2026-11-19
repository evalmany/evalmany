"""One case per test. `trials=5` with `majority` stops at three passes, so 3/4 stays visible."""

from __future__ import annotations

from app import SYSTEM, Reply, draft_reply
from fake_model import (
    DUPLICATE_CHARGE,
    EMAIL_CHANGE,
    PASSWORD_RESET,
    UPLOAD_CRASH,
    FakeModel,
)

from trialkit.core import rate, tag
from trialkit.pytest import RunFixture, describe_eval, eval_case

# One fake for the whole module: each message has its own replies, in their own order.
MODEL = FakeModel()


def route(message: str) -> Reply:
    return draft_reply(MODEL, message)


pytestmark = describe_eval(
    "support-router",
    task=route,
    trials=5,
    verdict="majority",
    checks=[
        rate("pass rate").at_least(0.75),
        rate("regression pass rate", where=tag("regression")).at_least(1),
    ],
    labels={"model": "fake:hand-written"},
    config={"system_prompt": SYSTEM, "model": "fake", "replies": "hand-written"},
)


def test_password_reset(eval_run: RunFixture) -> None:
    reply: Reply = eval_run(PASSWORD_RESET)
    assert reply["intent"] == "account"
    assert reply["escalate"] is False
    assert "reset" in reply["draft"].lower()


@eval_case(tags=["regression"])
def test_duplicate_charge(eval_run: RunFixture) -> None:
    reply: Reply = eval_run(DUPLICATE_CHARGE)
    assert reply["intent"] == "billing"
    assert reply["escalate"] is True, "a duplicate charge needs a person"


def test_upload_crash(eval_run: RunFixture) -> None:
    reply: Reply = eval_run(UPLOAD_CRASH)
    assert reply["intent"] == "bug"
    assert "upload" in reply["draft"].lower()


def test_email_change(eval_run: RunFixture) -> None:
    reply: Reply = eval_run(EMAIL_CHANGE)
    assert reply["intent"] == "account"
    assert reply["escalate"] is False
    assert "settings" in reply["draft"].lower()
