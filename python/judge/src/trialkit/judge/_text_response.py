"""Account text replies and rejected provider envelopes at the judge boundary."""

from __future__ import annotations

import asyncio
from typing import Protocol, TypeVar

from trialkit.core import InfrastructureError, ModelReply, TrialContext
from trialkit.core.internal import MeteredResponseError, record_reply_usage
from trialkit.core.util import error_message

from ._reply import read_reply_field, read_text_envelope

Request = TypeVar("Request", contravariant=True)


class _TextReplyClient(Protocol[Request]):
    async def generate(self, request: Request, /) -> ModelReply: ...


async def ask_text_model(
    model: _TextReplyClient[Request],
    request: Request,
    ctx: TrialContext,
    subject: str,
    *,
    usage_first: bool = False,
) -> ModelReply:
    try:
        reply = await model.generate(request)
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        if isinstance(error, MeteredResponseError):
            record_reply_usage(ctx, error.usage, subject)
        raise InfrastructureError(f"{subject} model call failed: {error_message(error)}") from error
    if usage_first and issubclass(type(reply), ModelReply):
        record_reply_usage(ctx, read_reply_field(reply, "usage", subject), subject)
    text, model_id = read_text_envelope(reply, subject)
    if not usage_first:
        record_reply_usage(ctx, read_reply_field(reply, "usage", subject), subject)
    return ModelReply(text, model_id, json=read_reply_field(reply, "json", subject))
