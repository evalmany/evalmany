# Example: history and PR gates

Generate real JSON Lines from a deterministic ticket router, then run `evalmany report` and `evalmany compare` on them, as a pull-request gate does. No model, API key, or network call.

Older example histories show `@trialkit/core` in the library field because they were recorded before the project became evalmany.

Run `pnpm install && pnpm build` once at the repository root: the example imports the built packages. Then run these in `examples/history` (Node.js 22.23.4 or later).

```sh
pnpm test
pnpm history       # regression: exits 1
pnpm history:pass  # unchanged behavior: exits 0
```

`pnpm history` writes two baseline runs of the `priority` rule and one run of the `first-match` candidate, prints the report, then compares the candidate with the baseline and exits 1. An `evalmany` call that cannot run, or that does not end within 30 seconds, exits 2: it has no verdict. The excerpt cuts the report, the tables, and the `Source JSONL` lines. The run ids and times change in each run:

```text
## evalmany compare

Total coverage: 6 of 6 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

- history-triage · local:rule-router: 6 of 6 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

1 eval compared; 1 series failed the gate: quality regression. Runs are paired by eval name and by the label model. A change is head minus base, in percentage points (pp), with its 95% interval.

### history-triage · local:rule-router

Coverage: 6 of 6 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

Gate failed: quality regression. 2 cases tagged regression changed from pass to fail (crash-and-charge, feature-and-login); 1 set check changed from pass to fail (regression-cases).

- Base: run 609fd37d-1ee5-4f17-b681-a1cfdd701920, started 2026-11-28 00:53 UTC, the latest completed of 2 runs
- Head: run c32bf0c7-c6c4-41a8-adec-df90d7fb3790, started 2026-11-28 00:53 UTC
- Config that differs: revision: priority → first-match

…
evalmany: gate failed in 1 eval: quality regression:
- history-triage · local:rule-router: quality regression; 2 cases tagged regression changed from pass to fail (crash-and-charge, feature-and-login); 1 set check changed from pass to fail (regression-cases)
```

The paired case mean falls by 33.3 pp, with an approximate 95% interval of -63.7 to +13.7 pp (6 unique cases, 18 trials per side). The interval alone does not fail the gate. The tagged cases and the set check do.

`pnpm history:pass` keeps the `priority` rule, prints `Gate passed.`, and exits 0.

- `priority` checks categories in the order billing, account, bug, other. `first-match` takes the keyword that appears first, so it routes `crash-and-charge` and `feature-and-login` to the wrong category.
- The eval runs three trials and does not stop early. Each run records the routing rule as `config.revision`. The command writes to a temporary folder and deletes it when it ends: these runs never enter `eval-results/` or the pull-request gate.
- When enabled, [check.yml](../../.github/workflows/check.yml) compares the replayed head and base runs for each pull request. See [Platform coverage](../../CONTRIBUTING.md#platform-coverage) for the repository's current CI status. [evals.yml](../../.github/workflows/evals.yml) runs manually, saves live histories on the `eval-history` branch, and costs money. See [History and reports](../../docs/guide.md#history-and-reports) and the [regression rule](../../packages/cli/README.md#the-regression-rule).

For the complete generated comments and the next reviewer action, see [What a reviewer sees on a pull request](../../docs/guide.md#what-a-reviewer-sees-on-a-pull-request). The [offline outcomes fixtures](outcomes/README.md) include a quality regression, HTTP 503 and a replay miss after a prompt edit.

## Files

| File                 | Role                                                     |
| -------------------- | -------------------------------------------------------- |
| `src/classify.ts`    | The `priority` baseline and the `first-match` candidate. |
| `src/tickets.ts`     | Tickets and tags.                                        |
| `src/triage.eval.ts` | The eval: three trials, no early stop.                   |
| `src/history.ts`     | Writes the runs and calls the built `evalmany` CLI.      |
| `scripts/history.ts` | `pnpm history` and `pnpm history:pass`.                  |
| `history.test.ts`    | Checks the failing comparison and the passing one.       |
