"""How the clients read the body of a reply: what is an answer, and what is not.

`spec/fixtures/model-replies.json` pins the cases that both languages share. These tables pin the
rest of the Python reader: bodies of another shape, the order of the checks, usage and JSON.
"""

from __future__ import annotations

from typing import Any

import pytest

from trialkit.core import InfrastructureError, ModelReply, TokenUsage
from trialkit.judge._dialects import chat_reply, messages_reply, responses_reply


def _chat(
    content: Any = "ok",
    *,
    finish: Any = "stop",
    message: dict[str, Any] | None = None,
    **body: Any,
) -> dict[str, Any]:
    choice = {"message": {"content": content, **(message or {})}, "finish_reason": finish}
    return {"model": "m", "choices": [choice], **body}


def _responses(*parts: Any, status: Any = "completed", **body: Any) -> dict[str, Any]:
    output = [{"type": "message", "content": list(parts)}]
    return {"model": "m", "status": status, "output": output, **body}


def _text(text: str) -> dict[str, Any]:
    return {"type": "output_text", "text": text}


def _messages(*blocks: Any, stop: Any = "end_turn", **body: Any) -> dict[str, Any]:
    return {"model": "m", "stop_reason": stop, "content": list(blocks), **body}


def _block(text: Any) -> dict[str, Any]:
    return {"type": "text", "text": text}


def _refused(read: Any, body: Any, message: str) -> None:
    with pytest.raises(InfrastructureError) as caught:
        read("fake", body, wants_json=False)
    assert str(caught.value) == f"fake: {message}"


@pytest.mark.parametrize(
    ("body", "message"),
    [
        (_chat(finish="tool_calls"), 'finish_reason: "tool_calls"'),
        # The reason that ended the reply comes before the text that it left.
        (_chat("", finish="length"), 'finish_reason: "length"'),
        (_chat("ok", finish=None), "the reply has no finish_reason"),
        (_chat("  \n\t", finish="stop"), "the reply has no text content"),
        (_chat(None, finish=None), "the reply has no text content"),
        (_chat(["ok"]), "the reply has no text content"),
        # A refusal is no answer even when the model also wrote text and stopped.
        (_chat("ok", message={"refusal": "no"}), 'refusal: "no"'),
        (_chat("ok", message={"refusal": ""}), None),
        ({"model": "m", "choices": []}, "the reply has no choices"),
        ({"model": "m", "choices": "ok"}, "the reply has no choices"),
        ({"model": "m", "choices": ["ok"]}, "the reply has no message"),
        ({"model": "m", "choices": [{"message": "ok"}]}, "the reply has no message"),
        ({**_chat(), "model": ""}, "the reply has no model"),
        ({**_chat(), "model": 5}, "the reply has no model"),
        # The body of another kind has no field.
        ([_chat()], "the reply has no choices"),
        ("ok", "the reply has no choices"),
        (None, "the reply has no choices"),
    ],
)
def test_chat_reply_is_text_only_for_a_finished_answer(body: Any, message: str | None) -> None:
    if message is None:
        assert chat_reply("fake", body, wants_json=False).text == "ok"
    else:
        _refused(chat_reply, body, message)


@pytest.mark.parametrize(
    ("body", "message"),
    [
        (_responses(_text("ok"), status="in_progress"), 'response status "in_progress"'),
        (_responses(_text("ok"), status=None), "response status null"),
        # The status comes before the model and the text.
        ({"output": [], "status": "queued"}, 'response status "queued"'),
        (
            _responses(
                status="failed",
                error={"message": "m", "code": "c"},
                incomplete_details={"reason": "r"},
            ),
            'response status "failed": m',
        ),
        (
            _responses(status="failed", error={"message": "", "code": "c"}),
            'response status "failed": c',
        ),
        (
            _responses(status="incomplete", error=None, incomplete_details={"reason": "r"}),
            'response status "incomplete": r',
        ),
        (_responses(status="incomplete", error={"message": 5}), 'response status "incomplete"'),
        ({**_responses(_text("ok")), "model": ""}, "the reply has no model"),
        (_responses(), "the reply has no text content"),
        (_responses(_text(" \n")), "the reply has no text content"),
        (_responses({"type": "summary_text", "text": "ok"}), "the reply has no text content"),
        (_responses({"type": "output_text", "text": 5}), "the reply has no text content"),
        ({"model": "m", "status": "completed"}, "the reply has no text content"),
        ({"model": "m", "status": "completed", "output": "ok"}, "the reply has no text content"),
        (
            {"model": "m", "status": "completed", "output": ["ok", {"type": "message"}]},
            "the reply has no text content",
        ),
        (_responses({"type": "refusal", "refusal": ""}), 'refusal: "refused"'),
        (_responses({"type": "refusal"}, _text("ok")), 'refusal: "refused"'),
        ([], "response status null"),
        (None, "response status null"),
    ],
)
def test_responses_reply_is_text_only_for_a_completed_response(body: Any, message: str) -> None:
    _refused(responses_reply, body, message)


@pytest.mark.parametrize(
    ("body", "message"),
    [
        (_messages(_block("ok"), stop="tool_use"), 'stop_reason: "tool_use"'),
        (_messages(_block("ok"), stop="pause_turn"), 'stop_reason: "pause_turn"'),
        (_messages(_block("ok"), stop=None), "stop_reason: null"),
        ({"model": "m", "content": [_block("ok")]}, "stop_reason: null"),
        # The stop reason comes before the model and the text.
        ({"stop_reason": "max_tokens", "content": []}, 'stop_reason: "max_tokens"'),
        ({**_messages(_block("ok")), "model": ""}, "the reply has no model"),
        (
            _messages({"type": "tool_use", "name": "f", "input": {}}),
            "the reply has no text content",
        ),
        (_messages(_block(" \n")), "the reply has no text content"),
        (_messages(_block(5), {"type": "thinking", "text": "ok"}), "the reply has no text content"),
        (
            {"model": "m", "stop_reason": "end_turn", "content": "ok"},
            "the reply has no text content",
        ),
        ({"model": "m", "stop_reason": "end_turn"}, "the reply has no text content"),
        ([], "stop_reason: null"),
        ("ok", "stop_reason: null"),
        (None, "stop_reason: null"),
    ],
)
def test_messages_reply_is_text_only_for_a_finished_turn(body: Any, message: str) -> None:
    _refused(messages_reply, body, message)


def test_the_text_of_a_responses_reply_joins_every_output_text_part_in_order() -> None:
    body = {
        "model": "m",
        "status": "completed",
        "output": [
            {"type": "reasoning", "summary": [{"type": "summary_text", "text": "private"}]},
            {"type": "message", "content": [_text("a"), {"type": "annotation"}, _text("b")]},
            {"type": "function_call", "name": "f"},
            {"type": "message", "content": [_text("c")]},
        ],
    }
    assert responses_reply("fake", body, wants_json=False).text == "abc"


def test_the_text_of_a_messages_reply_joins_every_text_block_and_skips_the_rest() -> None:
    body = _messages(
        _block("a"),
        {"type": "thinking", "thinking": "private"},
        {"type": "redacted_thinking", "data": "x"},
        _block("b"),
        {"type": "tool_use", "name": "f"},
    )
    assert messages_reply("fake", body, wants_json=False).text == "ab"


CHAT_USAGE = {
    "prompt_tokens": 12,
    "completion_tokens": 5,
    "prompt_tokens_details": {"cached_tokens": 3},
    "completion_tokens_details": {"reasoning_tokens": 2},
    "cost": 0.5,
}
RESPONSES_USAGE = {
    "input_tokens": 12,
    "output_tokens": 5,
    "input_tokens_details": {"cached_tokens": 3},
    "output_tokens_details": {"reasoning_tokens": 2},
    "cost": 0.5,
}


@pytest.mark.parametrize(
    ("usage", "expected"),
    [
        (CHAT_USAGE, TokenUsage(12, 5, 3, 2, 0.5)),
        ({"completion_tokens": 7}, TokenUsage(output_tokens=7)),
        ({"prompt_tokens_details": {"cached_tokens": 0}}, TokenUsage(cached_input_tokens=0)),
        # A count that is no number is not a count, and a missing count is absent.
        (
            {
                "prompt_tokens": float("inf"),
                "completion_tokens": -3,
                "prompt_tokens_details": {"cached_tokens": 2.5},
                "cost": 0.5,
            },
            TokenUsage(cost=0.5),
        ),
        ({"prompt_tokens": 12, "cost": -0.5}, TokenUsage(input_tokens=12)),
        ({"prompt_tokens": 12, "cost": float("inf")}, TokenUsage(input_tokens=12)),
        ({"prompt_tokens": 12, "cost": float("nan")}, TokenUsage(input_tokens=12)),
        ({"prompt_tokens": True, "completion_tokens": "5", "cost": None}, None),
        ({"prompt_tokens_details": "x", "completion_tokens_details": [1]}, None),
        ({}, None),
        ("usage", None),
        (None, None),
    ],
)
def test_chat_usage_keeps_the_numbers_that_the_server_reported(
    usage: Any, expected: TokenUsage | None
) -> None:
    assert chat_reply("fake", _chat(usage=usage), wants_json=False).usage == expected


@pytest.mark.parametrize(
    ("usage", "expected"),
    [
        # Responses has no `cost` field in the contract: a server that sends one is not read.
        (RESPONSES_USAGE, TokenUsage(12, 5, 3, 2)),
        ({"output_tokens": 7}, TokenUsage(output_tokens=7)),
        ({"input_tokens": "12"}, None),
        (
            {
                "input_tokens": float("inf"),
                "output_tokens": -1,
                "input_tokens_details": {"cached_tokens": 3.5},
                "output_tokens_details": {"reasoning_tokens": 2},
            },
            TokenUsage(reasoning_tokens=2),
        ),
        (None, None),
    ],
)
def test_responses_usage_has_no_cost(usage: Any, expected: TokenUsage | None) -> None:
    reply = responses_reply("fake", _responses(_text("ok"), usage=usage), wants_json=False)
    assert reply.usage == expected


@pytest.mark.parametrize(
    ("usage", "expected"),
    [
        (
            {
                "input_tokens": 12,
                "cache_creation_input_tokens": 4,
                "cache_read_input_tokens": 3,
                "output_tokens": 5,
            },
            TokenUsage(input_tokens=19, output_tokens=5, cached_input_tokens=3),
        ),
        # A cache count that is missing adds nothing to the input.
        ({"input_tokens": 12, "output_tokens": 5}, TokenUsage(12, 5)),
        ({"cache_creation_input_tokens": 4}, TokenUsage(input_tokens=4)),
        ({"cache_read_input_tokens": 0}, TokenUsage(input_tokens=0, cached_input_tokens=0)),
        ({"input_tokens": 12, "cache_read_input_tokens": None}, TokenUsage(input_tokens=12)),
        ({"input_tokens": True, "cache_creation_input_tokens": "4"}, None),
        (
            {
                "input_tokens": float("inf"),
                "cache_creation_input_tokens": -2,
                "cache_read_input_tokens": 3,
                "output_tokens": 1.5,
            },
            TokenUsage(input_tokens=3, cached_input_tokens=3),
        ),
        (
            {"input_tokens": 1e308, "cache_creation_input_tokens": 1e308, "output_tokens": 2},
            TokenUsage(output_tokens=2),
        ),
        (
            {"input_tokens": 10**400, "cache_read_input_tokens": 3},
            TokenUsage(input_tokens=3, cached_input_tokens=3),
        ),
        ({"output_tokens": 5}, TokenUsage(output_tokens=5)),
        ({}, None),
        (None, None),
    ],
)
def test_messages_input_is_the_sum_of_the_counts_that_the_provider_reported(
    usage: Any, expected: TokenUsage | None
) -> None:
    reply = messages_reply("fake", _messages(_block("ok"), usage=usage), wants_json=False)
    assert reply.usage == expected


@pytest.mark.parametrize(
    ("read", "body"),
    [
        (chat_reply, _chat('{"pass":true}')),
        (responses_reply, _responses(_text('{"pass":true}'))),
        (messages_reply, _messages(_block('{"pass":true}'))),
    ],
    ids=["chat", "responses", "messages"],
)
def test_json_is_parsed_only_when_the_request_had_a_schema(read: Any, body: Any) -> None:
    with_schema: ModelReply = read("fake", body, wants_json=True)
    without: ModelReply = read("fake", body, wants_json=False)
    assert (with_schema.text, with_schema.json) == ('{"pass":true}', {"pass": True})
    assert (without.text, without.json) == ('{"pass":true}', None)


# JSON has no `NaN` or `Infinity`: `json.loads` reads them, and `JSON.parse` does not.
NOT_JSON = [
    pytest.param("```json\n{}\n```", id="fence"),
    pytest.param("not JSON", id="words"),
    pytest.param("{", id="open-brace"),
    pytest.param("[" * 100_000, id="nested-too-deeply"),
    pytest.param("NaN", id="nan"),
    pytest.param("Infinity", id="infinity"),
    pytest.param("-Infinity", id="negative-infinity"),
    pytest.param('{"score": NaN}', id="nan-in-object"),
    pytest.param("[1, Infinity]", id="infinity-in-array"),
]


@pytest.mark.parametrize(
    ("read", "make"),
    [
        (chat_reply, _chat),
        (responses_reply, lambda text: _responses(_text(text))),
        (messages_reply, lambda text: _messages(_block(text))),
    ],
    ids=["chat", "responses", "messages"],
)
@pytest.mark.parametrize("text", NOT_JSON)
def test_text_that_is_not_json_stays_text_for_the_judge_to_read(
    read: Any, make: Any, text: str
) -> None:
    reply: ModelReply = read("fake", make(text), wants_json=True)
    assert (reply.text, reply.json) == (text, None)


@pytest.mark.parametrize("message", [{"content": "ok", "refusal": None}, {"content": "ok"}])
def test_a_message_without_a_refusal_is_an_answer(message: dict[str, Any]) -> None:
    # `refusal` is `null` in the replies of OpenAI and missing in those of other servers.
    body = {"model": "m", "choices": [{"message": message, "finish_reason": "stop"}]}
    assert chat_reply("fake", body, wants_json=False).text == "ok"
