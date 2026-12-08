"""The model clients of this package, on the standard library: OpenAI-compatible and Anthropic.

`openai_model` calls Chat Completions or Responses, and `anthropic_model` calls Messages. Both send
requests through one transport (`_http`) and read replies by one rule (`_dialects`).
"""

from __future__ import annotations

import ipaddress
import math
import urllib.parse
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Literal

from trialkit.core import (
    JsonSchema,
    ModelClient,
    ModelMessage,
    ModelReply,
    ModelRequest,
    from_function,
)
from trialkit.core.util import describe_value

from ._dialects import (
    ANTHROPIC_VERSION,
    chat_body,
    chat_reply,
    messages_body,
    messages_reply,
    responses_body,
    responses_reply,
)
from ._http import Transport, check_transport
from ._openai_connection import shown
from .http import HttpTransport

# The port is in `trialkit.core`: this module re-exports it for the modules of this package.
__all__ = [
    "JsonSchema",
    "ModelClient",
    "ModelMessage",
    "ModelReply",
    "ModelRequest",
    "anthropic_model",
    "from_function",
    "openai_model",
]

# The path that each `api` of `openai_model` adds to the `base_url`.
_PATHS = {"chat": "/chat/completions", "responses": "/responses"}


def _provider(host: str, port: int | None) -> str:
    for domain, name in (
        ("api.openai.com", "openai"),
        ("openrouter.ai", "openrouter"),
        ("databricks.com", "databricks"),
        ("azuredatabricks.net", "databricks"),
    ):
        if host == domain or host.endswith("." + domain):
            return name
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return host.split(".")[0]
    name = f"[{host}]" if address.version == 6 else host
    return f"{name}:{port}" if port is not None else name


@dataclass(frozen=True, slots=True)
class _OpenAIModel:
    id: str
    model: str
    api: Literal["chat", "responses"]
    max_output_tokens_param: str
    transport: Transport

    async def generate(self, request: ModelRequest) -> ModelReply:
        wants_json = request.json_schema is not None
        if self.api == "responses":
            data = await self.transport.post(responses_body(self.model, request))
            return responses_reply(self.id, data, wants_json=wants_json)
        body = chat_body(self.model, self.max_output_tokens_param, request)
        return chat_reply(self.id, await self.transport.post(body), wants_json=wants_json)


@dataclass(frozen=True, slots=True)
class _AnthropicModel:
    id: str
    model: str
    transport: Transport

    async def generate(self, request: ModelRequest) -> ModelReply:
        data = await self.transport.post(messages_body(self.model, request))
        return messages_reply(self.id, data, wants_json=request.json_schema is not None)


def openai_model(  # noqa: PLR0913 - documented options
    *,
    base_url: str,
    api_key: str,
    model: str,
    api: Literal["chat", "responses"] = "chat",
    id: str | None = None,
    max_output_tokens_param: Literal["max_tokens", "max_completion_tokens"] | None = None,
    request_timeout_ms: float = 120_000,
    transport: HttpTransport | None = None,
) -> ModelClient:
    """Makes a client for an OpenAI-compatible server, on the standard library.

    `api` selects Chat Completions (`"chat"`) or Responses (`"responses"`), which always asks the
    server not to store the response. `max_output_tokens_param` names the token limit of Chat
    Completions (`"max_completion_tokens"` by default) and is not valid with Responses.
    """
    return _openai_model(
        base_url=base_url,
        api_key=api_key,
        model=model,
        api=api,
        id=id,
        max_output_tokens_param=max_output_tokens_param,
        request_timeout_ms=request_timeout_ms,
        transport=transport,
        headers={},
    )


def _openai_model(  # noqa: PLR0913 - the documented options and the shared headers
    *,
    base_url: str,
    api_key: str,
    model: str,
    api: Literal["chat", "responses"],
    id: str | None,
    max_output_tokens_param: Literal["max_tokens", "max_completion_tokens"] | None,
    request_timeout_ms: float,
    transport: HttpTransport | None,
    headers: Mapping[str, str],
) -> ModelClient:
    who = "openai_model"
    host, port = _check_connection(who, base_url, api_key, model)
    check_transport(who, transport)
    selected_id = _check_id(who, id if id is not None else f"{_provider(host, port)}:{model}")
    if api not in ("chat", "responses"):
        raise ValueError(f'{who}: api must be "chat" or "responses", got {describe_value(api)}')
    if max_output_tokens_param not in (None, "max_tokens", "max_completion_tokens"):
        raise ValueError(
            f'{who}: max_output_tokens_param must be "max_tokens" or "max_completion_tokens", '
            f"got {describe_value(max_output_tokens_param)}"
        )
    if api == "responses" and max_output_tokens_param is not None:
        raise ValueError(
            f'{who}: max_output_tokens_param is not supported with api "responses", '
            f"got {describe_value(max_output_tokens_param)}"
        )
    connection = Transport(
        selected_id,
        base_url.rstrip("/") + _PATHS[api],
        {**headers, "Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
        _timeout_seconds(who, request_timeout_ms),
        transport,
        api_key=api_key,
    )
    return _OpenAIModel(
        selected_id, model, api, max_output_tokens_param or "max_completion_tokens", connection
    )


def anthropic_model(  # noqa: PLR0913 - documented model and transport options
    *,
    api_key: str,
    model: str,
    base_url: str = "https://api.anthropic.com",
    id: str | None = None,
    request_timeout_ms: float = 120_000,
    transport: HttpTransport | None = None,
) -> ModelClient:
    """Makes a client for the Anthropic Messages API, on the standard library.

    The `id` is `anthropic:<model>` unless you give one, for example for another route. The client
    sends the API version `2026-10-21`, which refuses `temperature`: a request that sets it raises
    `TypeError` before the call. The token limit is `ModelRequest.max_output_tokens`, or 4096.
    """
    who = "anthropic_model"
    _check_connection(who, base_url, api_key, model)
    check_transport(who, transport)
    selected_id = _check_id(who, id if id is not None else f"anthropic:{model}")
    connection = Transport(
        selected_id,
        base_url.rstrip("/") + "/v1/messages",
        {
            "Content-Type": "application/json",
            "x-api-key": api_key,
            "anthropic-version": ANTHROPIC_VERSION,
        },
        _timeout_seconds(who, request_timeout_ms),
        transport,
        api_key=api_key,
    )
    return _AnthropicModel(selected_id, model, connection)


def _check_connection(who: str, base_url: str, api_key: str, model: str) -> tuple[str, int | None]:
    """Refuses a bad `base_url`, `model` or `api_key`; returns the host and port that an id shows.

    The port is `None` for the default port of the scheme.
    """
    parsed: urllib.parse.SplitResult | None
    try:
        parsed = urllib.parse.urlsplit(base_url)
        host, port = parsed.hostname, parsed.port
    except ValueError:
        parsed = host = port = None
    if (
        parsed is None
        or parsed.scheme not in ("http", "https")
        or not host
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError(
            f"{who}: base_url must be an HTTP URL with a host, "
            f"got {shown(base_url, 'a redacted URL')}"
        )
    if not isinstance(model, str) or not model:
        raise TypeError(f"{who}: model must be a non-empty string, got {describe_value(model)}")
    if not isinstance(api_key, str) or not api_key:
        raise TypeError(f"{who}: api_key must be a non-empty string")
    return host, None if (parsed.scheme, port) in (("http", 80), ("https", 443)) else port


def _check_id(who: str, id: str) -> str:
    if not isinstance(id, str) or not id:
        raise TypeError(f"{who}: id must be a non-empty string, got {describe_value(id)}")
    return id


def _timeout_seconds(who: str, request_timeout_ms: float) -> float:
    try:
        valid = (
            not isinstance(request_timeout_ms, bool)
            and isinstance(request_timeout_ms, int | float)
            and math.isfinite(request_timeout_ms)
            and request_timeout_ms > 0
        )
    except OverflowError:
        valid = False
    if not valid:
        raise ValueError(
            f"{who}: request_timeout_ms must be a finite number above 0, "
            f"got {describe_value(request_timeout_ms)}"
        )
    return request_timeout_ms / 1000
