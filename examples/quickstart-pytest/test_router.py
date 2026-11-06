"""The eval: one test for each message, and the body of each test as its trials.

`describe_eval` marks this module, so every test function here is one case of the eval
`support-router`, and its body runs up to five times: `trials=5` with the verdict `majority` passes
a case at three passing trials, and early stop ends the case there. `pytest -v` prints the trial
counts next to each test, so a case that passed 3 of 4 trials does not look like a steady one.

The app is called through the fixture `run`, which is the task that `describe_eval` declares.
"""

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
from trialkit.pytest import describe_eval, eval_case

# One fake for the whole module: each message has its own replies, in their own order.
MODEL = FakeModel()


def route(message: str) -> Reply:
    """The app, with the fake in place of the model: the task of the eval."""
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


def test_password_reset(run):
    """Five usable replies: the case stops at the third pass, so it prints 3/3 trials."""
    reply = run(PASSWORD_RESET)
    assert reply["intent"] == "account"
    assert reply["escalate"] is False
    assert "reset" in reply["draft"].lower()


@eval_case(tags=["regression"])
def test_duplicate_charge(run):
    """One reply routes a duplicate charge to `account`: 3 passes of 4 trials."""
    reply = run(DUPLICATE_CHARGE)
    assert reply["intent"] == "billing"
    assert reply["escalate"] is True, "a duplicate charge needs a person"


def test_upload_crash(run):
    """A reply that a token limit cut off raises `BadReply`: 3 passes of 4 trials."""
    reply = run(UPLOAD_CRASH)
    assert reply["intent"] == "bug"
    assert "upload" in reply["draft"].lower()


def test_email_change(run):
    """One reply escalates a question that needs no person: 3 passes of 4 trials."""
    reply = run(EMAIL_CHANGE)
    assert reply["intent"] == "account"
    assert reply["escalate"] is False
    assert "settings" in reply["draft"].lower()
