"""Validate audio scorer options and account for app-owned model calls."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Literal, TypeVar

from evalmany.core import AudioEmbeddingReply, InfrastructureError, TranscriptionReply, TrialContext
from evalmany.core.adapter import misuse
from evalmany.core.internal import (
    MeteredResponseError,
    check_trial_dispatch,
    record_reply_usage,
    require_plain_function,
)
from evalmany.core.util import error_message, trim_text

from ._common import check_name, unit

_Reply = TypeVar("_Reply", TranscriptionReply, AudioEmbeddingReply)


def check_audio_model(model: object, name: str, method: Literal["transcribe", "embed"]) -> str:
    id_ = getattr(model, "id", None)
    if not isinstance(id_, str) or not trim_text(id_) or not callable(getattr(model, method, None)):
        raise misuse(TypeError(f"{name}: model must have a nonblank id and {method} function"))
    return id_


def check_audio_picker(name: str, field: str, value: object) -> None:
    if value is not None:
        require_plain_function(f"{name}: {field}", value)


def check_audio_options(factory: str, output: object, name: str) -> None:
    check_name(factory, name)
    check_audio_picker(factory, "output", output)


def check_audio_threshold(name: str, value: float) -> None:
    try:
        unit(name, "threshold", value)
    except ValueError as error:
        raise misuse(error) from None


def _check_dispatch(ctx: TrialContext) -> None:
    task = asyncio.current_task()
    if task is not None and task.cancelling():
        raise asyncio.CancelledError
    check_trial_dispatch(ctx)


async def call_audio_model(
    id_: str, ctx: TrialContext, call: Callable[[], Awaitable[_Reply]], expected: type[_Reply]
) -> _Reply:
    """Ignore a late settlement and meter on-time usage before reading the reply."""
    _check_dispatch(ctx)
    try:
        reply = await call()
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        _check_dispatch(ctx)
        if isinstance(error, MeteredResponseError):
            record_reply_usage(ctx, error.usage, id_)
        raise InfrastructureError(f"{id_} model call failed: {error_message(error)}") from error
    _check_dispatch(ctx)
    if not isinstance(reply, expected):
        raise InfrastructureError(f"{id_} reply unreadable: expected {expected.__name__}")
    record_reply_usage(ctx, reply.usage, id_)
    return reply


def transcription_text(reply: TranscriptionReply, id_: str) -> str:
    text = reply.text
    if not isinstance(text, str):
        raise InfrastructureError(f"{id_} reply unreadable: text must be a string")
    return text
