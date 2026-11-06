# Example: history and PR gates

Generate real JSON Lines histories from a deterministic ticket router, then run `trialkit report` and `trialkit compare`. No model, API key or network call is needed.

```sh
pnpm test
pnpm history       # regression: exits 1
pnpm history:pass  # unchanged behavior: exits 0
```

Run these commands in this directory after the repository build. Node.js 22.23.4 or later is required.

- `src/classify.ts` contains a priority-based baseline and a candidate that takes the first matching keyword. `src/triage.eval.ts` checks the same tickets with three trials and no early stop.
- `src/history.ts` writes two baseline runs and one candidate run to a temporary directory. `config.revision` records the routing rule; this example has no prompt. The built CLI reports the trend and compares the latest baseline with the candidate.
- The directory is removed when the command ends. These demonstration runs never enter the repository's own `eval-results/` or PR gate.

## Regression output

The first-match candidate routes `crash-and-charge` and `feature-and-login` to the wrong category. The comparison fails for:

```text
2 cases tagged regression changed from pass to fail or error (crash-and-charge, feature-and-login)
1 set check changed from pass to fail or error (regression-cases)
the trial pass rate changed by -33.3 pp (95% CI -56.3 to -8.8)
```

`pnpm history:pass` keeps the priority rule and reports `No regression.`.

## Use the workflow in CI

[`check.yml`](../../.github/workflows/check.yml) compares replayed evals from the pull request and its base commit. It writes a comparison artifact and updates one PR comment. Failed baseline preparation fails the gate; unmatched head series are `notCompared`, and at least one series must compare.

[`evals.yml`](../../.github/workflows/evals.yml) runs manually. It saves histories on the `eval-history` branch and builds trend reports. Unlike this offline example, its live model calls need an API key and cost money.

See [History and reports](../../docs/guide.md#history-and-reports) and the [regression rule](../../packages/cli/README.md#the-regression-rule).
