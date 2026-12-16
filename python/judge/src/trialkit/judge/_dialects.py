"""The request and reply formats of the model clients: Chat Completions, Responses and Messages.

A `*_body` function makes the JSON body of a request. A `*_reply` function reads the JSON body of
an answer. A reply is text only when the provider says that the answer is finished. A cut, refused,
filtered, failed or empty reply raises an `InfrastructureError` that names the client `id` and the
reason of the provider, so that no one reads half an answer as an answer. `spec/model-clients.md`
states the rules for both languages.
"""

from __future__ import annotations

import contextlib
import math
from collections.abc import Iterator, Mapping
from typing import Any, TypeGuard

from trialkit.core import InfrastructureError, JsonSchema, ModelReply, ModelRequest, TokenUsage
from trialkit.core.adapter import misuse
from trialkit.core.internal import MeteredResponseError, finite_number
from trialkit.core.util import canonical_json, describe_value, trim_text

from ._reply import loads_strict

# Messages needs a version header. From this version on, the API refuses `temperature`.
ANTHROPIC_VERSION = "2026-10-21"
# Messages needs `max_tokens`. The case generator asks for as many.
_DEFAULT_MAX_TOKENS = 4096


def _messages(request: ModelRequest) -> list[dict[str, str]]:
    return [{"role": message.role, "content": message.content} for message in request.messages]


def chat_body(model: str, max_output_tokens_param: str, request: ModelRequest) -> dict[str, Any]:
    body: dict[str, Any] = {"model": model, "messages": _messages(request)}
    if request.temperature is not None:
        body["temperature"] = request.temperature
    if request.max_output_tokens is not None:
        body[max_output_tokens_param] = request.max_output_tokens
    if request.json_schema is not None:
        body["response_format"] = chat_format(request.json_schema)
    return body


def chat_format(json_schema: JsonSchema) -> dict[str, Any]:
    return {"type": "json_schema", "json_schema": {**json_schema, "strict": True}}


def responses_body(model: str, request: ModelRequest) -> dict[str, Any]:
    # A response that the server stores stays there: a judge has no use for it.
    body: dict[str, Any] = {"model": model, "input": _messages(request), "store": False}
    if request.temperature is not None:
        body["temperature"] = request.temperature
    if request.max_output_tokens is not None:
        body["max_output_tokens"] = request.max_output_tokens
    if request.json_schema is not None:
        body["text"] = {
            "format": {
                "type": "json_schema",
                "name": request.json_schema["name"],
                "schema": request.json_schema["schema"],
                "strict": True,
            }
        }
    return body


def messages_body(model: str, request: ModelRequest) -> dict[str, Any]:
    if request.temperature is not None:
        raise misuse(
            TypeError(
                f"anthropic_model: the API version {ANTHROPIC_VERSION} refuses temperature, "
                f"got {describe_value(request.temperature)}. Leave temperature unset"
            )
        )
    system: list[str] = []
    messages: list[dict[str, str]] = []
    for message in request.messages:
        if message.role != "system":
            messages.append({"role": message.role, "content": message.content})
        elif messages:
            raise misuse(
                TypeError(
                    "anthropic_model: system messages must precede user and assistant messages"
                )
            )
        else:
            system.append(message.content)
    max_tokens = request.max_output_tokens
    body: dict[str, Any] = {
        "model": model,
        "max_tokens": _DEFAULT_MAX_TOKENS if max_tokens is None else max_tokens,
        "messages": messages,
    }
    if system:
        body["system"] = "\n\n".join(system)
    if request.json_schema is not None:
        body["output_config"] = {
            "format": {"type": "json_schema", "schema": request.json_schema["schema"]}
        }
    return body


def chat_reply(id: str, data: object, *, wants_json: bool) -> ModelReply:
    body = _object(data)
    usage = body.get("usage")
    tokens = _tokens(
        input_tokens=_pick(usage, "prompt_tokens"),
        output_tokens=_pick(usage, "completion_tokens"),
        cached_input_tokens=_pick(usage, "prompt_tokens_details", "cached_tokens"),
        reasoning_tokens=_pick(usage, "completion_tokens_details", "reasoning_tokens"),
        cost=_pick(usage, "cost"),
    )
    try:
        choices: Any = body.get("choices")
        has_choice = isinstance(choices, list) and bool(choices)
        choice = _object(choices[0]) if has_choice else {}
        # A provider can report a failure with HTTP 200, and send partial text with it.
        problem = body.get("error")
        if not isinstance(problem, dict):
            problem = choice.get("error")
        if isinstance(problem, dict):
            raise _provider_error(id, problem)
        if not has_choice:
            raise InfrastructureError(f"{id}: the reply has no choices")
        message = choice.get("message")
        if not isinstance(message, dict):
            raise InfrastructureError(f"{id}: the reply has no message")
        model = _model_name(id, body)
        text = _chat_text(id, message, choice.get("finish_reason"))
        return _answer(text, model, tokens, wants_json=wants_json)
    except InfrastructureError as error:
        raise MeteredResponseError(str(error), tokens) from error


def _provider_error(id: str, problem: Mapping[str, Any]) -> InfrastructureError:
    """`<id>: provider error <type> <code>: <message>`, without the fields that are missing."""
    kind, code, message = problem.get("type"), problem.get("code"), problem.get("message")
    text = f"{id}: provider error"
    if isinstance(kind, str) and kind:
        text += f" {kind}"
    if finite_number(code) or (isinstance(code, str) and code):
        text += f" {canonical_json(code) if finite_number(code) else code}"
    if isinstance(message, str) and message:
        text += f": {message}"
    return InfrastructureError(text)


def _chat_text(id: str, message: Mapping[str, Any], finish_reason: object) -> str:
    refusal = message.get("refusal")
    if isinstance(refusal, str) and refusal:
        raise InfrastructureError(f"{id}: refusal: {describe_value(refusal)}")
    if isinstance(finish_reason, str) and finish_reason != "stop":
        raise InfrastructureError(f"{id}: finish_reason: {describe_value(finish_reason)}")
    content = message.get("content")
    text = content if isinstance(content, str) else ""
    if not trim_text(text):
        raise InfrastructureError(f"{id}: the reply has no text content")
    if finish_reason != "stop":
        raise InfrastructureError(f"{id}: the reply has no finish_reason")
    return text


def responses_reply(id: str, data: object, *, wants_json: bool) -> ModelReply:
    body = _object(data)
    usage = body.get("usage")
    tokens = _tokens(
        input_tokens=_pick(usage, "input_tokens"),
        output_tokens=_pick(usage, "output_tokens"),
        cached_input_tokens=_pick(usage, "input_tokens_details", "cached_tokens"),
        reasoning_tokens=_pick(usage, "output_tokens_details", "reasoning_tokens"),
    )
    try:
        status = body.get("status")
        if status != "completed":
            raise InfrastructureError(
                f"{id}: response status {describe_value(status)}{_status_reason(body)}"
            )
        model = _model_name(id, body)
        text = _responses_text(id, body.get("output"))
        return _answer(text, model, tokens, wants_json=wants_json)
    except InfrastructureError as error:
        raise MeteredResponseError(str(error), tokens) from error


def _status_reason(response: Mapping[str, Any]) -> str:
    """`: <reason>` from the error or the incomplete details of a response, or nothing."""
    error = _object(response.get("error"))
    incomplete = _object(response.get("incomplete_details"))
    for reason in (error.get("message"), error.get("code"), incomplete.get("reason")):
        if isinstance(reason, str) and reason:
            return f": {reason}"
    return ""


def _responses_text(id: str, output: object) -> str:
    texts: list[str] = []
    for part in _message_parts(output):
        if part.get("type") == "refusal":
            refusal = part.get("refusal")
            reason = refusal if isinstance(refusal, str) and refusal else "refused"
            raise InfrastructureError(f"{id}: refusal: {describe_value(reason)}")
        text = part.get("text")
        if part.get("type") == "output_text" and isinstance(text, str):
            texts.append(text)
    joined = "".join(texts)
    if not trim_text(joined):
        raise InfrastructureError(f"{id}: the reply has no text content")
    return joined


def _message_parts(output: object) -> Iterator[Mapping[str, Any]]:
    """The content parts of the `message` items of an output. Other items are not text."""
    for item in output if isinstance(output, list) else ():
        message = _object(item)
        content = message.get("content")
        if message.get("type") == "message" and isinstance(content, list):
            yield from map(_object, content)


def messages_reply(id: str, data: object, *, wants_json: bool) -> ModelReply:
    body = _object(data)
    tokens = _messages_usage(body.get("usage"))
    try:
        stop_reason = body.get("stop_reason")
        if stop_reason not in ("end_turn", "stop_sequence"):
            raise InfrastructureError(f"{id}: stop_reason: {describe_value(stop_reason)}")
        model = _model_name(id, body)
        content = body.get("content")
        blocks = map(_object, content) if isinstance(content, list) else ()
        text = "".join(
            block["text"]
            for block in blocks
            if block.get("type") == "text" and isinstance(block.get("text"), str)
        )
        if not trim_text(text):
            raise InfrastructureError(f"{id}: the reply has no text content")
        return _answer(text, model, tokens, wants_json=wants_json)
    except InfrastructureError as error:
        raise MeteredResponseError(str(error), tokens) from error


def _messages_usage(usage: object) -> TokenUsage | None:
    # The input of a call is the sum of its three counts. A count that is missing adds nothing.
    inputs = [
        _pick(usage, name)
        for name in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")
    ]
    counts = [count for count in inputs if _is_count(count)]
    return _tokens(
        input_tokens=sum(counts) if counts else None,
        output_tokens=_pick(usage, "output_tokens"),
        cached_input_tokens=inputs[2],
    )


def _object(value: object) -> Mapping[str, Any]:
    """The value when it is a JSON object, else an empty one: any other body has no field."""
    return value if isinstance(value, dict) else {}


def _model_name(id: str, body: Mapping[str, Any]) -> str:
    model = body.get("model")
    if not isinstance(model, str) or not model:
        raise InfrastructureError(f"{id}: the reply has no model")
    return model


def _answer(text: str, model: str, usage: TokenUsage | None, *, wants_json: bool) -> ModelReply:
    parsed = None
    if wants_json:
        # Text that is not JSON stays text: the judge decides whether it is a valid verdict.
        with contextlib.suppress(ValueError, TypeError, RecursionError):
            parsed = loads_strict(text)
    return ModelReply(text=text, model=model, json=parsed, usage=usage)


def _pick(value: object, *path: str) -> object:
    for key in path:
        if not isinstance(value, dict):
            return None
        value = value.get(key)
    return value


def _is_cost(value: object) -> TypeGuard[int | float]:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    try:
        return value >= 0 and math.isfinite(value)
    except OverflowError:
        return False


def _is_count(value: object) -> TypeGuard[int | float]:
    return _is_cost(value) and value % 1 == 0


def _tokens(**reported: Any) -> TokenUsage | None:
    """The usage that the provider reported. A count that is missing or no number is left out."""
    counts: dict[str, Any] = {
        key: value for key, value in reported.items() if key != "cost" and _is_count(value)
    }
    cost = reported.get("cost")
    if _is_cost(cost):
        counts["cost"] = cost
    return TokenUsage(**counts) if counts else None
