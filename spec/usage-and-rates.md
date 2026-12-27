# Usage, cost and rates

## Usage and cost

`usage` sums task and scorer calls.

- Counts are non-negative finite doubles rounded to integers; `cost` is a non-negative finite USD number and is not rounded.
- `null`, `undefined` and `None` mean not given for each field.
- A call with no given field records nothing.
- Otherwise, missing input/output counts become zero.
- `cachedInputTokens`, `reasoningTokens` and `cost` remain optional: if a contributing call omits one, it is absent from the aggregate.
- Zero is known, not missing.

A source or trial with no reported contribution does not make known details unknown. An explicit zero-token contribution still counts, even if the public trial event omits its all-zero usage. `fixtures/usage-presence.json` pins mixed task/scorer sources, no usage and skips.

Usage pickers are synchronous. Declared async functions are refused at construction; returned awaitables are observed and refused as misuse. Await asynchronous work in the task, then return plain usage from the picker.
Python applies the [awaitable disposal rule](scenarios.md#guards-late-work-and-late-reporters) to a refused picker return.
The wrapped provider and usage picker each check the trial's deadline and stop state at entry. A late provider result cannot start a picker.

When a scorer reports usage, `TrialCompleted.usageBy` and `RunCompleted.summary.usageBy` attribute it to `scorers` and include `task` when present. An explicit zero-token scorer call creates attribution even if the trial's all-zero `usage` is omitted. A valid skipped trial has no `TrialCompleted`, but its usage still contributes to the run summary and the token budget. If that contribution overflows the run aggregate, the trial records a misuse error instead of a skip, without the refused usage; its case ends in `error` and later work stops under the same rules as any other usage refusal.
That error trial retains all recorded diagnostics: attachments (including logs), metrics, trace id and finished spans.
The duration of a skipped-usage refusal error is clamped to zero if its clock moves backwards. The shared `runStop` clock row pins this nonnegative duration without changing the run's other timestamps.

Each contribution stages the total and all affected source counters, including their missing-detail flags, before committing any of them.

- The `mixedKnownCost` row of `fixtures/usage-overflow.json` pins a source-cost overflow when the combined cost is unknown; refused tokens do not enter the total or budget counter.
- Only details known for the entire trial enter the run aggregate, separately for the total and each source.
- An unreported detail never carries a partial subtotal into the run.
- The `unknownTrialCost` row pins this for two otherwise large cost contributions.
- Each usage contribution reads every supported field at most once, including prototype accessors.
- Presence, validation and rounding produce one normalized contribution for total and source counters.
- An accessor that throws is misuse and commits neither counter.
- TypeScript preserves the original thrown cause on the misuse error without reading the usage object again to report it.

Every cumulative sum must remain a finite double, including input plus output tokens and optional details.

- Counters and the token budget add binary64 numbers one addition at a time, in both languages: above 2^53 an added 1 rounds away. Python converts to an integer only to store the rounded count. `fixtures/usage-doubles.json` pins calls, trials and input plus output against a budget.
- Core refuses an overflowing contribution as misuse before changing any total or attribution counter.
- A trial-to-run overflow makes its case an error, including after a decided verdict, and omits the refused usage.
- It stops running work and later trials or cases.
- `stoppedBy: "error"` is set only when that stop cuts work or prevents work from starting, not when the refusal was the last requested work.
- The completion retains earlier accepted totals.
- `fixtures/usage-overflow.json` pins calls, trials, task/scorer attribution and the `runStop` boundaries.
- A complete non-OK history remains readable.

The usage/token-budget parity property generates task and scorer usage, missing and zero cost, and compares trial and summary usage in both languages.

## CLI metric means

The CLI keeps a representable mean finite even when summing finite samples overflows. Its scaled fallback and operation order are fixed in [CLI output](cli.md); [finite-metrics.json](fixtures/cli/finite-metrics.json) pins the result. A known delta outside finite binary64 range is an explicit rescaling error, never an unknown measurement.

## CLI cost diagnostics

The USD cost gate remains unrounded.

- If its normal ten-significant-digit display makes a failed comparison's operands look equal, both cost diagnostics use shortest round-trip binary64 text instead.
- This applies to paired and unpaired series and preserves their original gate verdict.
- `fixtures/cli/cost-precision.json` pins `0.1 + 0.2 > 0.30` in both CLIs.

## CLI score histograms

For ten score bins, let `x = value * 10` and use
`min(9, floor(x + 2 * Number.EPSILON * max(1, x)))` (Python uses `sys.float_info.epsilon`).
This decimal-friendly adjustment is only a few binary64 ULPs near a bin boundary: it retains
`0.1 + 0.7` in `[0.8, 0.9)` but keeps `0.09999999995` below `0.1`.
`fixtures/cli/histogram-boundaries.json` pins exact boundaries and the small snapping band.

## Outcomes and evidence

- **Case outcome:** `pass`, `fail`, `error`, `skip`, `xfail` or `xpass`, as recorded by `CaseCompleted`.
- **Counted verdict:** a `pass` or `fail` outcome. Case rates and the coverage baseline of a full comparison use only these outcomes. For a [reduced sample](cli.md#compare-sampled-runs), the coverage baseline counts every selected case ID, even without a counted verdict. Trial rates count passing and failing trials of cases with a counted verdict.
- **Trial verdict policy:** the run's `verdict` option (`all`, `majority` or `{ atLeast: n }`, written `AtLeast(n)` in Python). It combines trial results into a case decision. See [Trial counting](scenarios.md#trial-counting).
- **Run OK (`RunCompleted.summary.ok`):** at least one case ended in `pass`, `fail`, `xfail` or `xpass`; no case or check ended in `fail` or `error`; and there was no run-level error, guard stop or partial set check. A run with just `xfail` and `xpass` cases can be OK without supplying any counted verdict to the [comparison gate](cli.md#comparison-gate).

## Rates

The Wilson score interval uses 95% confidence and `z = 1.959963984540054`.

- Its counts are integers with `0 <= passes <= n`; `n = 0` returns `[0, 1]`.
- `rateDifference` / `rate_difference` computes the difference `a - b` of independent pass rates and its 95% Newcombe hybrid-score interval from the two Wilson intervals.
- Each rate must have `n > 0`.

Built-in trial-rate checks require fixed trials when `trials > 1`, also when a check and run come from different ESM/CommonJS package instances.

- Before a built-in trial-rate check runs, each eligible decided case must supply the requested number of passing or failing observations.
- A later skip or exhausted error retry keeps the case verdict but makes the measurement partial, with observed and requested counts.
- `partialChecks` / `partial_checks` chooses skip or fail; either makes the run non-OK.
- A successful retry supplies the missing observation.
- `fixtures/trial-rate-completeness.json` pins both builders.
- The same fixture supplies genuine six-case histories for both comparison models and commands.
- A fixed-trial paired rate requires each shared decided case to supply its requested passing or failing observations on both sides; a short sample keeps the verdicts and descriptive counts, suppresses the paired interval, and names each short side, case and observed/requested count.
- The comparison gate fails this incomplete evidence as coverage, never as a rate regression.
- An incomplete sample keeps the run non-OK even if a separate covered case did not run.
- The public check keeps the case-partial reason in that situation.
- A failing checks test reports the failure once; otherwise suite close fails.
- For a skipped check, close names the check and gives the observed/requested trial counts.
- Deliberately unselected cases do not cause this close failure on their own.

The requested trial total must fit a finite double.

- A built-in trial-rate check whose eligible covered `pass`/`fail` case count times `trials` exceeds that range ends in misuse `error`, with no non-finite count in its data.
- Use fewer cases or trials.
- Cases ending in `xfail` or `xpass` are excluded; a check covering only those cases remains `skip`.
- `fixtures/trial-rate-count-range.json` pins the largest finite total, overflow and this exclusion in both languages.

Runtime skips make a partial case check non-OK only when the skipped case belongs to that check's slice. Missing selected cases alone do not do so. Coverage records the relevant IDs once; summary and adapter diagnostics use their union without calling `where` again.

Completed case identities, verdicts and counts are read-only.

- A check cannot rewrite score data, attachment values, metric maps or finished spans that later checks, callers or reporters read.
- TypeScript freezes the recorded containers and seals a score before returning it to the body.
- Python gives custom checks, reporters and callers separate evidence with ordinary JSON dict/list containers.
- A reporter's policy or summary record does not change the run policy or returned result.
- `fixtures/immutable-evidence.json` pins writes through completed results and checks.

Set-check `evaluate` is synchronous.

- Async functions fail at declaration.
- A plain function that returns an awaitable is misuse, with rejection observed in TypeScript.
- Return a plain score.

`scoreInterval(rate, n)` / `score_interval(rate, n)` accepts any finite `n > 0`, including subnormal counts.

- Compute Wilson's formula as `denominator = n + z²`, `center = (rate*n + z²/2) / denominator` and `half = z*sqrt(rate*(1-rate)*n + z²/4) / denominator`.
- Clamp the bounds to `[0, 1]`, with exact endpoints for rates 0 and 1.
- This operation order avoids squaring a tiny denominator.
- `fixtures/score-interval-boundaries.json` pins ordinary, subnormal and very large counts.

## Mean score check

`mean({ name, scorer, where? }).atLeast(x)` (Python: `mean(name, scorer=..., where=...).at_least(x)`) gates the mean of one scorer's `value` over trials.

- `name` and `where` follow `rate`: the same validation, the same `where` rule, and the same coverage outcomes (`no cases match`, `k of n cases errored`, `partial: ...`).
- A `mean` check never ends in `skip` over no evidence, so it differs from `rate` in one case, below.
- `scorer` is the name of a scorer, a non-empty string.
- `x` is a number from 0 to 1, because scorer values are; a bad `x` has the error text of `rate`, starting with `mean` instead of `rate`.

- **Observations.** Each trial of a covered `pass` or `fail` case that ended in `pass` or `fail` supplies every score that has the name `scorer`, in dataset, trial and record order. Error trials supply none, as in a trial rate. A trial that fails supplies its score too. The mean is the sum of the values, added left to right in binary64, divided by their count `n`.
- **Fixed trials.** The check counts trials, so it follows the rules of a built-in trial-rate check: `earlyStop` with `trials > 1` refuses it at declaration (`checks[i] "name": mean needs fixed trials, ...`), and a short trial sample is `partial`.
- **No evidence is `error`, never green.** The check ends in `error`, with the misuse class, whenever no covered case supplies a counted trial, whatever the reason: every covered case is `xfail` or `xpass`, or no covered case ran (a filter, a shard, a skip) (`mean "name": no counted trial to average`). Only a case that did not run, with other covered cases counted, is partial as for `rate`. A check that covers no case is `no cases match`. A check also ends in `error` when any counted trial has no score from `scorer`. The second covers a wrong scorer name, a task that threw (no scorer ran) and a test-form body that did not score. It names the number of such trials and the scorer. A missing value never counts as 0 and never drops out of the mean, because either choice would let a failing trial raise the mean.
- **Result.** `value` is the plain left-to-right mean. `pass` is `mean >= x - 1e-12`: summing rounds, so ten scores of 0.8 add to a mean just below 0.8. Core defines this tolerance once for each language; the judge's `GRADE_TOLERANCE` is a different constant. The reason is `mean <scorer> <mean as a percent with one decimal> (n=<n>); needs ≥ <x as a percent>`. `data` is `{ mean, n, threshold }`.

`fixtures/mean-check.json` pins the value, reason and data of each row (`rows`, including cutoff rounding), the error message of each missing-score case (`errors`), and the outcome, reason and `summary.ok` of whole runs (`runs`, one per `partialChecks` value) for both languages.

## Paired case change

The CLI comparison uses one observation per comparable case.

- For case i, let `b_i = base passes / (base passes + base failures)`, define `h_i` likewise, and let `d_i = h_i - b_i`.
- Its point estimate is `sum(d_i) / n`, with equal case weights.
- Report the two case means, unique cases, and counted trials on each side.
- Pooled trial rates remain descriptive, without an independent-sample interval for their change.
- Per-tag rates use only comparable cases that have the tag on both sides.
- Duplicate tags on one case count once.
- A tag present on either side is still listed when it has no shared cases.
- Accumulate the paired moments in base-case order.
- The shared `cli/tag-rates.json` cases pin these rules.

Use the moment extension of the Agresti–Min **Wald+2 paired interval**: `N = n + 2`, `m = sum(d_i) / N`, `v = (sum(d_i * d_i) + 1) / N - m * m`, `radius = 1.959963984540054 * sqrt(max(0, v) / N)`.

- The interval is `[max(-1, m - radius), min(1, m + radius)]`.
- For one case return `[-1, 1]`: one case cannot estimate generalization.
- For zero cases the estimate and interval are absent.
- Accumulate both moments left to right in base case order with binary64 arithmetic.
- No random numbers or resampling enter the interval.

For one trial per case, `d_i` is -1, 0 or 1.

- The formula is exactly Wald+2: add 0.5 to each cell of the matched binary 2×2 table, then use the paired variance.
- For fractional case rates, the same two moments estimate the variance of the bounded paired observation.
- The adjustment adds weight 0.5 at -1 and +1 and weight 1 at 0; it prevents zero-width intervals when all observations agree.
- It is an approximate 95% interval, not an exact finite-sample guarantee.
- It can be conservative with little variation and inaccurate with few cases.

Reference: Alan Agresti and Yongyi Min (2005), “Simple improved confidence intervals for comparing matched proportions”, _Statistics in Medicine_ 24:729–740, equation (2), N = 2, [doi:10.1002/sim.1781](https://doi.org/10.1002/sim.1781).

- The [author's paper](https://alanagresti.com/articles/agresti_min_2005b.pdf) gives the formula and its binary coverage study.
- The fractional-rate extension is evalmany's, not a claim from that paper.
- Its deterministic simulation test samples case-specific pass probabilities and correlated repeated trials; shared `cli/paired-change.json` fixtures pin both implementations.

The interval concerns mean performance on new independent cases drawn from this dataset's case population, not repeated-trial noise on these fixed cases.

- It does not cover selection bias, correlated cases, changed inputs or optional stopping.
- If either policy enables early stop with more than one trial, that policy disables the paired interval, even when the other side also has a short fixed sample.
- It does not add a fixed-trial coverage failure.

Otherwise, compare each decided case pair's counted observations to each side's own requested trials.

- Keep short cases in means and counts.
- A short case suppresses the overall interval and only the intervals of tags that the pair shares.
- A cohort's reason lists up to eight of its own short measurements and counts the rest.
- A successful retry can supply a counted observation.
- The comparison gate treats a short overall sample as lost coverage, even with `--no-gate-rate`.
- The flag disables only the paired rate condition.
- Strict tagged flips, lost verdicts, set checks and run completion still gate.
- There is no independent-trial detectable-fall estimate: it would describe a different gate.

A seeded deterministic simulation in both languages (`cli/paired-simulation.json`) runs 2,000 comparisons of 50 cases × 3 trials. Each side draws a case pass probability of 0.05 or 0.95 shared across that case's trials. Base and unchanged head draw 0.95 with chance 0.75; regressed heads draw it with chance 0.50 (-22.5 pp) and 0.45 (-27 pp):

| Head change | Paired 95% coverage | Pooled-trial 95% coverage | Power to detect regression |
| ----------- | ------------------- | ------------------------- | -------------------------- |
| None        | 95.05%              | 78.55%                    | 2.70% false alarms         |
| -22.5 pp    | 94.65%              | 77.80%                    | 69.40%                     |
| -27 pp      | 94.25%              | 77.15%                    | 84.25%                     |

These figures describe this simulation only, not a guarantee for arbitrary datasets.

## Pairwise verdicts

A score is pairwise when its `version` or recorded judge `template` starts with `preference@`. Unknown labels do not count. Over recorded trial scores of a pairwise scorer (including scores recorded before a later scorer errors):

- **Candidate win rate (`candidateShare`):** `(candidate + tie / 2) / n`, where `n = candidate + baseline + tie`.
- **Not-worse rate (`notWorseRate`):** `agreedNotWorse / (orderReported - orderFlips)`, counting candidate wins and ties among verdicts with recorded boolean `orderConsistent: true`. It is `null` when `orderReported - orderFlips == 0`.
- **Order-flip rate (`orderFlipRate`):** `orderFlips / orderReported`, or `null` when `orderReported == 0`. Missing `orderConsistent` metadata never counts as agreement.

In `compare`, the Base and Head rows show each side's order-flip rate over the shared scored cases.

- The Change row also shows the head rate minus the base rate in percentage points, beside the change in the counts.
- JSON records that difference as `change.orderFlipRate`, or `null` if either side has no recorded agreement metadata.
- No pairwise rate or change gates a comparison.

Each rate reports a nominal 95% Wilson score interval (`scoreInterval(rate, nEff)`). For `C` cases with `n_i > 0` verdicts for that rate and total `T = sum(n_i)`:

- When `T == 0`, return `[0, 1]`.
- `effectiveCases = T^2 / sum(n_i^2)` caps `nEff` at the weighted case count.
- When `C >= 2` and `independent = rate * (1 - rate) / T > 0`, compute between-case variance `between = (C / (C - 1)) * sum((value_i - rate * n_i)^2) / T^2` and set `nEff = min(effectiveCases, T / max(1, between / independent))`; otherwise `nEff = effectiveCases`. (`value_i` is `candidate_i + tie_i / 2`, `agreedNotWorse_i`, or `orderFlips_i`.)

These intervals are approximate. Coverage is not guaranteed with few or correlated cases, and a single case cannot reveal between-case variation. Repeated trials can correlate, and early stop can bias pooled rates.

## One-sided Fisher tail for a case flip

An unchanged-input pass-to-fail case reports the one-sided Fisher exact p-value only when both policies use fixed counts and the pair supplies the requested observations on each side.

- A short flip remains a flip but reserves no Fisher work.
- The p-value is the probability that the head has at most its observed number of passes, given the same total passes and failures and the head's trial count.
- This is a lower tail, not a two-sided sum of tables ordered by probability.
- This probability is conditional on exchangeable trials under the null, not merely fixed counts.
- Replayed or otherwise dependent trials need not satisfy that sampling assumption.
- Five repeated copies of one fair outcome per side can give a 5-versus-5 table with Fisher p = 1/252 even though the conditional allocation probability for those two dependent observations is 1/2.
- The p-value is descriptive and never gates the comparison; a large p-value does not establish noise.

Let `P` and `F` be the combined passes and failures, `H` the head trial count, and `h` the head passes.

- The possible head passes run from `lo = max(0, H - F)` to `hi = min(P, H)`.
- Set the relative weight at the mode `m = clamp(floor((H + 1) * (P + 1) / (P + F + 2)), lo, hi)` to 1.
- Starting at `m`, compute weights down to `lo` with `w(k - 1) = (w(k) * (k / (P - k + 1))) * ((F - H + k) / (H - k + 1))`.
- Then start again at the mode and compute weights up to `hi` with `w(k) = (w(k - 1) * ((P - k + 1) / k)) * ((H - k + 1) / (F - H + k))`.
- Evaluate operations in the stated order using binary64 arithmetic, without logarithms, exponentials or powers.
- Tail weights may underflow to zero.

Add the four input counts with the exact count rule in [CLI output](cli.md#count-safety).

- Refuse a sum above `2^53 - 1` before computing the test.
- Before enumerating any tail, reserve the sum of possible-table counts (`hi - lo + 1`) across every selected eligible flip, in display order.
- The comparison-wide limit is `10,000,000` terms; exhaustion exits 2 before writing a verdict and names the series, case, counts, used work and limit.
- When `h == hi`, the exact tail is 1 without enumeration and reserves zero work, even when the table range is larger than the limit.

Start the total with the mode weight, then add weights in the same order they are computed: first downward, then upward.

- Start the tail with the mode weight when `m <= h`, otherwise zero; add each weight with `k <= h` in that same order.
- The p-value is `tail / total`.
- Both accumulations are left-to-right additions, not compensated sums.
- The display calls a p-value low when `p <= 0.05 * (1 + 4 * Number.EPSILON)`; this relative tolerance only applies to that cutoff.
- The `fisher-tail.json` fixture pins exact binary64 results in both languages.

## pass@k and pass^k

For a case with `n` passing or failing trials and `c` passes, pass@k estimates the chance that at least one of `k` trials passes. pass^k estimates the chance that all `k` trials pass.

- Both sample without replacement.
- For whole numbers `0 <= c <= n` and `1 <= k <= n`, compute `allPass(good) = product((good - i) / (n - i), i = 0..k-1)`, multiplying from 1 in increasing `i`.
- If `good < k`, `allPass(good)` is 0. If `good == n`, it is 1. The product stops once it is 0, because every later factor is finite and not negative. pass^k is `allPass(c)`.
- Other counts take up to `k` multiplications. A direct call with a huge `k` and `c` just below `n` runs as long as that; only the CLI limits the work.

For pass@k, return 0 if `c == 0`, `c / n` if `k == 1`, and 1 if `k > n - c` or `c > n - k`.

- Otherwise start `none = 1` and `hit = 0`.
- For increasing `i = 0..k-1`, add `none * (c / (n - i))` to `hit` only while `none > 0.5`; then, whether or not `hit` changed, multiply `none` by `(n - c - i) / (n - i)`.
- Return `hit` if the final `none > 0.5`, otherwise `1 - none`.
- This uses the smaller tail without subtracting near-equal numbers.
- Invalid arguments raise `RangeError` in TypeScript and `ValueError` in Python.

For a report, take the mean of each estimate over cases with outcome `pass` or `fail` and `n >= k`, in `CaseCompleted` order.

- Count cases with `n < k` as left out.
- Cases with any other outcome and their trials do not count.
- An empty mean is not computed.
- Under `earlyStop: true` with `trials > 1`, neither estimate is computed: stopping depends on the outcomes, so even cases with enough trials are biased.
- A comparison uses only cases eligible on both sides and refuses both sides if either policy has early stop with more than one trial.
- It reports per-case values and their means; a pair without verdicts on both sides or with too few trials on either side has no estimates.
- It does not gate on these estimates or assign an interval to their mean.

The CLI limits one report or comparison to 1,000,000 product iterations across all requested `k` values, eligible cases, series and sides.

- Before computing a case, count `k` iterations for pass@k when `n - c >= k`, and `k` for pass^k when `c >= k`.
- The charge does not change when pass@k takes an additional arithmetic shortcut.
- A comparison reserves both sides before computing either.
- Unavailable estimates and early-stop cases use no product iterations.
- Above the limit, exit 2 without a report or verdict.
- Name `--k`, its value, the case, the limit, and how to reduce the work.
- The shared `cli/pass-k-budget.json` cases pin the product counts and the boundary.

In JSON, unavailable estimates have `status: "not computed"`, a reason, and null values.

- The CLI includes `trials` with each available pass@k or pass^k estimate, per case and in its aggregate side values.
- A change has no trial count of its own.
- Text and Markdown show the unique eligible cases and counted trials beside each available estimate.

## Fixtures

- `usage-aggregation.json`: task usage, scorer usage and their expected total, including cached and reasoning tokens and USD cost. Both cores test the same row.
- `usage-calls.json`: task and scorer usage calls, including empty calls, explicit zero and optional fields set to `null`. Each row pins the total and attribution fields of `TrialCompleted`; `null` for an expected field means absent.
- `wilson.json`: 95% Wilson intervals, to 1e-12.
- `rate-difference.json`: Newcombe's published examples for the difference of two rates, to 1e-4, and `exact` rows that pin the bits, including counts above 2^53.
- `mean-check.json`: results with trial scores, and the value, reason and data of `mean(...).atLeast(x)`, or its misuse error.
- `pass-at-k.json`: exact double results of the prescribed operations, invalid arguments, and aggregate cases. The `oracle` rows use the independently rounded ratio `(C(n,k) - C(n-c,k)) / C(n,k)`, with a maximum error of four ULPs, or exact 1 when the odds round to 1.
- `cli/fisher-tail.json`: exact one-sided Fisher tails, unsafe sums and the enumeration limit.
- `cli/paired-change.json`: paired moments, published binary example, fractional rates and edge cases.
- `cli/paired-simulation.json`: the shared seeded correlated-trial simulation, probability mixtures and expected coverage and power tallies.
