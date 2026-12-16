"""Check and record usage from a model port, including metered rejections."""

from __future__ import annotations

import asyncio
from math import isfinite
from typing import TYPE_CHECKING, TypeGuard

from trialkit.core._errors import InfrastructureError
from trialkit.core._jsontext import describe_value
from trialkit.core._results import TokenUsage
from trialkit.core._util import error_message

if TYPE_CHECKING:
    from trialkit.core._context import TrialContext


class MeteredResponseError(InfrastructureError):
    """A rejected provider response can still report the usage it consumed."""

    def __init__(self, message: str, usage: TokenUsage | None) -> None:
        super().__init__(message)
        self.usage = usage


def finite_number(value: object) -> TypeGuard[int | float]:
    """Check that a non-boolean int or float fits in a finite double."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    try:
        return isfinite(value)
    except OverflowError:
        return False


def read_port_usage(usage: object, subject: str, *, cause_only: bool = False) -> TokenUsage | None:
    """Return the reported counts before ledger rounding and defaulting."""
    if usage is None:
        return None
    try:
        if not isinstance(usage, TokenUsage):
            raise TypeError(f"expected TokenUsage or None, got {describe_value(usage)}")
        input_tokens = usage.input_tokens
        output_tokens = usage.output_tokens
        cached_input_tokens = usage.cached_input_tokens
        reasoning_tokens = usage.reasoning_tokens
        cost = usage.cost
        has_usage = False
        for field, value in (
            ("input_tokens", input_tokens),
            ("output_tokens", output_tokens),
            ("cached_input_tokens", cached_input_tokens),
            ("reasoning_tokens", reasoning_tokens),
            ("cost", cost),
        ):
            if value is None:
                continue
            has_usage = True
            if not finite_number(value) or value < 0:
                raise ValueError(
                    f"{field} must be a finite, non-negative number, got {describe_value(value)}"
                )
        if not has_usage:
            raise ValueError("report at least one token count or cost, or omit usage")
        if not finite_number((input_tokens or 0) + (output_tokens or 0)):
            raise ValueError(
                "input_tokens plus output_tokens must be finite, got "
                f"{describe_value(input_tokens)} and {describe_value(output_tokens)}"
            )
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit) as error:
        if not cause_only:
            raise
        raise InfrastructureError(f"{subject} reply unreadable: invalid usage") from error
    except BaseException as error:
        detail = "invalid usage" if cause_only else f"invalid usage: {error_message(error)}"
        raise InfrastructureError(f"{subject} reply unreadable: {detail}") from error
    return TokenUsage(input_tokens, output_tokens, cached_input_tokens, reasoning_tokens, cost)


def record_reply_usage(
    ctx: TrialContext, usage: object, subject: str, *, cause_only: bool = False
) -> None:
    """Validate port data before recording it; core still owns cumulative usage errors."""
    checked = read_port_usage(usage, subject, cause_only=cause_only)
    if checked is None:
        return
    ctx.add_usage(
        checked.input_tokens,
        checked.output_tokens,
        cached_input_tokens=checked.cached_input_tokens,
        reasoning_tokens=checked.reasoning_tokens,
        cost=checked.cost,
    )
