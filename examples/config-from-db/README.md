# Example: config from a database

Gate a model config that lives outside the repository: `evalmany compare` blocks a bad candidate before it goes live. The app owns its config and tickets, and evalmany stores neither. It records the config of each run, and [the studio](#the-studio) edits the candidate through the functions of this app.

`db.json` stands in for the product database. Its table `configs` has a row for each named config. The app reads `production`. `candidate` is the edit someone wants to ship. The two rows match in the model, the first prompt and the response schema, and differ here:

| Field          | `production`                                                                        | `candidate`                                                                    |
| -------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `effort`       | `medium`                                                                            | `low`                                                                          |
| `systemPrompt` | The four categories, and this rule: the first of billing, account, bug, other wins. | The four categories, and a shorter rule: the first problem in the ticket wins. |

Its table `tickets` holds the 7 cases of the eval (`id`, `input`, `expected`, `tags`) and a `revision` that each save raises. The tag of a ticket is its kind. `evalmany compare` shows a pass rate for each tag, and its gate fails when a case tagged `regression` goes from pass to fail.

Run `pnpm install && pnpm build` once at the repository root. Then run these in `examples/config-from-db` (Node.js 22.23.4 or later). In PowerShell, set the key first: `$env:OPENROUTER_API_KEY = 'sk-or-...'`.

| Command                                    | What it does                                                                                                                        | Cost                                     |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `pnpm test`                                | Replay `cassette.json`. The gate on `production`, the unit tests, and the recorded promotion check. No network and no key.          | Nothing                                  |
| `pnpm promote candidate`                   | Replay on `production` and on `candidate`, then `evalmany compare`. Exit code 0: promote (the script prints the update). 1: do not. | Nothing                                  |
| `pnpm promote candidate --live`            | Sample both configs from the real model. A new sample can differ from the recording.                                                | About 0.07 cent                          |
| `OPENROUTER_API_KEY=sk-or-... pnpm record` | Live run. Replaces `cassette.json` and adds one run of each config to `history/`.                                                   | About 0.07 cent                          |
| `OPENROUTER_API_KEY=sk-or-... pnpm studio` | Serve the studio for the row `candidate` and the table `tickets`. See [The studio](#the-studio).                                    | About 0.04 cent per run (no SDK retries) |
| `pnpm report`                              | `evalmany report history --by config,configName`. `--format markdown` prints a table.                                               | Nothing                                  |

## The promotion check

From the repository root, compare the two saved runs below. The gate exits 1 for two tagged flips, so the promotion script keeps `production`. The Fisher p-values describe the flips; they do not decide the gate.

<!-- report:start config-from-db-promotion -->

<!-- Written by pnpm docs:reports from examples/config-from-db/history/ticket-category.e81bb33f-e10b-45ed-b49e-3da2bb2d39c5.jsonl and examples/config-from-db/history/ticket-category.f6552169-59ac-4fa4-ba1b-5d2e6f4b6c04.jsonl. Do not edit it: change the history. -->

The output of `evalmany compare examples/config-from-db/history/ticket-category.e81bb33f-e10b-45ed-b49e-3da2bb2d39c5.jsonl examples/config-from-db/history/ticket-category.f6552169-59ac-4fa4-ba1b-5d2e6f4b6c04.jsonl --by config --base-config sha256:e45aace9b6d9 --head-config sha256:3224dc6fbb33 --format markdown --fail-on-regression`:

### evalmany compare

Total coverage: 7 of 7 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

- ticket-category: 7 of 7 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

1 eval compared; 1 series failed the gate: quality regression. Runs are paired by eval name. A change is head minus base, in percentage points (pp), with its 95% interval.

#### ticket-category

Coverage: 7 of 7 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

Gate failed: quality regression. 2 cases tagged regression changed from pass to fail (crash-and-charge, feature-and-login).

- Base: run e81bb33f-e10b-45ed-b49e-3da2bb2d39c5, started 2026-11-02 05:03 UTC
- Head: run f6552169-59ac-4fa4-ba1b-5d2e6f4b6c04, started 2026-11-02 05:03 UTC
- Config that differs: effort: medium → low · systemPrompt: sha256:70d45ff02609… → sha256:5765b13da035…
- Labels that differ: configName production → candidate

2 cases changed outcome (outcome, passed / counted trials), gate failures first:

| Case              | Base       | Head       | Kind                   |
| :---------------- | :--------- | :--------- | :--------------------- |
| crash-and-charge  | pass (3/3) | fail (0/3) | regression (p = 0.050) |
| feature-and-login | pass (2/3) | fail (0/3) | regression (p = 0.200) |

p: one-sided Fisher exact p-value, conditional on fixed counts and exchangeable trials under the null. Replayed or dependent trials need not satisfy this assumption. Descriptive only, not a gate; a large p-value does not establish noise.

Paired mean case trial pass rate (equal case weights; 95% interval for new cases, not trial noise):

| Scope          |                       Base |                       Head |           Change (95% CI) |
| :------------- | -------------------------: | -------------------------: | ------------------------: |
| All cases      | 95.2% (7 cases, 21 trials) | 71.4% (7 cases, 21 trials) | -23.8 pp (-50.3 to +13.3) |
| Tag plain      | 100.0% (3 cases, 9 trials) | 100.0% (3 cases, 9 trials) |   0.0 pp (-39.2 to +39.2) |
| Tag regression | 91.7% (4 cases, 12 trials) | 50.0% (4 cases, 12 trials) | -41.7 pp (-73.8 to +18.2) |

<!-- report:end -->

- `triage.eval.test.ts` evaluates the `production` row. `pnpm promote candidate` evaluates both rows, then prints the update when the candidate passes. It never writes the database. The deploy step applies the update.
- Use the [config selectors](../../packages/cli/README.md#compare) to choose which runs to compare. The [regression rule](../../packages/cli/README.md#the-regression-rule) treats a config change as the change under test, not a regression by itself.
- A file, MLflow alias or gateway route can take the place of the database. See [Gate a config change](../../docs/guide.md#gate-a-config-change).

## The studio

`pnpm studio` serves a page that edits the row `candidate` and the table `tickets`, runs the eval on your changes, and compares them with the saved row. The studio is alpha: its [package README](../../packages/studio/README.md) has the options and the limits. [`triage.studio.ts`](triage.studio.ts) connects the page to `src/db.ts`:

<!-- not type-checked: a fragment of triage.studio.ts, which the typecheck of this example already covers with its own modules and dependencies -->
```ts
export default studio({
  eval: (config: Config) => triageEval(clientFor('live').client, config, dataset),
  runOptions: (config) => ({
    labels: runOptions('live', CANDIDATE, config).labels,
    concurrency: 4,
  }),
  config: {
    load: () => readConfig(CANDIDATE),
    save: (next, { loaded }) => writeCandidate(next, { expect: loaded }),
  },
  cases: {
    load: async () => (await queryTickets()).rows,
    save: (next, { loaded }) => writeTickets(next, { expect: loaded }),
  },
});
```

The studio makes live model calls. The offline launcher rejects those calls, but `pnpm test` still runs without credentials.

- Open the address that `pnpm studio` prints. A full run makes 21 SDK calls: 3 trials for each of 7 tickets. The SDK can send more than 21 provider requests if it retries. The page estimates saved trial attempts, not provider requests. Runs go to `eval-studio/`, which Git ignores.
- A save writes `db.json` and never writes `production`. `writeCandidate` compares the store to the config Studio originally loaded and rejects stale edits. Use one transaction or a revision check in a real database. A config field used in the model request or new ticket text can miss the cassette. Changing only `expected` or tags can reuse the replies. See [Record again](#record-again).
- The studio does not promote. After a save, `pnpm promote candidate --live` runs both configs, and `evalmany compare` decides.

## The result

Run this report command from the repository root. Older files in `history/` name `@trialkit/core` because they were recorded before the project became evalmany.

<!-- report:start config-from-db -->

<!-- Written by pnpm docs:reports from examples/config-from-db/history. Do not edit it: change the history. -->

The output of `evalmany report examples/config-from-db/history --by config,configName --format markdown`, without its `Source JSONL` lines:

### evalmany report

1 eval, 4 runs, from 2026-11-02 05:03 to 2026-11-02 05:03 UTC. Series by config · configName.

#### ticket-category

| Series                            | prompt | Runs | Cases          |                   Case pass rate (95% CI) |                Trial pass rate (95% CI) | Trend | Error trials | Mean trial | Latest run (UTC) |
| :-------------------------------- | :----- | ---: | :------------- | ----------------------------------------: | --------------------------------------: | :---- | -----------: | ---------: | :--------------- |
| sha256:3224dc6fbb33… · candidate  | -      |    2 | 5 pass, 2 fail |   71.4% (35.9–91.8%) (7 cases, 21 trials) | 71.4% (50.0–86.2%) (7 cases, 21 trials) | `▆▆`  |            0 |     447 ms | 2026-11-02 05:03 |
| sha256:e45aace9b6d9… · production | -      |    2 | 7 pass         | 100.0% (64.6–100.0%) (7 cases, 21 trials) | 95.2% (77.3–99.2%) (7 cases, 21 trials) | `██`  |            0 |     648 ms | 2026-11-02 05:03 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

No flips since the previous completed run of each series.

<!-- report:end -->

`--by config,configName` makes one series per config hash and row name. Production passed all 7 cases in both recordings. The candidate failed `crash-and-charge` and `feature-and-login` in both.

## Record again

Follow the [replay repair rule](../../docs/guide.md#record-and-replay-model-replies). Keep earlier runs as baselines; score-only changes can reuse the same cassette.

1. To refresh the live sample, run `pnpm record` with `OPENROUTER_API_KEY` set. It replaces `cassette.json` and adds one run per config to `history/`. The published sample keeps two runs per config. `withoutStacks` removes local stack paths.
2. At the repository root, run `pnpm format` and, after `pnpm build`, `pnpm docs:reports`. To show another pair, select its files and configs in `scripts/reports.mjs`.
3. Review the new evidence before you change the promotion expectation in `promote.test.ts`. Do not edit a cassette to change a verdict.

## Files

| File                               | Role                                                                                                                                                                                                                 |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db.json`, `src/db.ts`             | The tables `configs` and `tickets`, and the functions that read and write them: `readConfig`, `writeCandidate`, `queryTickets`, `writeTickets`. `DB_FILE` names another copy.                                        |
| `db.test.ts`                       | The rows and the table: complete configs, an unknown row name refused, text cases, and a case tagged `regression`.                                                                                                   |
| `src/classify.ts`                  | One SDK call. The config and the ticket make the request: model, `reasoning_effort`, prompts, response schema.                                                                                                       |
| `classify.test.ts`                 | The request that `classify` builds from a config and a ticket, and a reply that is not a JSON object.                                                                                                                |
| `triage.eval.ts`                   | `ticketsDataset()` reads the table, checks the rows with `casesFromRows`, and names the dataset `tickets-r<revision>`. `triageEval(client, config, dataset)`: 3 trials, `earlyStop: false`, `exact` on the category. |
| `triage.eval.test.ts`              | The gate on `production`.                                                                                                                                                                                            |
| `triage.studio.ts`                 | The studio file. `triage.studio.test.ts` tests its functions on a copy of `db.json`: a stale save is refused, and a save round-trips.                                                                                |
| `promote.ts`, `scripts/promote.ts` | Both configs, then `evalmany compare`.                                                                                                                                                                               |
| `promote.test.ts`                  | The recorded decision, the text of the decision, `withoutStacks`, and an `evalmany` process that does not run to the end.                                                                                            |
| `openrouter.ts`                    | The OpenRouter client: replay, live, or record. One cassette for every config.                                                                                                                                       |
| `cassette.json`, `history/`        | The latest recording, and each run with its `config`.                                                                                                                                                                |
