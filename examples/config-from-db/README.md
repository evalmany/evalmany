# Example: config from a database

Gate a model config that lives outside the repository: `trialkit compare` blocks a bad candidate before it goes live. The app owns its config and tickets, and trialkit stores neither. It records the config of each run, and [the studio](#the-studio) edits the candidate through the functions of this app.

`db.json` stands in for the product database. Its table `configs` has a row for each named config. The app reads `production`. `candidate` is the edit someone wants to ship. The two rows match in the model, the first prompt and the response schema, and differ here:

| Field          | `production`                                                                        | `candidate`                                                                    |
| -------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `effort`       | `medium`                                                                            | `low`                                                                          |
| `systemPrompt` | The four categories, and this rule: the first of billing, account, bug, other wins. | The four categories, and a shorter rule: the first problem in the ticket wins. |

Its table `tickets` holds the 7 cases of the eval (`id`, `input`, `expected`, `tags`) and a `revision` that each save raises. The tag of a ticket is its kind. `trialkit compare` shows a pass rate for each tag, and its gate fails when a case tagged `regression` goes from pass to fail.

Run these in this directory. Node.js 22.23.4 or later. In PowerShell, set the key first: `$env:OPENROUTER_API_KEY = 'sk-or-...'`.

| Command                                    | What it does                                                                                                                        | Cost                                     |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `pnpm test`                                | Replay `cassette.json`. The gate on `production`, the unit tests, and the recorded promotion check. No network and no key.          | Nothing                                  |
| `pnpm promote candidate`                   | Replay on `production` and on `candidate`, then `trialkit compare`. Exit code 0: promote (the script prints the update). 1: do not. | Nothing                                  |
| `pnpm promote candidate --live`            | The real model. Use it after you edit a row: a replay knows only the recorded configs. A new sample can differ from the recording.  | About 0.07 cent                          |
| `OPENROUTER_API_KEY=sk-or-... pnpm record` | Live run. Replaces `cassette.json` and adds one run of each config to `history/`.                                                   | About 0.07 cent                          |
| `OPENROUTER_API_KEY=sk-or-... pnpm studio` | Serve the studio for the row `candidate` and the table `tickets`. See [The studio](#the-studio).                                    | About 0.04 cent per run (no SDK retries) |
| `pnpm report`                              | `trialkit report history --by config,configName`. `--format markdown` prints a table.                                               | Nothing                                  |

## The promotion check

This excerpt compares the committed recordings. It exits 1, so the promotion script keeps `production`.

```text
$ trialkit compare history history --by config --base-config sha256:e45aace9b6d9 --head-config sha256:3224dc6fbb33 --fail-on-regression
trialkit compare
================

Total coverage: 7 of 7 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

- ticket-category: 7 of 7 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

1 eval compared; 1 series failed the gate: quality regression. Runs are paired by eval name. A change is head minus base, in percentage points (pp), with its 95% interval.

ticket-category
---------------

Coverage: 7 of 7 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

Gate failed: quality regression. 2 cases tagged regression changed from pass to fail (crash-and-charge, feature-and-login).

- Base: run e81bb33f-e10b-45ed-b49e-3da2bb2d39c5, started 2026-11-02 05:03 UTC, the latest completed of 2 runs
- Head: run f6552169-59ac-4fa4-ba1b-5d2e6f4b6c04, started 2026-11-02 05:03 UTC, the latest completed of 2 runs
- Config that differs: effort: medium → low · systemPrompt: sha256:70d45ff02609… → sha256:5765b13da035…
- Labels that differ: configName production → candidate

2 cases changed outcome (outcome, passed / counted trials), gate failures first:

Case               Base        Head        Kind
-----------------  ----------  ----------  ----------------------
crash-and-charge   pass (3/3)  fail (0/3)  regression (p = 0.050)
feature-and-login  pass (2/3)  fail (0/3)  regression (p = 0.200)

p: the one-sided Fisher exact test of the passed and counted trials of the case, base against head, which needs fixed trials in both runs. It is the chance of a fall at least this large if the case did not change.

…
trialkit: gate failed in 1 eval: quality regression:
- ticket-category: quality regression; 2 cases tagged regression changed from pass to fail (crash-and-charge, feature-and-login)
```

`…` cuts the rate tables. The paired mean falls by 23.8 pp, but its interval is -50.3 to +13.3 pp, so only the tagged cases fail the gate. A recording keeps its runs in `history/`; other modes use a temporary folder. On `history/`, the command above gives the same decision as replaying the promotion check.

```sh
trialkit compare history history --by config --base-config sha256:e45aace9b6d9 --head-config sha256:3224dc6fbb33 --fail-on-regression
```

- `triage.eval.test.ts` runs the row `production`, the row that the app reads: a failing case fails the test. An edited row, prompt, ticket, or `src/classify.ts` is a new request: replay answers 404, and the trial ends in `error`. The label `configName` is the row, and `model` is `replay:<model>` on a replay.
- `--by config` pairs the two runs. `--base-config` and `--head-config` take a hash (full, or the digits a report shows) or `field=value`, for example `effort=low`. A config difference is the change under test, so it stays comparable. [The regression rule](../../packages/cli/README.md#the-regression-rule) defines the gate. The script exits with the code of `trialkit compare`, or with 2 for a bad argument or a `trialkit` call that cannot run (no verdict). It prints the update when the candidate passes, and never writes the database: the deploy step applies it.
- A file in the pull request, an MLflow alias, or a gateway route can take the place of the database: pass the active config as `config` and compare it with the candidate. See [Gate a config change](../../docs/guide.md#gate-a-config-change).

## The studio

`pnpm studio` serves a page that edits the row `candidate` and the table `tickets`, runs the eval on your changes, and compares them with the saved row. The studio is alpha: its [package README](../../packages/studio/README.md) has the options and the limits. [`triage.studio.ts`](triage.studio.ts) connects the page to `src/db.ts`:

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

- Open the address that `pnpm studio` prints. A full run makes 21 SDK calls: 3 trials for each of 7 tickets. The SDK can send more than 21 provider requests if it retries. The page estimates saved trial attempts, not provider requests. Runs go to `eval-studio/`, which Git ignores.
- A save writes `db.json`, refuses a stale write (the row or the table changed since the page loaded it), and never writes `production`. The stand-in checks and writes in one synchronous step; a real database needs one transaction (or an `UPDATE … WHERE revision = ?`). After a save, `pnpm test` fails until you [record again](#record-again). `git checkout db.json` undoes the save.
- The studio does not promote. After a save, `pnpm promote candidate --live` runs both configs, and `trialkit compare` decides.

## The result

<!-- report:start config-from-db -->

<!-- Written by pnpm docs:reports from examples/config-from-db/history. Do not edit it: change the history. -->

The output of `trialkit report examples/config-from-db/history --by config,configName --format markdown`, without its `Source JSONL` lines:

### trialkit report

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

A changed row of `db.json` (a config or a ticket), prompt, or `src/classify.ts` gets `404 No recording matches POST …`, and `pnpm test` fails with cases in `error`.

1. Run `pnpm record` with `OPENROUTER_API_KEY` set. It replaces `cassette.json` and adds one run of each config to `history/`. Record twice, as here: `history/` then holds two runs of each config, and the cassette holds the second. When the tickets or the check changed, delete `history/` first. `withoutStacks` in `promote.ts` drops error stacks: `pnpm check:docs` fails for a history that names a folder of the recording machine.
2. At the repository root, run `pnpm format` (`writeCassette` wraps short arrays; the formatter puts them on one line) and, after `pnpm build`, `pnpm docs:reports` (it rewrites the report above).
3. Read the diff, update the numbers in this file, and commit. Do not edit the cassette. `promote.test.ts` expects the recorded decision, a candidate that does not pass. When you change the candidate so that it passes, record again and update that test and the numbers here.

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
| `promote.ts`, `scripts/promote.ts` | Both configs, then `trialkit compare`.                                                                                                                                                                               |
| `promote.test.ts`                  | The recorded decision, the text of the decision, `withoutStacks`, and a `trialkit` process that does not run to the end.                                                                                             |
| `openrouter.ts`                    | The OpenRouter client: replay, live, or record. One cassette for every config.                                                                                                                                       |
| `cassette.json`, `history/`        | The latest recording, and each run with its `config`.                                                                                                                                                                |
