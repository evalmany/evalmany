# Usage, cost and rates

## Usage and cost

`usage` sums task and scorer calls. Counts are non-negative finite doubles rounded to integers; `cost` is a non-negative finite USD number and is not rounded. `null`, `undefined` and `None` mean not given for each field. A call with no given field records nothing. Otherwise, missing input/output counts become zero. `cachedInputTokens`, `reasoningTokens` and `cost` remain optional: if a contributing call omits one, it is absent from the aggregate. Zero is known, not missing.

When a scorer reports usage, `TrialCompleted.usageBy` and `RunCompleted.summary.usageBy` attribute it to `scorers` and include `task` when present. An explicit zero-token scorer call creates attribution even if the trial's all-zero `usage` is omitted. A skipped trial has no `TrialCompleted`, but its usage still contributes to the run summary and the token budget.

The usage/token-budget parity property generates task and scorer usage, missing and zero cost, and compares trial and summary usage in both languages.

## Rates

The Wilson score interval uses 95% confidence and `z = 1.959963984540054`. Its counts are integers with `0 <= passes <= n`; `n = 0` returns `[0, 1]`. `rateDifference` / `rate_difference` computes the difference `a - b` of independent pass rates and its 95% Newcombe hybrid-score interval from the two Wilson intervals. Each rate must have `n > 0`. Case rates count only `pass` and `fail` cases; trial rates count their passing and failing trials, excluding errors.

## Fixtures

- `usage-aggregation.json`: task usage, scorer usage and their expected total, including cached and reasoning tokens and USD cost. Both cores test the same row.
- `usage-calls.json`: task and scorer usage calls, including empty calls, explicit zero and optional fields set to `null`. Each row pins the total and attribution fields of `TrialCompleted`; `null` for an expected field means absent.
- `wilson.json`: 95% Wilson intervals, to 1e-12.
- `rate-difference.json`: Newcombe's published examples for the difference of two rates, to 1e-4.
