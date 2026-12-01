"""Account text replies and rejected provider envelopes at the judge boundary."""

from __future__ import annotations

import asyncio

from trialkit.core import (
    InfrastructureError,
    ModelClient,
    ModelReply,
    ModelRequest,
    TokenUsage,
    TrialContext,
)
from trialkit.core.util import error_message


class TextResponseError(InfrastructureError):
    def __init__(self, message: str, usage: TokenUsage | None) -> None:
        super().__init__(message)
        self.usage = usage


def _record_usage(ctx: TrialContext, usage: TokenUsage | None) -> None:
    if usage is not None:
        ctx.add_usage(
            usage.input_tokens,
            usage.output_tokens,
            cached_input_tokens=usage.cached_input_tokens,
            reasoning_tokens=usage.reasoning_tokens,
            cost=usage.cost,
        )


async def ask_text_model(
    model: ModelClient, request: ModelRequest, ctx: TrialContext, subject: str
) -> ModelReply:
    try:
        reply = await model.generate(request)
        if (
            not isinstance(reply, ModelReply)
            or not isinstance(reply.text, str)
            or not isinstance(reply.model, str)
            or not reply.model
        ):
            raise InfrastructureError(
                f"{subject} reply unreadable: "
                "model reply must have string text and a nonempty model"
            )
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        if isinstance(error, TextResponseError):
            _record_usage(ctx, error.usage)
        raise InfrastructureError(f"{subject} model call failed: {error_message(error)}") from error
    _record_usage(ctx, reply.usage)
    return reply
