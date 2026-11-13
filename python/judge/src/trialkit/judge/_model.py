"""Model port and a standard-library OpenAI-compatible chat client."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import ipaddress
import json
import math
import random
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC
from email.utils import parsedate_to_datetime
from typing import IO, Any, Literal, Protocol

from trialkit.core import InfrastructureError
from trialkit.core.util import call_in_thread, describe_value, trim_text


@dataclass(frozen=True, slots=True)
class ModelMessage:
    role: Literal["system", "user", "assistant"]
    content: str


@dataclass(frozen=True, slots=True)
class ModelRequest:
    messages: Sequence[ModelMessage]
    json_schema: Mapping[str, Any] | None = None
    temperature: float | None = None
    max_output_tokens: int | None = None


@dataclass(frozen=True, slots=True)
class ModelReply:
    text: str
    model: str
    json: Any = None
    usage: Mapping[str, float] | None = None


class ModelClient(Protocol):
    @property
    def id(self) -> str: ...

    async def generate(self, request: ModelRequest) -> ModelReply: ...


@dataclass(frozen=True, slots=True)
class _FunctionClient:
    id: str
    function: Callable[[ModelRequest], ModelReply | Awaitable[ModelReply]] = field(repr=False)

    async def generate(self, request: ModelRequest) -> ModelReply:
        result: ModelReply | Awaitable[ModelReply]
        if inspect.iscoroutinefunction(self.function):
            result = self.function(request)
        else:
            result = await call_in_thread(lambda: self.function(request))
        return await result if inspect.isawaitable(result) else result


def from_function(
    id: str, generate: Callable[[ModelRequest], ModelReply | Awaitable[ModelReply]]
) -> ModelClient:
    return _FunctionClient(id, generate)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(  # noqa: PLR0913 - urllib sets this signature
        self,
        req: urllib.request.Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
        return None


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


def _usage(value: Any) -> dict[str, float] | None:
    if not isinstance(value, dict):
        return None
    mapped = {
        "input_tokens": value.get("prompt_tokens"),
        "output_tokens": value.get("completion_tokens"),
        "cost": value.get("cost"),
    }
    prompt = value.get("prompt_tokens_details")
    completion = value.get("completion_tokens_details")
    if isinstance(prompt, dict):
        mapped["cached_input_tokens"] = prompt.get("cached_tokens")
    if isinstance(completion, dict):
        mapped["reasoning_tokens"] = completion.get("reasoning_tokens")
    result = {
        key: val
        for key, val in mapped.items()
        if isinstance(val, int | float) and not isinstance(val, bool)
    }
    return result or None


def _reply(id: str, data: Any, *, wants_json: bool) -> ModelReply:
    if (
        not isinstance(data, dict)
        or not isinstance(data.get("choices"), list)
        or not data["choices"]
    ):
        raise InfrastructureError(f"{id}: the reply has no choices")
    choice = data["choices"][0]
    if not isinstance(choice, dict) or not isinstance(choice.get("message"), dict):
        raise InfrastructureError(f"{id}: the reply has no message")
    model = data.get("model")
    if not isinstance(model, str) or not model:
        raise InfrastructureError(f"{id}: the reply has no model")
    text = _reply_text(id, choice)
    parsed = None
    if wants_json:
        with contextlib.suppress(ValueError, TypeError):
            parsed = json.loads(text)
    return ModelReply(text=text, model=model, json=parsed, usage=_usage(data.get("usage")))


@dataclass(frozen=True, slots=True)
class _OpenAIModel:
    id: str
    base_url: str
    api_key: str = field(repr=False)
    model: str
    timeout: float
    max_output_tokens_param: str

    async def generate(self, request: ModelRequest) -> ModelReply:
        body: dict[str, Any] = {
            "model": self.model,
            "messages": [
                {"role": message.role, "content": message.content} for message in request.messages
            ],
        }
        if request.temperature is not None:
            body["temperature"] = request.temperature
        if request.max_output_tokens is not None:
            body[self.max_output_tokens_param] = request.max_output_tokens
        if request.json_schema is not None:
            body["response_format"] = {
                "type": "json_schema",
                "json_schema": {**request.json_schema, "strict": True},
            }
        cancelled = threading.Event()
        try:
            data = await asyncio.wait_for(self._request(body, cancelled), timeout=self.timeout)
        finally:
            cancelled.set()
        return _reply(self.id, data, wants_json=request.json_schema is not None)

    async def _request(self, body: Mapping[str, Any], cancelled: threading.Event) -> Any:
        attempt = 0
        while True:
            try:
                return await call_in_thread(lambda: self._post(body, cancelled))
            except OSError as error:
                if attempt >= 2 or cancelled.is_set() or not _retryable(error):
                    raise
                delay = _retry_delay(error, attempt)
                if isinstance(error, urllib.error.HTTPError):
                    error.close()
                await asyncio.sleep(delay)
                attempt += 1

    def _post(self, body: Mapping[str, Any], cancelled: threading.Event) -> Any:
        request = urllib.request.Request(
            self.base_url.rstrip("/") + "/chat/completions",
            data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {self.api_key}"},
            method="POST",
        )
        opener = urllib.request.build_opener(_NoRedirect)
        deadline = time.monotonic() + self.timeout
        if cancelled.is_set():
            raise InterruptedError("model request cancelled")
        with opener.open(request, timeout=self.timeout) as response:
            chunks: list[bytes] = []
            while True:
                if cancelled.is_set():
                    raise InterruptedError("model request cancelled")
                if time.monotonic() > deadline:
                    raise TimeoutError("model request timed out")
                chunk = response.read(64 * 1024)
                if not chunk:
                    break
                chunks.append(chunk)
        try:
            return json.loads(b"".join(chunks))
        except (ValueError, UnicodeDecodeError) as error:
            raise InfrastructureError(f"{self.id}: the reply is not JSON") from error


def openai_model(  # noqa: PLR0913 - documented options
    *,
    base_url: str,
    api_key: str,
    model: str,
    id: str | None = None,
    max_output_tokens_param: str = "max_completion_tokens",
    request_timeout_ms: float = 120_000,
) -> ModelClient:
    parsed = urllib.parse.urlsplit(base_url)
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError(
            "openai_model: base_url must be an HTTP URL with a host, "
            f"got {describe_value(base_url)}"
        )
    if not isinstance(model, str) or not model:
        raise TypeError(
            f"openai_model: model must be a non-empty string, got {describe_value(model)}"
        )
    if not isinstance(api_key, str) or not api_key:
        raise TypeError("openai_model: api_key must be a non-empty string")
    port = parsed.port
    if (parsed.scheme, port) in (("http", 80), ("https", 443)):
        port = None
    selected_id = id if id is not None else f"{_provider(parsed.hostname, port)}:{model}"
    if not isinstance(selected_id, str) or not selected_id:
        raise TypeError(
            f"openai_model: id must be a non-empty string, got {describe_value(selected_id)}"
        )
    if max_output_tokens_param not in ("max_tokens", "max_completion_tokens"):
        raise ValueError(
            "openai_model: max_output_tokens_param must be max_tokens or max_completion_tokens"
        )
    try:
        valid_timeout = (
            not isinstance(request_timeout_ms, bool)
            and isinstance(request_timeout_ms, int | float)
            and math.isfinite(request_timeout_ms)
            and request_timeout_ms > 0
        )
    except OverflowError:
        valid_timeout = False
    if not valid_timeout:
        raise ValueError("openai_model: request_timeout_ms must be a finite number above 0")
    return _OpenAIModel(
        selected_id, base_url, api_key, model, request_timeout_ms / 1000, max_output_tokens_param
    )


def _reply_text(id: str, choice: Mapping[str, Any]) -> str:
    message = choice["message"]
    text = message.get("content")
    if isinstance(text, str) and trim_text(text):
        return text
    details: list[str] = []
    refusal = message.get("refusal")
    if isinstance(refusal, str) and refusal:
        details.append(f"refusal: {describe_value(refusal)}")
    reason = choice.get("finish_reason")
    if isinstance(reason, str):
        details.append(f"finish_reason: {describe_value(reason)}")
    suffix = f" ({'; '.join(details)})" if details else ""
    raise InfrastructureError(f"{id}: the reply has no text content{suffix}")


def _retryable(error: OSError) -> bool:
    if isinstance(error, urllib.error.HTTPError):
        hint = error.headers.get("x-should-retry")
        if hint == "false":
            return False
        return hint == "true" or error.code in (408, 409, 429) or error.code >= 500
    return True


def _retry_delay(error: OSError, attempt: int) -> float:
    if isinstance(error, urllib.error.HTTPError):
        milliseconds = error.headers.get("retry-after-ms")
        seconds = error.headers.get("Retry-After")
        delay = _retry_after(milliseconds, seconds)
        if delay is not None and math.isfinite(delay) and 0 < delay <= 60:
            return delay
    return min(0.5 * math.pow(2, attempt), 8) * (1 - 0.25 * random.random())


def _retry_after(milliseconds: str | None, seconds: str | None) -> float | None:
    if milliseconds is not None:
        with contextlib.suppress(ValueError):
            value = float(milliseconds) / 1000
            if math.isfinite(value):
                return value
    if seconds is None:
        return None
    try:
        return float(seconds)
    except ValueError:
        try:
            date = parsedate_to_datetime(seconds)
            if date.tzinfo is None:
                date = date.replace(tzinfo=UTC)
            return date.timestamp() - time.time()
        except (ValueError, TypeError, OverflowError):
            return None
