"""One OpenAI-compatible endpoint for every model port: text, decisions, vision and embeddings.

`openai_compatible` validates the shared connection once, then builds each port with the client
that already owns it. Only the vision client is new: Chat Completions with image data URLs.
"""

from __future__ import annotations

import base64
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Never, NotRequired, TypedDict, Unpack

from evalmany.core import DecisionClient, ModelClient, ModelReply, TranscriptionClient
from evalmany.core.adapter import misuse
from evalmany.core.internal import MAX_PCM_BYTES
from evalmany.core.util import describe_value, trim_text

from ._decision_clients import _client as _decision_client
from ._dialects import chat_format, chat_reply
from ._http import Transport, check_transport
from ._model import _check_connection, _openai_model, _provider, _timeout_seconds
from ._openai_connection import check_openai_key, openai_base_url
from ._transcription import OpenAITranscription
from ._vision_parts import ImagePart, vision_parts
from .embedding import EmbeddingClient, _embedding_client
from .http import HttpTransport
from .vision import VisionModelClient, VisionRequest

__all__ = ["OpenAICompatibleModels", "OpenAICompatiblePorts", "openai_compatible"]

_WHO = "openai_compatible"
_MODEL_KEYS = ("text", "decisions", "vision", "embedding", "transcription")
_FIELD_NAME = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
_NOT_FIELD_VALUE = re.compile(r"[^\t -~]")
_MAX_TIMEOUT_MS = 2_147_483_647


class OpenAICompatibleModels(TypedDict, total=False):
    """The model id of each port that `openai_compatible` builds. Name at least one."""

    text: str
    decisions: str
    vision: str
    embedding: str
    transcription: str


class OpenAICompatiblePorts(TypedDict, total=False):
    """The ports of `openai_compatible`: one key for each model that you named."""

    model: ModelClient
    decisions: DecisionClient
    vision: VisionModelClient
    embedding: EmbeddingClient
    transcription: TranscriptionClient


class _OpenAICompatibleOptions(TypedDict):
    base_url: str
    api_key: str
    models: OpenAICompatibleModels
    headers: NotRequired[Mapping[str, str] | None]
    request_timeout_ms: NotRequired[float]
    transport: NotRequired[HttpTransport | None]


_OPTION_KEYS = frozenset(_OpenAICompatibleOptions.__annotations__)


def _misuse(message: str) -> TypeError:
    return misuse(TypeError(message))


def _invalid(message: str) -> TypeError:
    return _misuse(f"{_WHO}: {message}")


def _read_models(raw: object) -> dict[str, str]:
    if not isinstance(raw, Mapping) or not raw:
        raise _invalid(f"models must be a nonempty object, got {describe_value(raw)}")
    for key, value in raw.items():
        if key not in _MODEL_KEYS:
            name = key if isinstance(key, str) else describe_value(key)
            raise _invalid(f"unknown model option models.{name}, got {describe_value(value)}")
        if not isinstance(value, str) or not trim_text(value):
            raise _invalid(f"models.{key} must be a nonblank string, got {describe_value(value)}")
    return dict(raw)


def _read_headers(raw: object) -> dict[str, str]:
    if raw is None:
        return {}
    if not isinstance(raw, Mapping):
        raise _invalid("headers must be a mapping of HTTP field names to string values")
    headers: dict[str, str] = {}
    seen = {"authorization", "content-type"}
    for key, value in raw.items():
        if (
            not isinstance(key, str)
            or not _FIELD_NAME.fullmatch(key)
            or not isinstance(value, str)
            or _NOT_FIELD_VALUE.search(value)
        ):
            raise _invalid(
                f"headers field {describe_value(key)} must be a valid HTTP field with an ASCII "
                "string value"
            )
        if key.lower() in seen:
            raise _invalid(f"headers field {describe_value(key)} is reserved or repeated")
        seen.add(key.lower())
        headers[key] = value.strip(" \t")
    return headers


def _read_timeout(value: Any) -> float:
    try:
        # `_timeout_seconds` states the rule for a finite number above 0.
        seconds = _timeout_seconds(_WHO, value)
    except ValueError as error:
        raise _misuse(str(error)) from None
    if value > _MAX_TIMEOUT_MS:
        raise _invalid(
            f"request_timeout_ms must be at most {_MAX_TIMEOUT_MS}, got {describe_value(value)}"
        )
    return seconds


def _chat_parts(parts: Sequence[object], id: str) -> list[dict[str, Any]]:
    def invalid(place: str, rule: str) -> Never:
        raise _misuse(f"{id}: {place} must be {rule}")

    return [
        dict(part) if part["type"] == "text" else _image_url(part)
        for part in vision_parts(parts, "parts", invalid)
    ]


def _image_url(part: ImagePart) -> dict[str, Any]:
    data = base64.b64encode(part["bytes"]).decode("ascii")
    return {"type": "image_url", "image_url": {"url": f"data:{part['media_type']};base64,{data}"}}


@dataclass(frozen=True, slots=True)
class _VisionChat:
    id: str
    model: str
    transport: Transport

    async def generate(self, request: VisionRequest, /) -> ModelReply:
        body = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": request.system},
                {"role": "user", "content": _chat_parts(request.parts, self.id)},
            ],
            "response_format": chat_format(request.json_schema),
        }
        return chat_reply(self.id, await self.transport.post(body), wants_json=True)


def openai_compatible(**options: Unpack[_OpenAICompatibleOptions]) -> OpenAICompatiblePorts:
    """Builds the model ports of one OpenAI-compatible endpoint, on the standard library.

    `models` names the model of each port. `text` becomes `model`; the other keys keep their
    names. The result holds a port for each model that you name and no other key.
    `base_url` includes the API path, for example `https://api.openai.com/v1`.
    `headers` are extra HTTP fields for every request. The call makes no request, and you pass
    the key: the library does not read the environment. An unknown option raises a misuse
    `TypeError` that names it.
    """
    for name in options:
        if name not in _OPTION_KEYS:
            raise _invalid(f"{name} is not an option")
    ids = _read_models(options.get("models"))
    url = openai_base_url(_WHO, options.get("base_url"))
    api_key = check_openai_key(_WHO, options.get("api_key"))
    request_timeout_ms = options.get("request_timeout_ms", 120_000)
    transport = options.get("transport")
    try:
        check_transport(_WHO, transport)
    except TypeError as error:
        raise misuse(error) from None
    timeout = _read_timeout(request_timeout_ms)
    extra = _read_headers(options.get("headers"))

    ports: OpenAICompatiblePorts = {}
    text, vision = ids.get("text"), ids.get("vision")
    if text is not None:
        ports["model"] = _openai_model(
            base_url=url,
            api_key=api_key,
            model=text,
            api="chat",
            id=None,
            max_output_tokens_param=None,
            request_timeout_ms=request_timeout_ms,
            transport=transport,
            headers=extra,
        )
    if "decisions" in ids:
        ports["decisions"] = _decision_client(
            "openai",
            api_key,
            ids["decisions"],
            url,
            transport,
            request_timeout_ms,
            extra,
        )
    if vision is not None:
        _, host, port = _check_connection(_WHO, url, api_key, vision)
        id = f"{_provider(host, port)}:{vision}"
        ports["vision"] = _VisionChat(
            id,
            vision,
            Transport(
                id,
                url + "/chat/completions",
                {**extra, "Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
                timeout,
                transport,
                api_key=api_key,
                base_url=url,
            ),
        )
    if "embedding" in ids:
        ports["embedding"] = _embedding_client(
            url, ids["embedding"], api_key, transport, timeout, extra
        )
    if "transcription" in ids:
        model = ids["transcription"]
        transcription_id = f"openai:{model}"
        ports["transcription"] = OpenAITranscription(
            transcription_id,
            model,
            Transport(
                transcription_id,
                url + "/audio/transcriptions",
                {**extra, "Authorization": f"Bearer {api_key}"},
                timeout,
                transport,
                max_reply_bytes=MAX_PCM_BYTES,
                api_key=api_key,
                base_url=url,
            ),
        )
    return ports
