# Usage, cost and rates

## Usage and cost

`usage` sums task and scorer calls. Counts are non-negative finite doubles rounded to integers; `cost` is a non-negative finite USD number and is not rounded. `null`, `undefined` and `None` mean not given for each field. A call with no given field records nothing. Otherwise, missing input/output counts become zero. `cachedInputTokens`, `reasoningTokens` and `cost` remain optional: if a contributing call omits one, it is absent from the aggregate. Zero is known, not missing.

When a scorer reports usage, `TrialCompleted.usageBy` and `RunCompleted.summary.usageBy` attribute it to `scorers` and include `task` when present. An explicit zero-token scorer call creates attribution even if the trial's all-zero `usage` is omitted. A skipped trial has no `TrialCompleted`, but its usage still contributes to the run summary and the token budget.

The usage/token-budget parity property generates task and scorer usage, missing and zero cost, and compares trial and summary usage in both languages.

## Rates

The Wilson score interval uses 95% confidence and `z = 1.959963984540054`. Its counts are integers with `0 <= passes <= n`; `n = 0` returns `[0, 1]`. `rateDifference` / `rate_difference` computes the difference `a - b` of independent pass rates and its 95% Newcombe hybrid-score interval from the two Wilson intervals. Each rate must have `n > 0`. Case rates count only `pass` and `fail` cases; trial rates count their passing and failing trials, excluding errors.

## pass@k and pass^k

For a case with `n` passing or failing trials and `c` passes, pass@k estimates the chance that at
least one of `k` trials passes. pass^k estimates the chance that all `k` trials pass. Both sample
without replacement. For whole numbers `0 <= c <= n` and `1 <= k <= n`, compute
`allPass(good) = product((good - i) / (n - i), i = 0..k-1)`, multiplying from 1 in increasing
`i`. If `good < k`, `allPass(good)` is 0. Then pass@k is `1 - allPass(n - c)` and pass^k is
`allPass(c)`. Invalid arguments raise `RangeError` in TypeScript and `ValueError` in Python.

For a report, take the mean of each estimate over cases with outcome `pass` or `fail` and `n >= k`,
in `CaseCompleted` order. Count cases with `n < k` as left out. Cases with any other outcome and
their trials do not count. An empty mean is not computed. Under `earlyStop: true` with `trials > 1`,
neither estimate is computed: stopping depends on the outcomes, so even cases with enough trials
are biased. A comparison uses only cases eligible on both sides and refuses both sides if either
policy has early stop with more than one trial. It reports per-case values and their means; a pair
without verdicts on both sides or with too few trials on either side has no estimates. It does not
gate on these estimates or assign an interval to their mean.

In JSON, unavailable estimates have `status: "not computed"`, a reason, and null values.

## Fixtures

- `usage-aggregation.json`: task usage, scorer usage and their expected total, including cached and reasoning tokens and USD cost. Both cores test the same row.
- `usage-calls.json`: task and scorer usage calls, including empty calls, explicit zero and optional fields set to `null`. Each row pins the total and attribution fields of `TrialCompleted`; `null` for an expected field means absent.
- `wilson.json`: 95% Wilson intervals, to 1e-12.
- `rate-difference.json`: Newcombe's published examples for the difference of two rates, to 1e-4.
- `pass-at-k.json`: exact double results of the product above, invalid arguments, and aggregate cases.
