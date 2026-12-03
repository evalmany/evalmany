"""Account text replies and rejected provider envelopes at the judge boundary."""

from __future__ import annotations

import asyncio

from trialkit.core import (
    InfrastructureError,
    ModelClient,
    ModelReply,
    ModelRequest,
    TrialContext,
)
from trialkit.core.util import error_message

from ._reply import MeteredResponseError, read_reply_field, read_text_envelope, record_reply_usage


async def ask_text_model(
    model: ModelClient,
    request: ModelRequest,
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
