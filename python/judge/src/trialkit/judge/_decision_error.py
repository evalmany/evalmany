"""The usage of a decision response whose answers could not be mapped."""

from __future__ import annotations

from trialkit.core import InfrastructureError, TokenUsage


class DecisionResponseError(InfrastructureError):
    def __init__(self, message: str, usage: TokenUsage | None) -> None:
        super().__init__(message)
        self.usage = usage
