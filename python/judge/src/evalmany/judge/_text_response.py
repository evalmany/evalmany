"""Account text replies and rejected provider envelopes at the judge boundary."""

from __future__ import annotations

import asyncio
from contextlib import suppress
from typing import Protocol, TypeVar

from evalmany.core import InfrastructureError, ModelReply, TrialContext
from evalmany.core.internal import MeteredResponseError, check_trial_dispatch, record_reply_usage
from evalmany.core.util import error_message

from ._reply import cancellation_baseline, check_cancelled, read_reply_field, read_text_envelope

Request = TypeVar("Request", contravariant=True)


class _TextReplyClient(Protocol[Request]):
    async def generate(self, request: Request, /) -> ModelReply: ...


async def ask_text_model(
    model: _TextReplyClient[Request],
    request: Request,
    ctx: TrialContext,
    subject: str,
) -> ModelReply:
    before = await cancellation_baseline()
    if before:
        check_trial_dispatch(ctx)
    try:
        reply = await model.generate(request)
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        if isinstance(error, MeteredResponseError):
            record_reply_usage(ctx, error.usage, subject)
        check_cancelled(before)
        raise InfrastructureError(f"{subject} model call failed: {error_message(error)}") from error
    try:
        text, model_id = read_text_envelope(reply, subject)
    except InfrastructureError:
        if issubclass(type(reply), ModelReply):
            # The envelope error takes precedence over invalid usage.
            with suppress(InfrastructureError):
                record_reply_usage(ctx, read_reply_field(reply, "usage", subject), subject)
        raise
    record_reply_usage(ctx, read_reply_field(reply, "usage", subject), subject)
    check_cancelled(before)
    payload = read_reply_field(reply, "json", subject)
    check_cancelled(before)
    return ModelReply(text, model_id, json=payload)
