# Example: the share of supported claims

Use this for long answers where you want "x% of the claims are supported", as FActScore reports. [`claims.ts`](claims.ts) is one file to copy: `supportedFraction({ model, decisions, answer, sources })` scores an answer in these steps.

Run `pnpm install && pnpm build` once at the repository root: the example imports the built packages. Then run `pnpm --filter example-claims-decisions test`. The tests use fake clients and make no paid call.

1. Your model extracts the factual claims of the answer (a short prompt in the file, not a library template).
2. A decision client (TypeSafe Jev, or any `DecisionClient`) answers one yes/no question per claim against the sources, in one request.
3. The score is the fraction of claims whose yes probability is at least `threshold` (default 0.5). An answer with no claim scores 1.

## When to use it

| You want                              | Use                                                                           |
| ------------------------------------- | ----------------------------------------------------------------------------- |
| "x% of the claims are supported"      | this example                                                                  |
| A pass or fail gate on a whole answer | `metricJudge(faithfulnessV1, { decisions, threshold })`, tuned on your labels |

The libraries have no hybrid scorer that extracts items and judges them in one step: copy this file instead.

## Evidence

On the FActScore holdout (120 biographies), a claims run with TypeSafe decisions, which counted a claim as supported at a yes probability of at least 0.35 (not the 0.5 default of this file), had a mean absolute error of 0.10 from the human fraction, against 0.51 for whole-answer Jev. Whole-answer Jev ranks the answers about as well (Spearman 0.89 against 0.87; the paired difference includes 0), and much of any pooled ranking is which model wrote the answer.

In a secondary sweep on 24 development cases, Jev at a threshold of 0.05 reached a balanced accuracy of 0.87 on the holdout against 0.82 for the claims run at 0.8; the paired difference (+0.05, with an interval from −0.02 to 0.12) includes 0, so this does not show a better pass or fail gate.

[The results page](../metric-recipes/results/README.md#long-form-factscore-test-of-hybrid-removed) has the table, the data source and the license; [`longform.json`](../metric-recipes/results/longform.json) holds the statistics, and a test pins these numbers to it.
