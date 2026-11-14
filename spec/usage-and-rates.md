# Usage, cost and rates

## Usage and cost

`usage` sums task and scorer calls. Counts are non-negative finite doubles rounded to integers; `cost` is a non-negative finite USD number and is not rounded. `null`, `undefined` and `None` mean not given for each field. A call with no given field records nothing. Otherwise, missing input/output counts become zero. `cachedInputTokens`, `reasoningTokens` and `cost` remain optional. An unknown value is absent, including from an aggregate when a contributing usage call omitted it. Zero means a known zero.

When a scorer reports usage, `TrialCompleted.usageBy` and `RunCompleted.summary.usageBy` attribute it to `scorers` and report task usage under `task` when present. The total remains in `usage`. A skipped trial has no `TrialCompleted`, but its usage still contributes to the run summary and the token budget. The event schema version remains 1.

The usage/token-budget parity property generates task and scorer usage, missing and zero cost, and compares trial and summary usage in both languages.

## Fixtures

- `usage-aggregation.json`: task usage, scorer usage and their expected total, including cached and reasoning tokens and USD cost. Both cores test the same row.
- `usage-calls.json`: task and scorer usage calls, including empty calls, explicit zero and optional fields set to `null`. Each row pins the total and attribution fields of `TrialCompleted`; `null` for an expected field means absent.
- `wilson.json`: 95% Wilson intervals, to 1e-12.
- `rate-difference.json`: Newcombe's published examples for the difference of two rates, to 1e-4.
