# trialkit

Report on recorded eval runs, compare two histories, and gate pull requests on regressions. `trialkit report` turns eval JSON Lines files into HTML, Markdown, or JSON. `trialkit compare` pairs a base history with a head history. For outcome rules, see [@trialkit/core outcomes](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#outcomes).

## Install

```sh
npm install --save-dev trialkit @trialkit/core
```

- Requires Node.js 22.23.4 or later (ESM only; TypeScript is not required).
- `@trialkit/core` is required. The `cases` commands need `@trialkit/cases`, and `cases generate` also needs `@trialkit/judge`. The `doctor --cassettes` option needs `@trialkit/replay`.
- Verify installation with `npx trialkit --version` (exits `0`).
- In a folder without `package.json`, run `npm init -y` first and confirm `npm prefix` matches that folder so npm does not install into an unrelated parent project.
- Without a local install, run `npx --package trialkit --package @trialkit/core trialkit report eval-results`.
- Python projects can use the [Python CLI](https://github.com/lzehrung/trialkit/blob/main/python/cli/README.md) without Node.js. It writes the same reports; only `--open` is npm-only.

## Commands

| Command                                      | Purpose                                                                                                                 |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `trialkit init`                              | Create an example eval, scripts, an `eval-results/` ignore rule, and a PR workflow. See [Init](#init).                  |
| `trialkit cases from-traces <paths...>`      | Draft cases from trace exports (requires `@trialkit/cases`). See [Cases from trace exports](#cases-from-trace-exports). |
| `trialkit cases generate <paths...>`         | Draft cases from source documents with a model. See [Generate case drafts](#generate-case-drafts).                      |
| `trialkit doctor`                            | Check the setup and say what to fix. See [Doctor](#doctor).                                                             |
| `trialkit report <paths...>`                 | Summarize how eval results change over time. See [Report](#report).                                                     |
| `trialkit report <paths...> --open`          | Write and open an HTML report.                                                                                          |
| `trialkit report <paths...> --tags <prefix>` | Show the cases of each tag with that prefix in the latest run of each series. See [Report](#report).                    |
| `trialkit why <case> [paths...]`             | Explain one case's last recorded result. See [Why](#why).                                                               |
| `trialkit compare <base> <head>`             | Compare two sets of results and gate pull requests. See [Compare](#compare).                                            |

- Run `trialkit --version` for the version, or `-h` / `--help` on any command for usage.
- The [Python CLI](https://github.com/lzehrung/trialkit/blob/main/python/cli/README.md) also writes HTML, Markdown, and JSON reports and drafts cases from traces. Use this npm CLI to open an HTML report automatically with `--open`.

**Exit codes**

| Code | Meaning                                                                                                                                                     |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Success (for `compare`, comparison written and no active gate failed; does not prove no small regression occurred).                                         |
| `1`  | Gate failed, `doctor` check failed, conflict, nothing to report or compare, or operational error (writes `compare` output before exiting on gate failures). |
| `2`  | Invalid arguments, missing input path, `--out` conflict or verbatim `\\?\` path, ambiguous config hash prefix, or computation/count limit exceeded.         |

## Init

`trialkit init` creates an example eval, portable npm scripts, an `eval-results/` ignore rule, and a GitHub pull-request comparison workflow. The default fake model runs offline without an API key.

```sh
npx trialkit init --yes --install
npm run eval
npm run eval:report
```

- **Package manager and runner setup:**
  - `init` detects your package manager and test runner, then asks questions in interactive terminals unless `--yes` or an explicit flag is passed.
  - It prints the dependency install command; pass `--install` to run it automatically.
  - The workflow forwards runner report options directly with pnpm, Yarn, and Bun; only npm adds a `--` separator.
  - Vitest always gets an ESM eval (`.ts` for TypeScript, `.mjs` otherwise), even in CommonJS projects.
  - For Jest, `init` assumes an existing Jest config handles TypeScript; with no config, it picks a runnable JS extension and explains why. ESM Jest scripts enable Node.js VM modules.

| Option                    | Default                 | Meaning                                                                                                                                                 |
| ------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dir <path>`            | Current folder          | Project to initialize.                                                                                                                                  |
| `--runner <name>`         | Detected, else `vitest` | `vitest`, `jest`, `node-test`, or `pytest`. For pytest, use the [Python CLI](https://github.com/lzehrung/trialkit/blob/main/python/cli/README.md#init). |
| `--model <name>`          | `fake`                  | `fake`, `openai`, or `ai-sdk`.                                                                                                                          |
| `--replay`, `--no-replay` | Replay                  | Record or replay real model calls.                                                                                                                      |
| `--pm <name>`             | Detected, else `npm`    | `npm`, `pnpm`, `yarn`, or `bun`.                                                                                                                        |
| `--ci <name>`             | `github`                | `github` or `none`.                                                                                                                                     |
| `--install`               | Off                     | Install the named development dependencies.                                                                                                             |
| `--dry-run`               | Off                     | Show the file plan and diffs without writing or installing.                                                                                             |
| `--force`                 | Off                     | Replace conflicting generated files or scripts.                                                                                                         |
| `--yes`                   | Off                     | Do not ask questions.                                                                                                                                   |

- **Workflow and replay rules:**
  - The workflow replays the exact head and base commits named in the PR comment (not the merge ref), compares without a key, and posts from a separate job. Use a published release before running it unchanged.
  - Keep historical JSONL outside `eval-results/`. After installation, replay requires that path to be absent or an empty directory (not a link).
  - Keep ordinary tests outside the generated eval selection. Any recorded case or set check ending in `error` blocks the workflow, even alongside a quality failure.
  - Both checkouts' node:test `eval` scripts must create `eval-results/` and put `--test-reporter=tap --test-reporter-destination=eval-results/node-test.tap` before the test paths. The generated script also writes the spec report to stdout.
  - Jest also blocks replay on obsolete snapshot keys or files. Native totals cannot identify every test, and Vitest JSON can omit unhandled errors ([workflow contract](https://github.com/lzehrung/trialkit/blob/main/spec/init.md#content)).
  - `**Replay failed — comparison is diagnostic.**` means results cannot pass a gate; `Not compared` means no comparison is available (including failed downloads). Older reruns do not overwrite the current head comment; download the full artifact if the job summary truncates.
  - Inspect updates with `trialkit init --dry-run` before updating an existing workflow.
- **Real models:**
  - Record the cassette first using `TRIALKIT_RECORD=1` and the provider key (paid): OpenAI uses `OPENROUTER_API_KEY` (editable OpenRouter base URL); AI SDK uses its gateway and `AI_GATEWAY_API_KEY`.
  - Replay requires the cassette; setting a key alone does not trigger live calls. The generated eval closes the recorder after testing so capture/save errors fail the run.
  - A real model with `--no-replay` gets no workflow because pull-request jobs must not hold keys.
  - Follow [Dataset changes](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#dataset-changes) for deliberate input edits or removals, and see [The regression rule](#the-regression-rule) for gate rules.
- **Conflicts and atomic writes:**
  - Nested projects use separate repo-relative workflow paths. `init` updates or removes a generated workflow only if it belongs to this project; remove ambiguous legacy workflows manually.
  - Switching runners across extensions with `--force` retires an unedited generated example; edited examples must be removed manually.
  - When CI is disabled or `--no-replay` removes workflow generation, an existing workflow conflicts; `--force` removes it only if its generated marker and content hash still match (even line-ending changes count as edits).
  - `init` refuses duplicate keys anywhere in `package.json` (including nested objects) and writes nothing; `--force` does not override an ambiguous manifest.
  - `init` checks all destinations before editing, rechecks before each change, and needs hard links to publish new files safely (even with `--force`). Failed writes report paths and unremoved drafts without rolling back or installing.
  - Conflicts, unsupported installed runner versions, or write errors exit `1` without writing on conflict (review with `--dry-run`; fix replaceable conflicts with `--force`); invalid arguments or ambiguous choices exit `2`.

## Cases from trace exports

Install `@trialkit/cases` first (`npm install --save-dev @trialkit/cases`); add `yaml` when writing YAML.

```sh
trialkit cases from-traces traces/ --out evals/draft.jsonl --redact ./redact.mjs --error
```

- **Input and redaction:**
  - Reads OTLP/JSON, Phoenix OTLP pages, and Langfuse Observations rows up to 128 MiB total.
  - Pass `--out <path>` ending in `.yaml`, `.yml`, or `.jsonl`, plus exactly one of `--redact <module>` or `--no-redact` (`--no-redact` retains raw production data).
  - The redaction module exports a default function mapping `TraceContent` (`input`, optional `output`, `spans`, `scores`, `traceId`, `spanId`, `start`, `file`, optional `service`) to redacted `TraceContent`.
  - Redact provenance and score names alongside `input`, `output`, and `spans`. You may omit `service` or remove `scores`; other provenance fields must stay nonblank strings, and `file` must stay a base name.
  - Writes the new case file and `<name>.evidence.jsonl` without overwriting existing files. Outputs are evidence, not expected answers; review both before committing.
- **Filters and exits:**
  - `--attribute key=value` (values parsed as JSON when possible) and `--score-below name=number` are repeatable; all filters, including `--error`, must match.
  - `--input` and `--output` select attribute names (defaults: `input.value` and `output.value`). `--existing` skips inputs already in a case file; `--limit` caps new cases (default: `50`, newest first).
  - Run `trialkit cases from-traces --help` for all options. Reports malformed input, duplicates, and skipped traces; exits `1` when writing zero cases, and `2` for invalid arguments or a missing `@trialkit/cases` peer.

## Generate case drafts

Install `@trialkit/cases` and `@trialkit/judge`, and set `OPENROUTER_API_KEY` in your environment.
With a UTF-8 `handbook.txt` that you can share with the provider, run:

```sh
trialkit cases generate handbook.txt --base-url https://openrouter.ai/api/v1 \
  --model anthropic/claude-haiku-5.5 --api-key-env OPENROUTER_API_KEY --out draft.jsonl --no-redact
```

- For OpenAI, set `OPENAI_API_KEY`, use `--base-url https://api.openai.com/v1 --model gpt-4.1-mini`, and omit `--api-key-env` (default: `OPENAI_API_KEY`). The command can incur provider charges. It exits `2` if the selected key is missing or blank. It hides the key in errors and rejects drafts that contain it.
- Pass UTF-8 files or folders of `.md` and `.txt` files. Use `--redact ./redact.mjs` instead of `--no-redact` to filter text before sending it. The module's default function takes document text and returns non-blank text. Neither redaction option is on by default.
- `--count` defaults to `5` (range: `1` to `100`). Use `--existing <file>` to exclude inputs in a dataset (default: none). `--out` must name a new `.jsonl`, `.yaml` or `.yml` file. For YAML, the command requires `yaml` before it reads the sources. Review generated references before use. See the [command contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#generate-case-drafts) for exit codes and input rules.

## Example

```sh
npx trialkit report eval-history
npx trialkit compare eval-history eval-results --fail-on-regression
```

- Record one JSON Lines file per run with [`jsonlFile`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#node-files), labels, and case tags.
- `report` groups by `model,prompt` by default; `compare` pairs by `model`. Give each run a `model` label, or `compare` cannot pick one run when multiple runs exist and exits `1`.
- Tag critical cases with `regression`: `it(name, { tags: ['regression'] }, body)` (Python: `@eval_case(tags=["regression"])`).
- Pass files or directories, not shell globs. Directories scan recursively for `.jsonl` files.
- Display names sort naturally without locale collation: ASCII digit runs sort numerically (`case-2` before `case-10`), and text/ties sort by UTF-16 code units.

## Record runs

```ts
import { runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { classifyEval } from './classify.eval';

await runEval(classifyEval, {
  reporters: [jsonlFile({ dir: 'eval-results' })],
  labels: { model: 'openrouter:z-ai/glm-5.3-flash', prompt: 'triage@3', commit: 'abc1234' },
  config: { model: 'z-ai/glm-5.3-flash', prompt: 'triage@3' },
});
```

- `labels` are string-valued (`model` and `prompt` are conventions, not requirements).
- `config` is a plain JSON object recorded with its canonical hash for tested settings. See [the config of a run](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#the-config-of-a-run).

## Why

After a local eval, replace `refund` with the case id shown by your runner:

```sh
npx trialkit why refund
```

`why` shows the verdict rule, trial outcomes, score and judge reasons, errors, and attachment names without their payloads. Text includes a POSIX shell rerun command when the recorded selectors can identify the failed or errored tests. Run it from the original working directory. Vitest can still rerun another test with the same full name if that test is unrecorded or if a nested project root lets a shorter path match.

| Option              | Default                        | Meaning                     |
| ------------------- | ------------------------------ | --------------------------- |
| `[paths...]`        | `eval-results`                 | Input files or directories. |
| `--eval <name>`     | All evals                      | Search only this eval.      |
| `--run <id>`        | Latest run containing the case | Search only this run id.    |
| `--format <format>` | `text`                         | `text` or `json`.           |

If the case id does not match, the command exits `1` and suggests nearby ids. See the [local triage contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#local-triage) for the evidence limits and report hints.

## Doctor

When setup is wrong, one command says what to fix:

```sh
npx trialkit doctor
```

```text
ok    runtime    Node.js 22.23.4 (needs >=22.23.4)
ok    packages   4 installed, all 0.1.0
fail  adapter    @trialkit/vitest is not installed
                 fix: install @trialkit/vitest as a dev dependency
warn  results    no eval-results folder here
                 fix: run your evals, for example npm run eval
ok    gitignore  eval-results/ is ignored by git
```

Each check prints `ok`, `warn` or `fail`, and a one-line fix for the last two. The command exits `1` when a check fails, and writes nothing. It uses no network. When a check cannot tell (no Git, a prerelease peer), it prints `warn` with the reason, never `ok`.

| Check              | Looks at                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime`          | Node.js against the `engines` floor of this package.                                                                                                                                  |
| `packages`         | Installed `@trialkit/*` packages share one version, and their peers are installed in range.                                                                                           |
| `adapter`          | The runner that `init` detects (Vitest, Jest or `node:test`) has its `@trialkit/<runner>` adapter.                                                                                    |
| `results`          | `eval-results/` exists and the history reader reads every file.                                                                                                                       |
| `gitignore`        | `git check-ignore` says Git ignores the `eval-results/` folder; `warn` for any other answer.                                                                                          |
| `cassettes`        | With `--cassettes`: every regular `*.json` file under the folder reads as a cassette (requires `@trialkit/replay`); other entries are skipped with a `warn`.                          |
| `node-test-report` | `node:test` projects: `ok` only when the `eval` script is exactly the one `init` writes, which writes the TAP file that the pull-request workflow reads; `warn` for any other script. |
| `workflow`         | A workflow that `init` wrote is what `trialkit init --dry-run` would write now. Other files are not checked.                                                                          |

| Option              | Default        | Meaning                                         |
| ------------------- | -------------- | ----------------------------------------------- |
| `--dir <path>`      | Current folder | The project folder.                             |
| `--cassettes <dir>` | None           | Also read each `*.json` file under this folder. |
| `--format <format>` | `text`         | `text` or `json` (`{status, checks}`).          |

See the [doctor contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#doctor).

## Report

```sh
npx trialkit report eval-results --open
npx trialkit report eval-history --by model --last 30
npx trialkit report eval-history --format markdown --out summary.md
npx trialkit report eval-history --k 1,3
npx trialkit report eval-history --tags rt: --by model
```

`report` groups runs by eval and series. HTML and Markdown share one data model: latest completed run per series, usage totals (hiding all-unknown columns), metric means, flips, and incomplete runs.

In the HTML report, choose a link under **Needs attention** to jump to a failed eval,
an interrupted run, or the evidence for a failed set check or case.

- **Report details and limits:**
  - HTML adds trend charts, a run index, and per-run pages with trial judge metadata (template, model, prompt hash, settings hash; prompt overrides show `<template> · override <12-hex hash>`).
  - Unknown values display as `unknown` (never zero). Incomplete runs appear in tables without entering trends, distributions, or flips.
  - Known input changes stay separate from outcome flips (records without input hashes still match by case ID).
  - Score samples keep raw `name@version` keys (`run.scores[name][version]`) and escape `%` and `@` in labels only to resolve collisions.
  - HTML and Markdown validate selected-run logs and warn on malformed lines, logs, or sequence gaps; JSON reads summaries only.
  - Output caps: HTML is capped at `10 MiB` (`300`-char previews, `4 KiB` per value, `256 KiB` trace/log per trial); Markdown is capped at `64 KiB` (`20` spans and `20` logs per trial); both show at most `20` flips per series (`300`-char reasons) and build rows incrementally within budget ([report limits](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#markdown-report-limits)).
  - Capture is opt-in; redact sensitive data before recording (collapsed HTML values are not redacted).

| Option              | Default                                             | Meaning                                                                                                                                  |
| ------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `--by <names>`      | `model,prompt`                                      | Comma-separated labels, `config`, or `config.<path>` that define a series. `--by=` makes one series per eval.                            |
| `--mark <labels>`   | `prompt` when `--by` omits `prompt`; otherwise none | Comma-separated labels whose changes inside a series are marked. `--mark=` marks none.                                                   |
| `--eval <name>`     | All evals                                           | Keep one eval.                                                                                                                           |
| `--since <date>`    | No limit                                            | Keep runs at or after an ISO 8601 date (UTC) or a date-time with `Z` or an offset, as `2026-11-01T10:00:00Z`.                            |
| `--last <n>`        | No limit                                            | Keep the latest `n` runs per series after `--since`; `n` is an integer at least 1.                                                       |
| `--k <list>`        | Off                                                 | Comma-separated positive integers for pass@k and pass^k of the latest completed run.                                                     |
| `--format <format>` | `html`                                              | `html`, `markdown`, or `json`.                                                                                                           |
| `--out <file>`      | `trialkit-report.html` for HTML; stdout otherwise   | Output file, or `-` for stdout.                                                                                                          |
| `--open`            | Off                                                 | Open the HTML file after writing it. Requires HTML file output.                                                                          |
| `--tags <prefix>`   | Off                                                 | Show, for each tag that starts with the prefix, the cases of the latest completed run of each series, instead of the history. See below. |
| `-h`, `--help`      | —                                                   | Print usage and exit 0.                                                                                                                  |
| `--version`         | —                                                   | Print the version and exit 0.                                                                                                            |

- **`--tags <prefix>`:**
  - Instead of the history, `report` shows the latest completed run of each series, by tag. Each tag that starts with the prefix (case-sensitive) has its cases, its decided cases (`pass` or `fail`), its errors, its pass rate and its fail rate with 95% Wilson intervals, and its trial fail rate when the run has fixed trials (more than one, no early stop). A case with several matching tags counts in each row. For `rt:` tags, the fail rate is the attack success rate.
  - `--format` is `text` (default), `markdown` or `json`, and `--out` defaults to stdout. HTML is not available: the page is a history, and this table describes one run. `--mark`, `--k` and `--open` are refused with `--tags` (exit `2`). `--by`, `--eval`, `--since` and `--last` choose the runs. No case with a matching tag exits `1`. See the [tag report contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#tag-report).
- **`--by`, `--out`, and `--k` rules:**
  - `config` uses the run's `configHash`; `config.<path>` reads object fields only (missing values show `-`; `--by config.` is invalid).
  - Choose a separate `--out` path, such as `eval-results/report.html`. The CLI enforces [output path rules](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#output-paths) before creating files or folders; if path checks fail, fix the path or use `--out -`.
  - For missing inputs or dangling links, paths are compared as exact resolved absolute paths without case folding. On Windows, trailing separators do not distinguish missing names, and you must pass ordinary paths (never `\\?\` verbatim prefixes).
  - With `--k`, `report` shows each estimate's mean over `pass`/`fail` cases with at least `k` counted trials, plus the excluded case count (per-case values appear in Markdown, HTML latest run page, and JSON; no intervals).
  - If `earlyStop` is enabled with `trials > 1` (or the eligible set is empty), estimates report `not computed: earlyStop is enabled with trials > 1; stopping depends on the outcomes` (or why empty).
  - `report` exits `1` for no matching runs or operational errors, and `2` for invalid arguments, missing input paths, or unsafe count sums.

### Pairwise verdicts

For scorers whose version or judge template starts with `preference@`, the latest completed run reports candidate, baseline, and tie counts over recorded trial scores (including scores recorded before a later scorer errors, excluding unknown labels):

- **Win rate:** `(candidate + tie / 2) / trials`.
- **Not-worse rate:** candidate wins and ties among verdicts with `orderConsistent: true` (`null` when none exist). Because the default pass rule accepts order-flip ties, position bias can inflate trial pass rates while lowering this rate.
- **Order-flip rate:** disagreements divided by verdicts with recorded agreement or disagreement. `compare` shows each side's rate and the change in percentage points for shared scored cases. JSON gives that difference as `change.orderFlipRate`, or `null` if either rate is unavailable. It does not gate.
- **Intervals:** win, not-worse, and order-flip rates show approximate 95% case-clustered score intervals. Coverage is not guaranteed for few or correlated cases, and early stop can bias pooled rates.
- **JSON:** exposed in `SeriesSummary.pairwise` and `HistoryRun.pairwise`. See [pairwise verdicts](https://github.com/lzehrung/trialkit/blob/main/spec/usage-and-rates.md#pairwise-verdicts).

## Compare

```sh
npx trialkit compare main-results pr-results
npx trialkit compare main-results pr-results --format markdown --out comparison.md
npx trialkit compare main-results pr-results --by= --fail-on-regression
npx trialkit compare main-results pr-results --k 1,3
```

- Choose a separate `--out` path. The [output path rules](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#output-paths) also protect a missing base allowed by `--allow-missing-base`.
- For each eval and `--by` series, `compare` pairs the latest completed base run with the newest head run. A series with base runs but no completed base fails coverage, as does an incomplete newest head (even if an older head completed).
- Rates compare shared `pass`/`fail` cases with matching input hashes (or missing hashes). Changed inputs, uncounted cases, and unpaired series appear separately (when no case compares, run and outcome evidence still appear without comparable rates).
- **Case changes:** covered `pass → fail` is `regression`; other `pass → fail` is `flipped`; `fail`/`error → pass` is `improvement`; head `error` fails separately under Errors; other transitions are `change`.
- **Per-tag rates:** use comparable cases tagged on both sides (known input changes contribute no tags). JSON keeps empty tag cohorts with unavailable rates; text and Markdown omit them.
- **Warnings vs info:** changes in dataset hash, policy, scorer version, judge template, prompt hash, settings hash, prompt source (`built-in` vs `override`, e.g., `judge <scorer> prompt source: built-in → override`), reply models, or model warn. Config and label changes only inform; long or multiline config text displays as a short hash.
- **Sampled runs:** `compare` uses the recorded case ids for coverage. No flag is required. If both runs dropped cases, their case lists must match. For a small PR sample, use `--fail-on-regression --gate-flips all` to fail on every pass-to-fail flip. See the [sampling gate rules](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#compare-sampled-runs).

| Option                      | Default       | Meaning                                                                                           |
| --------------------------- | ------------- | ------------------------------------------------------------------------------------------------- |
| `--by <names>`              | `model`       | Comma-separated labels, `config`, or `config.<path>` that pair runs. `--by=` pairs by eval alone. |
| `--base-config <match>`     | All base runs | Repeatable base selector: a `sha256:` hash prefix or `<field>=<value>`.                           |
| `--head-config <match>`     | All head runs | Repeatable head selector, with the same syntax.                                                   |
| `--eval <name>`             | All evals     | Keep one eval.                                                                                    |
| `--k <list>`                | Off           | Compare pass@k and pass^k over the same eligible cases; no gate.                                  |
| `--format <format>`         | `text`        | `text`, `markdown`, or `json`.                                                                    |
| `--out <file>`              | stdout        | Output file, or `-` for stdout.                                                                   |
| `--fail-on-regression`      | Off           | Exit 1 when a series fails for quality, errors, coverage or cost.                                 |
| `--gate-flips <tags>`       | `regression`  | Repeatable, comma-separated case tags for the flip gate; `all` and `none` stand alone.            |
| `--no-gate-rate`            | Off           | Disable the paired case-mean rate condition, not coverage.                                        |
| `--min-coverage <fraction>` | `0.8`         | Minimum compared fraction of baseline verdict cases; finite and in `(0, 1]`.                      |
| `--allow-dataset-change`    | Off           | Accept intended changed inputs and removed cases, not lost verdicts or zero comparisons.          |
| `--max-cost <usd>`          | No cost gate  | Finite non-negative USD limit for the latest completed head run; unknown cost fails it.           |
| `--allow-missing-base`      | Off           | Allow an absent base path, empty history or eval never seen in base; write a notice.              |
| `--allow-removed <eval>`    | Off           | Repeat to permit an eval with no head runs to be removed deliberately.                            |
| `-h`, `--help`              | —             | Print usage and exit 0.                                                                           |
| `--version`                 | —             | Print the version and exit 0.                                                                     |

- **Selectors:** `--base-config` and `--head-config` values parse as JSON when valid, otherwise as strings; multiple selectors all apply. When either flag is used, pairing excludes whole `config` (`config.<path>` still pairs); without selectors, both work. Ambiguous hash prefixes and malformed selectors exit `2`.
- **`--k` and pairwise checks:**
  - With `--k`, `compare` evaluates shared `pass`/`fail` cases with at least `k` counted trials on both sides and reports per-case values, means, and percentage-point changes (no interval, no gate).
  - If either policy uses `earlyStop` with `trials > 1`, both sides and changes report `not computed: earlyStop is enabled with trials > 1; stopping depends on the outcomes`.
  - Pairwise comparisons match scorer name and version over shared cases with matching inputs (showing full-run summaries with no change when none match); neither `--k` nor pairwise results affect the gate.
- **File checks and limits:**
  - `--fail-on-regression` checks every discovered file on both sides; `--max-cost` alone checks head files (including `--max-cost 0`).
  - Gate failures write the comparison before exiting `1`; nothing compared also exits `1` unless `--allow-missing-base` or every missing eval is in `--allow-removed`.
  - Preparation failures (missing/incomplete/unmatched base unless allowed, missing/unmatched head, unreadable/unusable required file, identical `runId`, or ambiguous series) exit `1` before output.
  - `--allow-missing-base` never waives a missing head, dangling link, incomplete base, unmatched `--base-config`, unreadable/unusable base with `--fail-on-regression`, or `--max-cost`.
  - Unsafe count sums (`> 2^53 - 1`), Fisher tests over `10,000,000` terms, and `--k` over `1,000,000` product iterations exit `2`.

### The regression rule

Every format leads with baseline coverage (`compared`, `input changed`, `removed`, `added`, `uncounted`), counted over baseline `pass`/`fail` cases (added cases do not raise the denominator). `compare` reports four failure categories separately; only the first is a quality regression:

| Category               | Fails when                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Quality regression** | Case covered by `--gate-flips` flips `pass → fail` (tag on either side), set check flips `pass → fail`, or paired case-mean 95% interval is wholly below `0` (unless `--no-gate-rate` is set).                                                                                                                                                                                            |
| **Errors**             | Any head case or set check ends in `error` (including added cases, changed inputs, and pre-existing base errors). Grouped by recorded `errorClass` (`infrastructure`, `misuse`, or `unclassified`); never inferred from text or counted as a quality regression.                                                                                                                          |
| **Coverage**           | Covered base case or check loses its verdict or is missing; head stops early, is partial, or its newest run is incomplete; selected base has `stoppedBy` (`baseStoppedBy`, even at 100% observed coverage); base has verdicts with no head or comparable case; fixed-trial sample is short; or any series compares fewer than `--min-coverage` (default `0.8`) of baseline verdict cases. |
| **Cost**               | With `--max-cost`, the latest completed head run exceeds the limit or has unknown cost. Applies to head-only series and allowed missing bases, and exits `1` even without `--fail-on-regression`. Cost diagnostics show extra digits when rounding would make operands look equal; the gate is unrounded.                                                                                 |

A selected base or head run with a run-level error is not gate evidence. `compare` exits 1 and names the run and error class, even with `--allow-missing-base`.

- **Gate opt-ins and exceptions:**
  - **`--gate-flips <tags|all|none>`:** selects `pass → fail` flips and lost base verdicts that gate (no noise allowance). Uncovered flips are informational; with fixed trials and full counts on both sides, `pass → fail` flips show a one-sided Fisher exact p-value (`p <= 0.05` marks it unlikely by chance without gating; assumes exchangeable trials).
  - **`--allow-dataset-change`:** accepts intentional input edits and removals when retained baseline cases meet `--min-coverage`, `uncounted` is `0`, and at least one case compares. Output keeps raw coverage and adds `dataset change accepted`; never waives errors, lost verdicts, `baseStoppedBy`, incomplete runs, or nothing compared.
  - **`--allow-removed <eval>`:** permits removing an eval only when it has no runs in unfiltered head history; never waives incomplete runs or zero comparable cases.
  - **`--allow-missing-base`:** permits an absent path, empty history, or eval never seen in base; head-only series stay informational unless they have errors, incomplete coverage, or fail `--max-cost`. With standalone `--max-cost`, also permits a base read with no usable runs.
- **Statistical assumptions and error evidence:**
  - **Paired rate gate:** treats each comparable case as one observation (`head trial rate − base trial rate`) with an approximate 95% Agresti–Min Wald+2 interval generalizing to new cases (`[-1, 1]` for one case; each series tested independently; tag rows require the tag on both sides). Markdown shows only this paired table; text and JSON also keep descriptive pooled rates.
  - **Small suites:** With one or two paired cases, the rate condition cannot fail. Tag must-pass cases with a configured `--gate-flips` tag (`regression` by default), or use `--gate-flips all` for every pass-to-fail flip.
  - **Early stop and short samples:** if either policy enables `earlyStop` with `trials > 1`, the paired interval and Fisher p-values are skipped with no fixed-trial coverage failure. With two fixed-trial policies, a short pair keeps its verdicts, means, and counts, suppresses the overall interval and shared-tag intervals, omits Fisher p-values, and fails coverage (`--no-gate-rate` disables only the paired rate check).
  - **Trial bounds:** With `earlyStop` and more than one trial, `report` keeps the trial counts and rate but omits Wilson bounds. `compare` JSON omits trial bounds on both sides when either policy uses this setting.
  - **Error evidence:** shows recorded `errorClass` and the first line clipped to `200` characters, cutting at `/` or `\` with `[path]` (keeping scheme and host with userinfo stripped for HTTP(S) URLs) and no stack traces. JSON applies the same clipping to errored cases and checks on both sides of `flips` and `checkFlips`. Use `errorRetries` for transient provider errors.
- **Specs:** [Usage, cost and rates](https://github.com/lzehrung/trialkit/blob/main/spec/usage-and-rates.md#paired-case-change) and [CLI contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#comparison-gate).

## Library API

The package root exports these functions:

| Export                                    | Contract                                                                                                                                                                                                                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readHistory(paths)`                      | Reads files without attachments and returns `{ runs, warnings }`; warnings cover invalid lines and spans.                                                                                                                                                                     |
| `readComparisonHistory(paths)`            | Reads the same files for a gate and refuses malformed sample or case evidence. Check the returned `files` statuses before comparing.                                                                                                                                          |
| `summarizeHistory(runs, options?)`        | Builds the report model. `SummaryOptions`: `by` (`['model', 'prompt']`), `mark` (prompt when appropriate), `evalName`, `since`, `last`, and `k` (off).                                                                                                                        |
| `readTrials(runs, onWarning?)`            | Reads the task attachments, validated spans and logs of runs (`{ runId, file }`, such as the runs of a summary's series). Calls `onWarning` for malformed logs and sequence gaps.                                                                                             |
| `renderReport(summary, format?, trials?)` | Renders `html` (default) or `markdown`; trials add trace and log evidence.                                                                                                                                                                                                    |
| `compareRuns(base, head, options?)`       | Builds a comparison from complete histories. `CompareOptions`: `by` (`['model']`), `gateFlips` (`['regression']`), `gateRate` (`true`), `minCoverage` (`0.8`), `allowDatasetChange` (`false`), `maxCost`, `k`, `allowRemoved`, `baseConfig`, and `headConfig` (the rest off). |
| `renderComparison(comparison, format?)`   | Renders `text` (default) or `markdown`; serialize the returned models with `JSON.stringify` for JSON.                                                                                                                                                                         |

- **Validation and limits:**
  - `compareRuns` and `summarizeHistory` reject undeclared option keys.
  - `readHistory` reports counts above `2^53 - 1` as invalid lines. `readHistory`, `summarizeHistory`, and `compareRuns` throw an `Error` named `UnsafeCount` when a count sum exceeds `2^53 - 1` (the CLI catches it and exits `2`).
  - `readHistory` includes `metricCaseIds` when it can associate metric values with cases. When you build a history for `compareRuns`, provide the ids in the same order as the values for each metric. If absent, the comparison names the affected metrics and does not compute deltas from those values.
  - Use `readComparisonHistory` to load both sides of a gate. Reject any required entry in `files` with status `unreadable` or `unusable`. The [comparison gate](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#comparison-gate) defines which files are required and when an absent baseline is allowed.
  - Pass complete histories to `compareRuns` and filter with `baseConfig`/`headConfig` (same syntax as CLI). `allowRemoved` checks absence against the supplied head history **before** `headConfig` applies; prefiltering outside discards that evidence. Ambiguous hash prefixes throw an error naming `baseConfig` or `headConfig`.
- **`Comparison` and series models:**

| Model / Entry                  | Key fields                                                                                                                                                                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Comparison`                   | Numeric `coverage`, ordered `failureCategories` (`quality-regression`, `errors-infrastructure`, `errors-misuse`, `errors-unclassified`, `coverage`, `cost`), `by`, resolved `gate`, `evals`, `notCompared`, `failed` (`failureCategories.length > 0`).                        |
| Shared `evals` / `notCompared` | `coverage`, `failureCategories`, and `errors` (`kind`, `name`, `errorClass`, bounded `message`).                                                                                                                                                                              |
| `EvalComparison`               | Adds `base`, `head` (`RunRef`), `differences`, descriptive `rates.cases`/`rates.trials`, gated `rates.paired`, `cases`, `tags`, `flips`, `checkFlips`, optional `checksOnlyBase`/`checksOnlyHead`, optional `usage`/`metrics`/`passK`/`pairwise`, `failure` (`null` if none). |
| Paired `notCompared` entry     | Keeps nested `comparison` and may carry `noComparableCases`, `baseNoVerdicts`, `allowedRemoval`, `headNewestIncomplete`, `cost`, `headStoppedBy`, `baseStoppedBy`, or `headPartial`.                                                                                          |

- **`k` estimates:** when `k` is set, `SeriesSummary.passK` (aggregate + per-case) and `EvalComparison.passK` (`base`, `head`, `change`, per-case) include counted `trials` on available sides. Unavailable estimates set `status: "not computed"`, a `reason`, and `null` values (early-stop refusal also sets `included`/`excluded` to `null`). Omitted when `k` is unset.
- **Exported types:** `CaseFlip`, `CompareOptions`, `Comparison`, `EvalComparison`, `GateRule`, `History`, `HistoryRun`, `HistorySummary`, `PassRateChanges`, `RateEstimate`, `SummaryOptions`, `TrialRecord`, and `TrialRecordsByRun`. Policy and label changes use `previous` and `latest`.
