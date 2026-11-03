# Example: config from a database

Gate a config that lives outside the code. The model, the effort, the prompts and the response schema of an LLM step often sit in a database that a person edits in an admin screen. Such an edit goes live without a pull request, so no test runs. trialkit never stores or edits a config. It records which config each run used, and `trialkit compare` can fail a change to a config before it goes live.

`db.json` stands in for the product database. Its rows are `production`, which the app uses, and `candidate`, a change that someone wants to make. They differ in `effort` and `systemPrompt`; the model, the first prompt and the response schema are the same.

| Field          | `production`                                                                                                                                     | `candidate`                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `effort`       | `medium`                                                                                                                                         | `low`                                                                                                         |
| `systemPrompt` | The four categories, and a rule for a ticket with two problems, or one that fits two categories: the first of billing, account, bug, other wins. | The four categories, and a shorter rule for a ticket with two problems: the first problem in the ticket wins. |

The candidate lowers the effort to save tokens, and it states the rule in fewer words. The new words read like the old ones, but they pick the first problem in the ticket, not the first category in the list. I wrote the candidate so that the gate has something to catch.

| File                               | What it is                                                                                                                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `db.json`, `src/db.ts`             | The database, and the only code that reads it: `readConfig(name)`.                                                                                                                   |
| `src/classify.ts`                  | The app: one model call. It builds the whole request from a config and the ticket: the model, `reasoning_effort`, the system prompt, the first user message and the response schema. |
| `tickets.ts`, `triage.eval.ts`     | The eval of one config, `triageEval(client, config)`: the tickets, 3 trials each, and an exact check of the category. The config is the only thing that differs between two calls.   |
| `triage.eval.test.ts`              | The gate on `production`: `evalSuite` runs the eval on the row that the app reads now. It runs in `pnpm test`, on a recording.                                                       |
| `promote.ts`, `scripts/promote.ts` | The promotion check: the same eval on `production` and on a candidate, and then `trialkit compare`.                                                                                  |
| `openrouter.ts`                    | The OpenAI client for [OpenRouter](https://openrouter.ai), and where its HTTP calls go: to the network or to the cassette.                                                           |
| `cassette.json`, `history/`        | The replies of the model in the latest recording, and the JSON Lines record of each run, with its `config`.                                                                          |

## Run it

| Command                                    | What it does                                                                                                                                                          | Cost           |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `pnpm test`                                | Replay: `cassette.json` answers. The gate on `production`, the unit tests and the recorded promotion check. No network and no key.                                    | Nothing        |
| `pnpm promote candidate`                   | Replay: the same eval on `production` and on `candidate`, then `trialkit compare`. The exit code is the decision: 0 promotes, 1 does not.                             | Nothing        |
| `pnpm promote candidate --live`            | Live: the real model answers. Use it after you edit a row of `db.json`, because a replay knows only the recorded configs. A new sample can differ from the recording. | About 0.1 cent |
| `OPENROUTER_API_KEY=sk-or-... pnpm record` | Record: a live run that replaces `cassette.json` and adds one run of each config to `history/`.                                                                       | About 0.1 cent |
| `pnpm report`                              | `trialkit report history --by config,configName` writes `trialkit-report.html`. `pnpm report --format markdown` prints a table.                                       | Nothing        |

In PowerShell, set the variable first: `$env:OPENROUTER_API_KEY = 'sk-or-...'`. The script runs TypeScript directly, so it needs Node.js 22.18 or later. The test needs 22.12 or later.

## The gate on production

`triage.eval.test.ts` reads the row `production`, as the app does, and runs the eval on it:

```ts
const production = readConfig(PRODUCTION);
evalSuite(
  triageEval(clientFor('replay'), production),
  runOptions('replay', PRODUCTION, production),
);
```

`runOptions` gives the run its `config` and its labels. The run records the config as it is, with its `sha256:` hash. The label `configName` is the name of the row. The label `model` says `replay:` for a replayed run, so that a report never mixes it with a real run.

A case that fails turns the test red. So does an edit of the row: the request is new, the cassette has no reply for it, the replay answers 404, and the case ends in `error`. Record again (see below).

## The promotion check

`pnpm promote candidate` runs the eval on `production` and then on `candidate`, writes both runs to one history, and asks `trialkit compare` whether the candidate regressed:

```text
$ pnpm promote candidate
ticket-category [model=replay:z-ai/glm-5.3-flash, configName=production]: 7 pass (run f578b95e-b13b-474d-a2a6-24c90a86d85c)
ticket-category [model=replay:z-ai/glm-5.3-flash, configName=candidate]: 5 pass, 2 fail (run 33dcf4a6-57f8-462e-8cec-4086a20d5d39)
  ✗ crash-and-charge  fail  0 of 3 trials passed, needs 2; category: expected "billing", got "bug"
  ✗ feature-and-login  fail  0 of 3 trials passed, needs 2; category: expected "account", got "other"
trialkit compare
================

1 eval compared; 1 with a regression. Runs are paired by eval name. A change is head minus base, in percentage points (pp), with its 95% interval.

ticket-category
---------------

Regression: 2 cases tagged regression changed from pass to fail or error (crash-and-charge, feature-and-login); the trial pass rate changed by -23.8 pp (95% CI -45.6 to -0.6).

- Base: run f578b95e-b13b-474d-a2a6-24c90a86d85c, started 2026-11-02 05:05 UTC
- Head: run 33dcf4a6-57f8-462e-8cec-4086a20d5d39, started 2026-11-02 05:05 UTC
- Config that differs: effort: medium → low · systemPrompt: sha256:70d45ff02609… → sha256:5765b13da035…
- Labels that differ: configName production → candidate

2 cases changed outcome (outcome, passed / counted trials), regressions first:

Case               Base        Head        Kind
-----------------  ----------  ----------  ----------
crash-and-charge   pass (3/3)  fail (0/3)  regression
feature-and-login  pass (2/3)  fail (0/3)  regression

…
trialkit: regression in 1 eval:
- ticket-category: 2 cases tagged regression changed from pass to fail or error (crash-and-charge, feature-and-login); the trial pass rate changed by -23.8 pp (95% CI -45.6 to -0.6)

Do not promote "candidate": trialkit compare exited with code 1. "production" stays as it is.
```

The run ids change in each run. The tables of pass rates are cut. The script passes the full hashes that the two runs recorded. The history is `history/` in a recording, and a temporary folder in any other mode. This command, with the short hashes that a report shows, gives the same decision on `history/`:

```sh
trialkit compare history history --by config --base-config sha256:e45aace9b6d9 --head-config sha256:3224dc6fbb33 --fail-on-regression
```

Both runs are in one history, so `--base-config` and `--head-config` keep the runs of one side by config: a hash (the full hash, or its first digits as a report shows them) or `field=value`, for example `effort=low`. `--by config` then pairs the two runs by eval name. The output lists what differs in the config. A change of config does not make the runs not comparable, because it is the thing under test. A change of the dataset would.

`--fail-on-regression` makes the exit code the decision: 1 when a case tagged `regression` goes from pass to fail, when a case ends in `error`, or when the interval of the change of the trial pass rate is below 0. The script exits with that code. It never writes to the database. For a candidate that passes, it prints the update that it would make, and your deploy step makes it.

## The result

<!-- report:start config-from-db -->

<!-- Written by pnpm docs:reports from examples/config-from-db/history. Do not edit it: change the history. -->

The output of `trialkit report examples/config-from-db/history --by config,configName --format markdown`:

### trialkit report

1 eval, 4 runs, from 2026-11-02 05:03 to 2026-11-02 05:03 UTC. Series by config · configName.

#### ticket-category

| Series                            | prompt | Runs | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Latest run (UTC) |
| :-------------------------------- | :----- | ---: | ----------------------: | -----------------------: | :---- | -----------: | :--------------- |
| sha256:3224dc6fbb33… · candidate  | -      |    2 |      71.4% (35.9–91.8%) |       71.4% (50.0–86.2%) | `▆▆`  |            0 | 2026-11-02 05:03 |
| sha256:e45aace9b6d9… · production | -      |    2 |    100.0% (64.6–100.0%) |       95.2% (77.3–99.2%) | `██`  |            0 | 2026-11-02 05:03 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

**sha256:3224dc6fbb33… · candidate usage** (series total of completed runs): Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**sha256:3224dc6fbb33… · candidate metric means**: none.

- Run `81fb8293-356d-4f61-bf80-af3a09fb5632`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `f6552169-59ac-4fa4-ba1b-5d2e6f4b6c04`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**sha256:e45aace9b6d9… · production usage** (series total of completed runs): Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**sha256:e45aace9b6d9… · production metric means**: none.

- Run `05b9d3af-aafc-4e90-86c3-c6db4465a9ea`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `e81bb33f-e10b-45ed-b49e-3da2bb2d39c5`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

No flips since the previous completed run of each series.

<!-- report:end -->

`--by config,configName` makes one series for each config and row name: the short hash says which config ran, and the name says which row it came from. Production passed all 7 cases in both recordings. The candidate failed the same cases in both: `crash-and-charge` and `feature-and-login`.

## The same for another store

Read the active config, pass it to the run as `config`, and compare the candidate with production. The same pattern works outside a database:

- **A file in the repository.** Read it as `readConfig` does. The pull request that edits the file is the candidate, and its CI run compares it with the base.
- **An MLflow Prompt Registry alias.** `loadPrompt({ host, name: 'triage', alias: 'production' })` of `@trialkit/report-mlflow` reads an open-source MLflow server, and returns the template, the version and the URI of the version that the alias points to. Pass it as `config`, load the candidate by its `version`, and move the alias when the gate passes.
- **A gateway route.** Read the model and the settings that the route resolves to, pass them with the route name as `config`, and point the route at the candidate when the gate passes.

## Record again

A replay answers only the exact request that was recorded. A change to a row of `db.json`, a prompt, a ticket or `src/classify.ts` makes a new request, and `pnpm test` fails with cases in `error` (`404 No recording matches POST …`). Then:

1. Run `pnpm record` with `OPENROUTER_API_KEY` set. A recording replaces `cassette.json` and adds one run of each config to `history/`. Record twice, as here: both runs of each config are in `history/`, and the cassette holds the second. When the tickets or the check changed, delete `history/` first, so that a report does not mix two evals. The history keeps no stack of an error (`withoutStacks` in `promote.ts`), because a stack lists the folders of your machine. `pnpm check:docs` fails for a history that names one.
2. Run `pnpm format` and `pnpm docs:reports` in the repository root (`pnpm build` first). `saveCassette` writes short arrays on many lines, and the formatter puts them on one line. `docs:reports` writes the report above again.
3. Read the diff, update the numbers in this file, and commit.

A recording is one sample of the model. Do not edit the cassette by hand. `promote.test.ts` expects the recorded decision, a candidate that does not pass: when you change the candidate so that it passes, record again, and update that test and the numbers in this file.
