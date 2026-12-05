"""Batched text embeddings and an uncalibrated cosine similarity scorer."""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from math import isfinite, sqrt
from typing import Protocol, TypeGuard, TypeVar, cast
from urllib.parse import urlsplit

from trialkit.core import (
    EvalCase,
    InfrastructureError,
    Scorer,
    ScoreValue,
    TokenUsage,
    TrialContext,
    scorer,
)
from trialkit.core.adapter import misuse
from trialkit.core.util import describe_value, error_message, trim_text

from ._dialects import _is_count, _tokens
from ._http import Transport, check_transport
from ._model import _timeout_seconds
from ._reply import (
    MeteredResponseError,
    finite_number,
    record_reply_usage,
    reply_unreadable,
)
from .http import HttpTransport

__all__ = [
    "EmbeddingClient",
    "EmbeddingReply",
    "MeteredResponseError",
    "embedding_similarity",
    "openai_embedding",
]


@dataclass(frozen=True, slots=True)
class EmbeddingReply:
    """One vector per input, in input order, and optional usage for the batch."""

    vectors: Sequence[Sequence[float]]
    usage: TokenUsage | None = None


class EmbeddingClient(Protocol):
    """An app-owned client that cooperates with task cancellation."""

    @property
    def id(self) -> str: ...

    async def embed(self, texts: Sequence[str], /) -> EmbeddingReply: ...


_O = TypeVar("_O")
_E = TypeVar("_E")
_WHO = "embedding_similarity"
_MAX_TEXTS = 256
_MAX_UNITS = 65_536
_MAX_DIMENSIONS = 8_192
_MAX_COORDINATES = 262_144
_MAX_REPLY_BYTES = 8 * 1024 * 1024


def _check_cancelled() -> None:
    task = asyncio.current_task()
    if task is not None and task.cancelling():
        raise asyncio.CancelledError


def _sequence(value: object) -> TypeGuard[Sequence[object]]:
    return isinstance(value, Sequence) and not isinstance(
        value, (str, bytes, bytearray, memoryview)
    )


def _check_texts(texts: Sequence[str], subject: str) -> None:
    if not _sequence(texts) or not 1 <= len(texts) <= _MAX_TEXTS:
        raise misuse(TypeError(f"{subject}: texts must be a sequence of 1 to {_MAX_TEXTS} strings"))
    units = 0
    for text in texts:
        if not isinstance(text, str) or not text:
            raise misuse(TypeError(f"{subject}: texts must contain only nonempty strings"))
        units += len(text)
        if units <= _MAX_UNITS:
            units += sum(ord(char) > 0xFFFF for char in text)
        if units > _MAX_UNITS:
            raise misuse(ValueError(f"{subject}: texts exceed 65,536 UTF-16 units"))


def _coordinates(vector: Sequence[object], width: int, *, copy: bool) -> Sequence[float] | str:
    values: list[float] | None = [] if copy else None
    size = 0
    for value in vector:
        if size == width:
            return "inconsistent vector dimensions"
        if type(value) is not int and type(value) is not float:
            return "vectors must contain finite numbers"
        try:
            number = float(value)
        except OverflowError:
            return "vectors must contain finite numbers"
        if not isfinite(number):
            return "vectors must contain finite numbers"
        if values is not None:
            values.append(number)
        size += 1
    if size != width:
        return "inconsistent vector dimensions"
    return values if values is not None else cast(Sequence[float], vector)


def _vector_width(vector: object, dimensions: int | None, count: int) -> int | str:
    width = len(vector) if _sequence(vector) else 0
    if not 1 <= width <= _MAX_DIMENSIONS or (dimensions is not None and width != dimensions):
        return "vectors must have equal dimensions from 1 to 8,192"
    return "vectors exceed 262,144 coordinates" if width * count > _MAX_COORDINATES else width


def _vectors(raw: object, count: int, *, copy: bool = False) -> Sequence[Sequence[float]] | str:
    if not _sequence(raw) or len(raw) != count:
        return f"expected vector count {count}"
    vectors: list[Sequence[float]] | None = [] if copy else None
    dimensions = None
    size = 0
    for vector in raw:
        if size == count:
            return f"expected vector count {count}"
        width = _vector_width(vector, dimensions, count)
        if isinstance(width, str):
            return width
        dimensions = width
        coordinates = _coordinates(cast(Sequence[object], vector), width, copy=copy)
        if isinstance(coordinates, str):
            return coordinates
        if vectors is not None:
            vectors.append(coordinates)
        size += 1
    if size != count:
        return f"expected vector count {count}"
    return vectors if vectors is not None else cast(Sequence[Sequence[float]], raw)


def _wire_reply(raw: object, count: int, id: str) -> EmbeddingReply:
    envelope = raw if isinstance(raw, dict) else {}
    usage = envelope.get("usage")
    tokens = None
    if isinstance(usage, dict):
        details = usage.get("prompt_tokens_details")
        tokens = _tokens(
            input_tokens=usage.get("prompt_tokens"),
            cached_input_tokens=details.get("cached_tokens") if isinstance(details, dict) else None,
            cost=usage.get("cost"),
        )
    try:
        data = envelope.get("data")
        if not isinstance(data, list) or len(data) != count:
            raise reply_unreadable(id, f"expected vector count {count}")
        missing = object()
        vectors: list[object] = [missing] * count
        for row in data:
            index = row.get("index") if isinstance(row, dict) else None
            if not _is_count(index) or index >= count:
                raise reply_unreadable(id, "each vector must have a distinct input index")
            position = int(index)
            if vectors[position] is not missing:
                raise reply_unreadable(id, "each vector must have a distinct input index")
            vectors[position] = row.get("embedding")
        ordered = _vectors(vectors, count)
        if isinstance(ordered, str):
            raise reply_unreadable(id, ordered)
        return EmbeddingReply(ordered, tokens)
    except InfrastructureError as error:
        if tokens is None:
            raise
        raise MeteredResponseError(str(error), tokens) from error


@dataclass(frozen=True, slots=True)
class _OpenAIEmbedding:
    id: str
    model: str
    transport: Transport

    async def embed(self, texts: Sequence[str], /) -> EmbeddingReply:
        _check_cancelled()
        _check_texts(texts, "openai_embedding")
        batch = tuple(texts)
        raw = await self.transport.post(
            {"model": self.model, "input": batch, "encoding_format": "float"}
        )
        _check_cancelled()
        return _wire_reply(raw, len(batch), self.id)


def _base_url(value: str) -> str:
    credentials = isinstance(value, str) and "@" in value.partition("://")[2].split("/", 1)[0]
    if isinstance(value, str) and all(
        32 < ord(char) < 127 and char not in "?#\\" for char in value
    ):
        try:
            parsed = urlsplit(value)
            port = parsed.port
            if (
                parsed.scheme in ("http", "https")
                and parsed.hostname
                and not credentials
                and (port is None or 0 <= port <= 65535)
            ):
                return value.rstrip("/")
        except ValueError:
            pass
    absent = value is None or (type(value) is str and not value)
    received = describe_value(value) if absent else "a redacted URL"
    raise ValueError(
        "openai_embedding: base_url must be an ASCII HTTP(S) URL without credentials, query or "
        f"fragment, got {received}"
    )


def openai_embedding(
    *,
    base_url: str,
    model: str,
    api_key: str,
    transport: HttpTransport | None = None,
    request_timeout_ms: float = 120_000,
) -> EmbeddingClient:
    """Create a client for an OpenAI-compatible embeddings endpoint."""
    who = "openai_embedding"
    endpoint = f"{_base_url(base_url)}/embeddings"
    if not isinstance(model, str) or not trim_text(model):
        raise TypeError(f"{who}: model must be a nonblank string, got {describe_value(model)}")
    if (
        not isinstance(api_key, str)
        or not api_key
        or not all(32 < ord(char) < 127 for char in api_key)
    ):
        absent = api_key is None or (type(api_key) is str and not api_key)
        received = describe_value(api_key) if absent else "a redacted value"
        raise TypeError(f"{who}: api_key must be a nonempty visible ASCII string, got {received}")
    check_transport(who, transport)
    timeout = _timeout_seconds(who, request_timeout_ms)
    if request_timeout_ms > 2_147_483_647:
        raise ValueError(
            f"{who}: request_timeout_ms must be at most 2147483647, "
            f"got {describe_value(request_timeout_ms)}"
        )
    return _embedding_client(endpoint, model, api_key, transport, timeout, {})


def _embedding_client(  # noqa: PLR0913 - validated settings and request headers
    endpoint: str,
    model: str,
    api_key: str,
    transport: HttpTransport | None,
    timeout: float,
    headers: Mapping[str, str],
) -> EmbeddingClient:
    id = f"openai:{model}"
    return _OpenAIEmbedding(
        id,
        model,
        Transport(
            id,
            endpoint,
            {**headers, "Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            timeout,
            transport,
            max_reply_bytes=_MAX_REPLY_BYTES,
        ),
    )


def _cosine(left: Sequence[float], right: Sequence[float], id: str) -> float:
    left_scale = float(max(map(abs, left)))
    right_scale = float(max(map(abs, right)))
    if left_scale == 0 or right_scale == 0:
        raise reply_unreadable(id, "cannot score a zero vector")
    dot, ll, rr = 0.0, 0.0, 0.0
    for a, b in zip(left, right, strict=True):
        x, y = a / left_scale, b / right_scale
        dot += x * y
        ll += x * x
        rr += y * y
    return min(1.0, max(0.0, dot / sqrt(ll * rr)))


def _text(value: object, field: str, name: str, case_id: str) -> str:
    if type(value) is not str or not value:
        raise misuse(TypeError(f"{name}: {field} must be a nonempty string for case {case_id}"))
    return value


def _check_picker(field: str, picker: object) -> None:
    if picker is not None and (
        not callable(picker)
        or inspect.iscoroutinefunction(picker)
        or inspect.iscoroutinefunction(type(picker).__call__)
    ):
        raise TypeError(
            f"{_WHO}: {field} must be a synchronous picker, got {describe_value(picker)}"
        )


def embedding_similarity(
    *,
    model: EmbeddingClient,
    threshold: float,
    name: str = "embeddingSimilarity",
    output: Callable[[_O], str | None] | None = None,
    expected: Callable[[_E], str | None] | None = None,
) -> Scorer[object, _O, _E]:
    """Compare selected texts by cosine similarity, clipped to [0, 1]."""
    model_id = getattr(model, "id", None)
    if (
        not isinstance(model_id, str)
        or not trim_text(model_id)
        or not callable(getattr(model, "embed", None))
    ):
        raise TypeError(
            f"{_WHO}: model must have a nonblank id and embed method, got {describe_value(model)}"
        )
    if not finite_number(threshold) or not 0 <= threshold <= 1:
        raise ValueError(
            f"{_WHO}: threshold must be a number from 0 to 1, got {describe_value(threshold)}"
        )
    if not isinstance(name, str) or not trim_text(name):
        raise TypeError(f"{_WHO}: name must be a nonblank string, got {describe_value(name)}")
    _check_picker("output", output)
    _check_picker("expected", expected)
    subject = f"{name} ({model_id})"

    @scorer(name=name, version="1")
    async def evaluate(case: EvalCase[object, _E], raw: _O, ctx: TrialContext) -> ScoreValue:
        _check_cancelled()
        reference = case.expected
        if reference is None:
            raise misuse(TypeError(f"{name}: case {case.id} has no expected value"))
        pair = [
            _text(raw if output is None else output(raw), "output", name, case.id),
            _text(
                reference if expected is None else expected(reference), "expected", name, case.id
            ),
        ]
        _check_texts(pair, name)
        try:
            reply = await model.embed(pair)
        except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
            raise
        except BaseException as error:
            _check_cancelled()
            if isinstance(error, MeteredResponseError):
                record_reply_usage(ctx, error.usage, subject)
            raise InfrastructureError(
                f"{subject} model call failed: {error_message(error)}"
            ) from error
        _check_cancelled()
        if not issubclass(type(reply), EmbeddingReply):
            raise reply_unreadable(subject, "expected EmbeddingReply")
        try:
            usage = reply.usage
        except BaseException as error:
            raise reply_unreadable(subject, "cannot read usage") from error
        record_reply_usage(ctx, usage, subject, cause_only=True)
        try:
            vectors = _vectors(reply.vectors, 2, copy=True)
        except BaseException as error:
            raise reply_unreadable(subject, "cannot read vectors") from error
        if isinstance(vectors, str):
            raise reply_unreadable(subject, vectors)
        left, right = vectors
        _check_cancelled()
        value = _cosine(left, right, subject)
        return ScoreValue(value, value >= threshold)

    return evaluate
