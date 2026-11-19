"""Aggregation of usage without treating unknown cost as zero."""

from trialkit.core._results import TokenUsage


class UsageCounter:
    def __init__(self) -> None:
        self.input_tokens = 0
        self.output_tokens = 0
        self.cached_input_tokens: int | None = None
        self.reasoning_tokens: int | None = None
        self.cost: float | None = None
        self.missing_cost = False
        self.missing_cached = False
        self.missing_reasoning = False
        self.recorded = False

    def add(self, usage: TokenUsage | None) -> None:
        if usage is None:
            self.missing_cost = True
            self.missing_cached = True
            self.missing_reasoning = True
            return
        self.recorded = True
        self.input_tokens += usage.input_tokens
        self.output_tokens += usage.output_tokens
        if usage.cached_input_tokens is None:
            self.missing_cached = True
        else:
            self.cached_input_tokens = (self.cached_input_tokens or 0) + usage.cached_input_tokens
        if usage.reasoning_tokens is None:
            self.missing_reasoning = True
        else:
            self.reasoning_tokens = (self.reasoning_tokens or 0) + usage.reasoning_tokens
        if usage.cost is None:
            self.missing_cost = True
        else:
            self.cost = (self.cost or 0) + usage.cost

    def snapshot(self) -> TokenUsage:
        return TokenUsage(
            self.input_tokens,
            self.output_tokens,
            None if self.missing_cached else self.cached_input_tokens,
            None if self.missing_reasoning else self.reasoning_tokens,
            None if self.missing_cost else self.cost,
        )

    def visible(self) -> bool:
        return bool(
            self.input_tokens
            or self.output_tokens
            or self.cached_input_tokens is not None
            or self.reasoning_tokens is not None
            or self.cost is not None
        )
