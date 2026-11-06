"""Hand-written model replies, not recordings. Calls stay offline."""

from __future__ import annotations

from collections.abc import Mapping, Sequence

from app import Model

PASSWORD_RESET = "I reset my password twice and the app still says it is wrong."
DUPLICATE_CHARGE = "You charged me twice for the March invoice. I want one charge refunded."
UPLOAD_CRASH = "The app crashes when I upload a PDF larger than 10 MB."
EMAIL_CHANGE = "How do I change the email address on my account?"

SAMPLES: Mapping[str, Sequence[str]] = {
    # Five usable answers. The case stops at the third pass, so it reads three of them.
    PASSWORD_RESET: (
        '{"intent": "account", "escalate": false, "draft": "Use the reset link I just sent."}',
        '{"intent": "account", "escalate": false, "draft": "Reset again from the login page."}',
        '{"intent": "account", "escalate": false, "draft": "Check spam for the reset email."}',
        '{"intent": "account", "escalate": false, "draft": "Send a new reset link now."}',
        '{"intent": "account", "escalate": false, "draft": "Reset once more, please."}',
    ),
    # One bad answer, then three good ones: the case passes at 3 of 4 trials.
    DUPLICATE_CHARGE: (
        '{"intent": "account", "escalate": false, "draft": "Check the invoice in billing."}',
        '{"intent": "billing", "escalate": true, "draft": "The refund is on its way."}',
        '{"intent": "billing", "escalate": true, "draft": "Refund sent for the second charge."}',
        '{"intent": "billing", "escalate": true, "draft": "A refund takes five days."}',
        '{"intent": "billing", "escalate": true, "draft": "Refunded the second charge today."}',
    ),
    # Two answers that a token limit cut off: the app raises on them, so those trials fail.
    UPLOAD_CRASH: (
        '{"intent": "bug", "escalate": false, "draft": "The upload limit',
        '{"intent": "bug", "escalate": false, "draft": "Try the upload from our web app."}',
        '{"intent": "bug", "escalate": false, "draft": "The upload needs a smaller file."}',
        '{"intent": "bug", "escalate": false, "draft": "We raised your upload limit."}',
        '{"intent": "bug", "escalate": false, "dra',
    ),
    # Three usable answers, and one that escalates a question that needs no person.
    EMAIL_CHANGE: (
        '{"intent": "account", "escalate": false, "draft": "Change the email in Settings."}',
        '{"intent": "account", "escalate": true, "draft": "A person will change it for you."}',
        '{"intent": "account", "escalate": false, "draft": "Settings has the email field."}',
        '{"intent": "account", "escalate": false, "draft": "Edit the email in Settings."}',
        '{"intent": "account", "escalate": false, "draft": "Change it in Settings, then confirm."}',
    ),
}


class FakeModel(Model):
    """Replays the replies of a message, one for each call, in order; the list then repeats.

    Each case of the eval has its own message, so its trials read its own samples. A message that
    this fake does not know raises a `LookupError`, so a case with no samples fails instead of
    passing on nothing.
    """

    def __init__(self, samples: Mapping[str, Sequence[str]] | None = None) -> None:
        self._samples = SAMPLES if samples is None else samples
        self._calls: dict[str, int] = {}

    def complete(self, system: str, user: str) -> str:
        replies = self._samples.get(user)
        if not replies:
            raise LookupError(f"the fake has no replies for {user!r}")
        call = self._calls.get(user, 0)
        self._calls[user] = call + 1
        return replies[call % len(replies)]
