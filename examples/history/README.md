# Example: history and PR gates

Generate real JSON Lines from a deterministic ticket router, then run `trialkit report` and `trialkit compare` on them, as a pull-request gate does. No model, API key, or network call.

Run these in this directory, after `pnpm install && pnpm build` at the repository root: the example imports the built packages. Node.js 22.23.4 or later.

```sh
pnpm test
pnpm history       # regression: exits 1
pnpm history:pass  # unchanged behavior: exits 0
```

`pnpm history` writes two baseline runs of the `priority` rule and one run of the `first-match` candidate, prints the report, then compares the candidate with the baseline and exits 1. A `trialkit` call that cannot run, or that does not end within 30 seconds, exits 2: it has no verdict. The excerpt cuts the report, the tables, and the `Source JSONL` lines. The run ids and times change in each run:

```text
## trialkit compare

Total coverage: 6 of 6 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

- history-triage · local:rule-router: 6 of 6 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

1 eval compared; 1 with a regression. Runs are paired by eval name and by the label model. A change is head minus base, in percentage points (pp), with its 95% interval.

### history-triage · local:rule-router

Coverage: 6 of 6 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

Regression: 2 cases tagged regression changed from pass to fail or error (crash-and-charge, feature-and-login); 1 set check changed from pass to fail or error (regression-cases).

- Base: run 0c8d8e89-e353-4d4c-a2d7-50c13c5770c7, started 2026-11-16 19:56 UTC, the latest completed of 2 runs
- Head: run 1cdbf863-751c-4474-8ad3-f7349e1beec7, started 2026-11-16 19:56 UTC
- Config that differs: revision: priority → first-match

…
trialkit: regression in 1 eval:
- history-triage · local:rule-router: 2 cases tagged regression changed from pass to fail or error (crash-and-charge, feature-and-login); 1 set check changed from pass to fail or error (regression-cases)
```

The paired case mean falls by 33.3 pp. Its approximate 95% interval is -63.7 to +13.7 pp,
from 6 unique cases and 18 trials per side. The interval alone does not fail the gate.
The tagged cases and the set check still fail it. The former pooled-trial interval was -56.3 to
-8.8 pp; it treated the 18 repeated trials as independent evidence.

`pnpm history:pass` keeps the `priority` rule, prints `No regression detected.`, and exits 0.

- `priority` checks categories in the order billing, account, bug, other. `first-match` takes the keyword that appears first, so it routes `crash-and-charge` and `feature-and-login` to the wrong category.
- The eval runs three trials and does not stop early. Each run records the routing rule as `config.revision`. The command writes to a temporary folder and deletes it when it ends: these runs never enter `eval-results/` or the pull-request gate.
- [check.yml](../../.github/workflows/check.yml) makes the same comparison for each pull request: the replayed evals of the pull request against those of its base. [evals.yml](../../.github/workflows/evals.yml) runs manually, saves live histories on the `eval-history` branch, and costs money. See [History and reports](../../docs/guide.md#history-and-reports) and the [regression rule](../../packages/cli/README.md#the-regression-rule).

## Files

| File                 | Role                                                     |
| -------------------- | -------------------------------------------------------- |
| `src/classify.ts`    | The `priority` baseline and the `first-match` candidate. |
| `src/tickets.ts`     | Tickets and tags.                                        |
| `src/triage.eval.ts` | The eval: three trials, no early stop.                   |
| `src/history.ts`     | Writes the runs and calls the built `trialkit` CLI.      |
| `scripts/history.ts` | `pnpm history` and `pnpm history:pass`.                  |
| `history.test.ts`    | Checks the failing comparison and the passing one.       |
