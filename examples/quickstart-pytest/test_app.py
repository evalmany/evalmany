"""Tests of the app itself, with no eval: ordinary pytest, on the same production function."""

from __future__ import annotations

import pytest
from app import BadReply, parse_reply


def test_a_reply_that_is_not_json_is_bad() -> None:
    with pytest.raises(BadReply, match="not JSON"):
        parse_reply("the upload limit is 10 MB")


@pytest.mark.parametrize(
    ("reply", "message"),
    [
        ('{"intent": "refund", "escalate": false, "draft": "ok"}', '"intent" is not one of'),
        ('{"intent": "billing", "escalate": "yes", "draft": "ok"}', '"escalate" is not a boolean'),
        ('{"intent": "billing", "escalate": false, "draft": "  "}', '"draft" is not a reply'),
        ("[]", "not an object"),
    ],
    ids=["intent", "escalate", "draft", "object"],
)
def test_a_reply_without_a_usable_field_is_bad(reply: str, message: str) -> None:
    with pytest.raises(BadReply, match=message):
        parse_reply(reply)
