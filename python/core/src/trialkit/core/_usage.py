"""Aggregation of usage without treating unknown cost as zero."""

import math

from trialkit.core._errors import misuse
from trialkit.core._jsontext import describe_value
from trialkit.core._results import TokenUsage


def _add(total: float | None, added: float | None) -> float:
    return float(total or 0) + float(added or 0)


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
        self.commit(self.prepare(usage))

    def prepare(self, usage: TokenUsage | None) -> TokenUsage | None:
        """Stage a contribution without changing totals or missing-field flags."""
        if usage is None:
            return None
        # Binary64 sums in the order of TypeScript: above 2**53 an added 1 rounds away in both.
        input_tokens = _add(self.input_tokens, usage.input_tokens)
        output_tokens = _add(self.output_tokens, usage.output_tokens)
        cached = (
            None
            if usage.cached_input_tokens is None
            else _add(self.cached_input_tokens, usage.cached_input_tokens)
        )
        reasoning = (
            None
            if usage.reasoning_tokens is None
            else _add(self.reasoning_tokens, usage.reasoning_tokens)
        )
        cost = None if usage.cost is None else _add(self.cost, usage.cost)
        for name, value in (
            ("input_tokens", input_tokens),
            ("output_tokens", output_tokens),
            ("total_tokens", input_tokens + output_tokens),
            ("cached_input_tokens", cached),
            ("reasoning_tokens", reasoning),
            ("cost", cost),
        ):
            if value is not None and not math.isfinite(value):
                raise misuse(
                    ValueError(
                        f"add_usage: cumulative {name} must be finite, "
                        f"got {describe_value(value)}; "
                        "report smaller usage values"
                    )
                )
        return TokenUsage(
            int(input_tokens),
            int(output_tokens),
            None if cached is None else int(cached),
            None if reasoning is None else int(reasoning),
            cost,
        )

    def commit(self, usage: TokenUsage | None) -> None:
        if usage is None:
            return
        self.recorded = True
        self.input_tokens = usage.input_tokens or 0
        self.output_tokens = usage.output_tokens or 0
        if usage.cached_input_tokens is None:
            self.missing_cached = True
        else:
            self.cached_input_tokens = usage.cached_input_tokens
        if usage.reasoning_tokens is None:
            self.missing_reasoning = True
        else:
            self.reasoning_tokens = usage.reasoning_tokens
        if usage.cost is None:
            self.missing_cost = True
        else:
            self.cost = usage.cost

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
