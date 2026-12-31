# evalmany

Turn recorded eval runs into reports, explain a case, or gate a pull request on changes between runs.

## Install

Requires Node.js 22.23.4 or later. The CLI is ESM; you do not need TypeScript.

```sh
npm install --save-dev evalmany @evalmany/core
```

If the project has no `package.json`, run `npm init -y` in it first. Check that `npm prefix` prints the project folder, not a parent. For Python projects, use the [Python CLI](https://github.com/evalmany/evalmany/blob/main/python/cli/README.md) without Node.js.

## Example

Save this as `record.mjs`. It records one case in `eval-results/` without a model, key, or network call.

```ts
import { runEval } from '@evalmany/core';
import { jsonlFile } from '@evalmany/core/node';

await runEval(
  {
    name: 'uppercase',
    dataset: { cases: [{ id: 'one', input: 'hello', expected: 'HELLO', tags: ['regression'] }] },
    task: (input) => input.toUpperCase(),
    scorers: [
      {
        name: 'exact',
        version: '1',
        score: ({ evalCase, output }) => {
          const pass = output === evalCase.expected;
          return { value: Number(pass), pass };
        },
      },
    ],
  },
  { reporters: [jsonlFile({ dir: 'eval-results' })], labels: { model: 'fake:uppercase' } },
);
```

```sh
node record.mjs
npx evalmany report eval-results
```

Open `evalmany-report.html` in a browser. Give each model its own `model` label so `compare` can pair the right runs. To record settings under test, add a [run config](https://github.com/evalmany/evalmany/blob/main/packages/core/README.md#the-config-of-a-run).

## Commands

| Command                                                     | Use                                        |
| ----------------------------------------------------------- | ------------------------------------------ |
| [`report <paths...>`](#report)                              | Inspect results over time.                 |
| [`why <case> [paths...]`](#why)                             | Explain a case's latest recorded result.   |
| [`compare <base> <head>`](#compare)                         | Compare histories and gate regressions.    |
| [`init`](#init)                                             | Add an example eval and a PR workflow.     |
| [`doctor`](#doctor)                                         | Diagnose the project setup.                |
| [`cases from-traces <paths...>`](#cases-from-trace-exports) | Draft cases from trace exports.            |
| [`cases generate <paths...>`](#generate-case-drafts)        | Draft cases from source text with a model. |

Run `npx evalmany --version` for the version. Use `-h` or `--help` for usage. For run histories, pass files or folders; the CLI finds `.jsonl` files recursively in folders. Names use [natural display order](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#display-order).

| Exit | Meaning                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------ |
| `0`  | Success. A successful comparison does not rule out a small regression.                           |
| `1`  | Failed gate or check, conflict, no results, or operational error.                                |
| `2`  | Usage error, missing report input, unsafe output path, ambiguous selector, or computation limit. |

## Report

Use `--open` to open the HTML report after writing it. Under **Needs attention**, follow links to unsuccessful evals, interrupted runs, or case and set-check evidence. HTML shows per-run trials and recorded judge metadata, including prompt and settings hashes. An overridden prompt adds `override` to the template label, followed by its short prompt hash if recorded. Markdown includes recorded trace and log evidence; JSON contains summaries.

| Option              | Default                                           | Meaning                                                                                                                  |
| ------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `--by <names>`      | `model,prompt`                                    | Series by comma-separated labels, `config` (hash), or `config.<path>` (object field). `--by=` makes one series per eval. |
| `--mark <labels>`   | `prompt` if absent from `--by`; otherwise none    | Mark changes to these comma-separated labels. `--mark=` marks none.                                                      |
| `--eval <name>`     | All                                               | Keep one eval.                                                                                                           |
| `--since <date>`    | No limit                                          | Keep runs starting on or after an ISO date (UTC) or date-time with `Z` or an offset.                                     |
| `--last <n>`        | No limit                                          | Keep the latest `n` runs per series after `--since`. Use a positive safe integer.                                        |
| `--k <list>`        | Off                                               | Comma-separated positive integers for pass@k and pass^k of the latest completed run.                                     |
| `--format <format>` | `html`                                            | `html`, `markdown`, or `json`.                                                                                           |
| `--out <file>`      | `evalmany-report.html` for HTML; stdout otherwise | Write to a separate file, or `-` for stdout.                                                                             |
| `--open`            | Off                                               | Open the written HTML file. Requires HTML file output.                                                                   |
| `--tags <prefix>`   | Off                                               | Use a tag table instead of a history.                                                                                    |

- **Tags:** `--tags` groups cases of the latest completed run of each series by case-sensitive tag prefix. For `rt:` tags, the fail rate is the attack success rate. Format defaults to `text`; `markdown` and `json` also work. Output defaults to stdout. `--mark`, `--k`, `--open`, and HTML are incompatible. See the [tag report contract](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#tag-report).
- **Evidence:** Incomplete runs appear outside trends. Unknown usage is not zero. Known input changes are not outcome flips. See [report rules](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#shared-rules) and [pass@k and pass^k](https://github.com/evalmany/evalmany/blob/main/spec/usage-and-rates.md#passk-and-passk), including when estimates are unavailable.
- **Output:** The [path rules](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#output-paths) protect inputs, including links and paths on Windows. HTML is capped at 10 MiB (300-character previews, 4 KiB per value, 256 KiB of trace and log output per trial). Markdown is capped at 64 KiB. See [report limits](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#markdown-report-limits). Redact sensitive data before recording; collapsing an HTML value does not redact it.

### Pairwise verdicts

The report shows candidate, baseline, and tie counts and rates for `preference@` scorers in the latest completed run. Compare shows the order-flip rate change for shared cases (`change.orderFlipRate` in JSON). It does not gate. See the [pairwise rules and interval limits](https://github.com/evalmany/evalmany/blob/main/spec/usage-and-rates.md#pairwise-verdicts).

## Why

`npx evalmany why one` explains the example case. It shows the verdict rule, trials, score and judge reasons, errors, and attachment names, not attachment values.

| Option              | Default                  | Meaning                 |
| ------------------- | ------------------------ | ----------------------- |
| `[paths...]`        | `eval-results`           | Input files or folders. |
| `--eval <name>`     | All                      | Search one eval.        |
| `--run <id>`        | Latest run with the case | Search one run.         |
| `--format <format>` | `text`                   | `text` or `json`.       |

An unknown id exits `1` with suggestions. If another eval has the same case id, text lists it and suggests `--eval`. Text prints a POSIX shell rerun command when the recorded selectors are sufficient. Run it from the original working directory. See the [rerun rules and Vitest limits](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#rerun-command).

## Compare

Base and head must select distinct run IDs. You can pass the same history twice and [select different runs by config](https://github.com/evalmany/evalmany/blob/main/docs/guide.md#gate-a-config-change). The CLI pairs the latest completed base run with the newest head run per eval and series. It compares shared verdict cases with matching inputs (or no recorded input hash). An incomplete newest head does not fall back to an older run.

```sh
npx evalmany compare base-results eval-results --fail-on-regression
```

To try this with the example, move its first `eval-results/` to `base-results/`, then rerun the recording script.

| Option                      | Default      | Meaning                                                                                                                 |
| --------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `--by <names>`              | `model`      | Pair by comma-separated labels, `config`, or `config.<path>`. `--by=` pairs by eval alone.                              |
| `--base-config <match>`     | All          | Repeatable base selector: a `sha256:` hash prefix or `<field>=<value>`.                                                 |
| `--head-config <match>`     | All          | Same selector for head.                                                                                                 |
| `--eval <name>`             | All          | Keep one eval.                                                                                                          |
| `--k <list>`                | Off          | Compare pass@k and pass^k on eligible cases; does not gate.                                                             |
| `--format <format>`         | `text`       | `text`, `markdown`, or `json`.                                                                                          |
| `--out <file>`              | stdout       | Write to a [separate file](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#output-paths), or `-` for stdout. |
| `--fail-on-regression`      | Off          | Exit `1` on quality, errors, coverage, or cost failures.                                                                |
| `--gate-flips <tags>`       | `regression` | Repeatable, comma-separated tags. A matching tag in either run covers the case. `all` and `none` stand alone.           |
| `--no-gate-rate`            | Off          | Disable the paired rate condition, not coverage.                                                                        |
| `--min-coverage <fraction>` | `0.8`        | Minimum comparable baseline fraction per series, in `(0, 1]`.                                                           |
| `--allow-dataset-change`    | Off          | Accept intended input changes and removals, not lost verdicts.                                                          |
| `--max-cost <usd>`          | Off          | Gate on the latest completed head run's cost. Give a finite non-negative limit. Unknown cost fails.                     |
| `--allow-missing-base`      | Off          | Allow an absent path, empty history, or eval never seen in base; write a notice.                                        |
| `--allow-removed <eval>`    | Off          | Repeatable; allow removal of an eval that has no head runs.                                                             |

- **Selection:** When several completed runs have no value for any `--by` name, add labels or use `--by=`. Selectors parse values as JSON when possible. All must match on their side; when either selector is set, pairing omits whole `config`, not `config.<path>`.
- **Evidence:** Changed inputs, uncounted cases, and unpaired series stay separate from comparable rates. See [tag rates](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#shared-rules), [judge differences](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#judge-differences), [sampled runs](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#compare-sampled-runs), and [count limits](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#count-safety).

### The regression rule

Read coverage before rates.

A covered baseline verdict fails coverage if head omits the case or records `skip`, `xfail`, or `xpass` with no known input change. This applies even when the series meets `--min-coverage`.

The gate separates four reasons for failure:

| Category           | Fails when                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Quality regression | A covered case or a set check flips `pass → fail`, or the paired case-mean 95% interval is wholly below zero.                                     |
| Errors             | A head case or set check ends in `error`, including added cases and cases that already errored in base. The report uses the recorded error class. |
| Coverage           | The series loses required verdicts, has insufficient coverage, uses a stopped baseline, or lacks complete head or fixed-trial evidence.           |
| Cost               | The latest completed head run exceeds `--max-cost` or its cost is unknown. This applies even without `--fail-on-regression`.                      |

- **Small suites:** The paired rate condition cannot fail with one or two compared cases. Tag a case with `regression` to gate a pass-to-fail flip, or use `--gate-flips all` for all comparable cases. A case that already failed in base is not a flip. To block a PR on failing head tests, make the runner's test job a separate required status check. [Early stop and short fixed-trial samples](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#paired-case-interval) affect intervals differently. Fisher p-values do not gate.
- **Review exceptions:** Use [dataset changes](https://github.com/evalmany/evalmany/blob/main/docs/guide.md#dataset-changes) for deliberate edits. Neither dataset-change nor missing-base flags waive a stopped baseline. The [comparison contract](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#comparison-gate) defines exceptions, including when no series compares.
- **Exit behavior:** A failed gate writes the comparison before exiting `1`. So does a comparison with no comparable cases, even without `--fail-on-regression`, unless `--allow-missing-base` accepted a missing baseline or all selected series are removals allowed by `--allow-removed`. Unusable required files or a selected run with a run-level error fail before writing a comparison. `--fail-on-regression` checks files on both sides; `--max-cost` alone checks head files. See [input preparation](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#input-preparation) and [error evidence](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#failure-categories-and-error-evidence).
- **Missing evidence:** A gate refuses an empty head file, an unreadable head tail, or a compared run whose summary does not match its case or set-check records. Fix or rerun the affected input; remove an empty file if it is not needed. Informational reports still open.

## Init

`npx evalmany init --yes --dry-run` previews an example eval, npm scripts, an `eval-results/` ignore rule, and a GitHub PR workflow. Omit `--dry-run` to write files. The default fake model runs offline after dependencies are installed.

| Option                    | Default                 | Meaning                                                                                                                                                                                                                                                                                                                                       |
| ------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dir <path>`            | Current folder          | Project to initialize.                                                                                                                                                                                                                                                                                                                        |
| `--runner <name>`         | Detected, else `vitest` | `vitest`, `jest`, or `node-test`. `pytest` directs you to the [Python CLI](https://github.com/evalmany/evalmany/blob/main/python/cli/README.md#init) and exits `2`. Detection checks runner dependencies, configs and `node --test` scripts, then declared `@evalmany` runner adapters. If several match at the same step, choose `--runner`. |
| `--model <name>`          | `fake`                  | `fake`, `openai`, or `ai-sdk`.                                                                                                                                                                                                                                                                                                                |
| `--replay`, `--no-replay` | Replay                  | Control replay for a real model.                                                                                                                                                                                                                                                                                                              |
| `--pm <name>`             | Detected, else `npm`    | `npm`, `pnpm`, `yarn`, or `bun`.                                                                                                                                                                                                                                                                                                              |
| `--ci <name>`             | `github`                | `github` or `none`.                                                                                                                                                                                                                                                                                                                           |
| `--install`               | Off                     | Run the dependency install command that init prints.                                                                                                                                                                                                                                                                                          |
| `--dry-run`               | Off                     | Show the plan and one diff hunk per changed file, with up to three context lines on each side. Write and install nothing.                                                                                                                                                                                                                     |
| `--force`                 | Off                     | Replace eligible conflicts. An example eval that exists is kept.                                                                                                                                                                                                                                                                              |
| `--yes`                   | Off                     | Skip interactive questions.                                                                                                                                                                                                                                                                                                                   |

- **Run:** With npm, run `npm run eval` and `npm run eval:report` after installing dependencies. Init refuses unsupported runner ranges before writing files, even if the runner is not installed. See the [init contract](https://github.com/evalmany/evalmany/blob/main/spec/init.md) for runner selection and conflicts.
- **Jest:** Init writes JavaScript examples as `.js` for default test discovery and leaves existing `.cjs` and `.mjs` examples in place. In CommonJS projects, `--model ai-sdk` uses AI SDK 6.
- **Replay:** A real model replays offline, even with a key. Set `OPENROUTER_API_KEY` for `openai` or `AI_GATEWAY_API_KEY` for `ai-sdk`. Use `EVALMANY_RECORD=auto` to add missing replies (only misses can cost money) or `EVALMANY_RECORD=1` to refresh requests in this run (every call can cost money on every rerun). See [recording modes](https://github.com/evalmany/evalmany/blob/main/packages/replay/README.md#recording-modes). Without replay, every run calls the provider and init writes no workflow for a real model.
- **PRs:** Use a published release to run the workflow unchanged. Keep saved histories outside `eval-results/` and ordinary tests outside the eval selection. The [workflow contract](https://github.com/evalmany/evalmany/blob/main/spec/init.md#content) defines runner report requirements, including node:test TAP, and explains **Replay failed — comparison is diagnostic.** and **Not compared**.

Keep `evals/` out of your TypeScript build configuration so it does not change where `tsc` writes your app.

## Doctor

`npx evalmany doctor` checks the runtime, dependencies, adapter, results, Git ignore rule, and generated workflow without writing files or using the network. It gives a fix for `warn` or `fail`; a `fail` exits `1`. See the [check conditions](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#doctor).

| Option              | Default        | Meaning                                                                     |
| ------------------- | -------------- | --------------------------------------------------------------------------- |
| `--dir <path>`      | Current folder | Project to check.                                                           |
| `--cassettes <dir>` | None           | Validate `.json` cassettes in the folder tree; requires `@evalmany/replay`. |
| `--format <format>` | `text`         | `text` or `json` (`{status, checks}`).                                      |

## Cases from trace exports

Install `@evalmany/cases` (and `yaml` for YAML). Supply OTLP/JSON, Phoenix, or Langfuse exports. For traces that are safe to keep unchanged:

```sh
npx evalmany cases from-traces traces/ --out draft.jsonl --no-redact --error
```

For production data, use `--redact` with a module whose default function redacts trace content, including skipped trace IDs and reasons. Review the new case file and `<name>.evidence.jsonl` before committing. Observed outputs are evidence, not expected answers. See the [trace contract](https://github.com/evalmany/evalmany/blob/main/spec/traces.md) for the callback fields and limits.

| Option                              | Default              | Meaning                                                                  |
| ----------------------------------- | -------------------- | ------------------------------------------------------------------------ |
| `--out <file>`                      | Required             | New `.jsonl`, `.yaml`, or `.yml` file.                                   |
| `--redact <module>` / `--no-redact` | Exactly one required | Redact with the module, or keep the trace data unchanged.                |
| `--error`                           | Off                  | Require an error span.                                                   |
| `--attribute <key=value>`           | None                 | Repeatable; require an attribute. Parse the value as JSON when possible. |
| `--score-below <name=num>`          | None                 | Repeatable; require a score below a finite threshold.                    |
| `--input <attribute>`               | `input.value`        | Attribute to use as case input.                                          |
| `--output <attribute>`              | `output.value`       | Attribute to keep as output evidence.                                    |
| `--existing <file>`                 | None                 | Skip inputs already in this case file.                                   |
| `--limit <n>`                       | `50`                 | Maximum new cases, newest first.                                         |

All filters must match. See the [command contract](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#cases-from-trace-exports) for exits and output rules.

## Generate case drafts

Install `@evalmany/cases` and `@evalmany/judge` (and `yaml` for YAML). Give `cases generate` UTF-8 files, or folders whose direct `.md` and `.txt` files supply the text. The command sends the text to an OpenAI-compatible endpoint and can incur charges. Review generated references before use; they are not ground truth.

| Option                              | Default              | Meaning                                                                                              |
| ----------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------- |
| `--base-url <url>`                  | Required             | Complete provider API base URL, including any version path, for example `https://api.openai.com/v1`. |
| `--model <id>`                      | Required             | Model ID at that endpoint.                                                                           |
| `--api-key-env <name>`              | `OPENAI_API_KEY`     | Variable holding the key. An unset or blank value exits `2`.                                         |
| `--out <file>`                      | Required             | New `.jsonl`, `.yaml`, or `.yml` file in an existing folder.                                         |
| `--redact <module>` / `--no-redact` | Exactly one required | Default function mapping text to non-blank text, or send text unchanged.                             |
| `--count <n>`                       | `5`                  | Number of candidates, from `1` to `100`.                                                             |
| `--existing <file>`                 | None                 | Skip inputs already in this case file.                                                               |

For OpenRouter, use `https://openrouter.ai/api/v1` and `--api-key-env OPENROUTER_API_KEY`. See the [command contract](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#generate-case-drafts) for allowed URLs, key handling, and file rules.

## Library API

| Export                                    | Use                                                                                                                                                                                                                                                                   |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readHistory(paths)`                      | Read run summaries and return `{ runs, warnings, files }`.                                                                                                                                                                                                            |
| `readComparisonHistory(paths)`            | Read histories for a gate. Rejects malformed sample or case evidence.                                                                                                                                                                                                 |
| `readTrials(runs, onWarning?)`            | Load task attachments, spans, and logs for `{ runId, file }` entries. Omit `onWarning` to ignore log warnings.                                                                                                                                                        |
| `summarizeHistory(runs, options?)`        | Build the report model. `by` defaults to `['model', 'prompt']`; `mark` defaults to `['prompt']` if `by` omits `'prompt'`, otherwise `[]`. See [Report](#report) for `evalName`, `since` (a `Date`), `last`, and `k`.                                                  |
| `renderReport(summary, format?, trials?)` | Render `html` (default) or `markdown`. Omit `trials` for no trial evidence.                                                                                                                                                                                           |
| `compareRuns(base, head, options?)`       | Build a comparison from complete histories. `by` defaults to `['model']`, `gateFlips` to `['regression']`, and `gateRate` to `true`. See [Compare](#compare) for `minCoverage`, `allowDatasetChange`, `maxCost`, `k`, `allowRemoved`, `baseConfig`, and `headConfig`. |
| `renderComparison(comparison, format?)`   | Render `text` (default) or `markdown`. Serialize the models as JSON yourself.                                                                                                                                                                                         |

- `readComparisonHistory` can return `unreadTail` on files and `missingEvidence` on runs. `readHistory` does not return these fields. For a gate, reject required files with status `unreadable` or `unusable`, head files with `empty` status or `unreadTail`, and compared runs with `missingEvidence`. Pass complete histories to `compareRuns` and filter with `baseConfig` and `headConfig`; otherwise `allowRemoved` cannot see runs that you filtered out. See [gate preparation](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#input-preparation).
- Invalid option keys are rejected. [Count sums](https://github.com/evalmany/evalmany/blob/main/spec/cli.md#count-safety) over `2^53 - 1` throw `UnsafeCount`. For histories you build yourself, align `metricCaseIds` with the metric samples or no delta is computed for those samples.
- The [API declarations](https://github.com/evalmany/evalmany/blob/main/api/npm/evalmany.txt) define the exported types: `CaseFlip`, `CompareOptions`, `Comparison`, `EvalComparison`, `GateRule`, `History`, `HistoryRun`, `HistorySummary`, `PassRateChanges`, `RateEstimate`, `SummaryOptions`, `TrialRecord`, and `TrialRecordsByRun`.
