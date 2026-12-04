# trialkit

This is the command-line package.

`trialkit report` turns recorded eval JSON Lines into HTML, Markdown, or JSON. `trialkit compare` compares a base history with a head history and can gate regressions. For outcome rules, see [@trialkit/core outcomes](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#outcomes).

## Commands

- `trialkit init`: create an example eval, scripts, an `eval-results/` ignore rule and a pull-request workflow. Options: `--dir`, `--runner`, `--model`, `--replay` / `--no-replay`, `--pm`, `--ci`, `--install`, `--dry-run`, `--force`, `--yes`. See [Init](#init).
- `trialkit cases from-traces <paths...>`: draft cases from trace exports. Needs `--out` and one of `--redact <module>` or `--no-redact`. Filters: `--error`, `--attribute`, `--score-below`, `--input`, `--output`, `--existing`, `--limit`. See [Cases from trace exports](#cases-from-trace-exports).
- `trialkit report <paths...>`: show how results change over time. Options: `--format html|markdown|json`, `--by`, `--mark`, `--eval`, `--since`, `--last`, `--k`, `--out`. See [Report](#report).
- `trialkit compare <base> <head>`: show what changed between two sets of results, and gate a pull request. Options: `--format text|markdown|json`, `--by`, `--eval`, `--base-config`, `--head-config`, `--k`, `--out`. Gate: `--fail-on-regression`, `--gate-flips`, `--no-gate-rate`, `--max-cost`, `--min-coverage`, `--allow-missing-base`, `--allow-removed`, `--allow-dataset-change`. See [Compare](#compare).
- `trialkit --version`, and `-h` / `--help` on any command.

Exit codes: 0 success; 1 a failed gate, nothing to report or compare, or an error; 2 invalid arguments.

## Install

```sh
npm install --save-dev trialkit @trialkit/core
```

Requires Node.js 22.23.4 or later. You do not need TypeScript to run the CLI. `@trialkit/core` is a peer; `@trialkit/cases` is an optional peer for `cases from-traces`. ESM only. `npx trialkit --version` writes the version and exits 0.

Before installing the npm CLI in a folder without `package.json`, run `npm init -y` there and check that `npm prefix` prints that folder. Otherwise, npm can install into an unrelated parent project. Without a local install, run `npx --package trialkit --package @trialkit/core trialkit report eval-results`. Python projects can use the [Python CLI](https://github.com/lzehrung/trialkit/blob/main/python/cli/README.md) without Node.js; HTML reports need this npm CLI.

## Init

`trialkit init` creates an example eval, portable npm scripts, an `eval-results/` ignore rule and a GitHub pull-request comparison workflow. The default fake model runs offline without a key.
The workflow forwards runner report options directly with pnpm, Yarn and Bun. Only npm gets a `--` separator before those options.

```sh
npx trialkit init --yes --install
npm run eval
npm run eval:report
```

The command prints the dependency installation command. Pass `--install` to run it; otherwise install those packages before running the eval. It detects the package manager and runner, and asks questions when both input and output are terminals unless `--yes` is set. An explicit flag answers that question.
Vitest always gets an ESM eval: `.ts` for TypeScript, `.mjs` otherwise, even in CommonJS projects. For Jest, init assumes that an existing Jest config handles TypeScript. With no config, it selects a runnable JavaScript extension and explains why. ESM Jest scripts enable Node.js VM modules.

| Option                    | Default                 | Meaning                                                                                                                                                |
| ------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--dir <path>`            | Current folder          | Project to initialize.                                                                                                                                 |
| `--runner <name>`         | Detected, else `vitest` | `vitest`, `jest`, `node-test` or `pytest`. For pytest, use the [Python CLI](https://github.com/lzehrung/trialkit/blob/main/python/cli/README.md#init). |
| `--model <name>`          | `fake`                  | `fake`, `openai`, or `ai-sdk`.                                                                                                                         |
| `--replay`, `--no-replay` | Replay                  | Record or replay real model calls.                                                                                                                     |
| `--pm <name>`             | Detected, else `npm`    | `npm`, `pnpm`, `yarn`, or `bun`.                                                                                                                       |
| `--ci <name>`             | `github`                | `github` or `none`.                                                                                                                                    |
| `--install`               | Off                     | Install the named development dependencies.                                                                                                            |
| `--dry-run`               | Off                     | Show the file plan and diffs without writing or installing.                                                                                            |
| `--force`                 | Off                     | Replace conflicting generated files or scripts.                                                                                                        |
| `--yes`                   | Off                     | Do not ask questions.                                                                                                                                  |

The workflow replays the exact head and base commits named in the comment, not the default merge ref. It compares without a key and posts from a separate job. Use a published release before running the workflow unchanged.
Keep historical JSONL outside `eval-results/`. After installation, replay needs that path to be absent or an empty directory, not a link.

Keep ordinary tests outside the generated eval selection. A recorded case or set check that ends in error blocks the workflow, even alongside a quality failure. Jest also blocks replay if it reports obsolete snapshot keys or files. Native totals cannot identify every test, and Vitest JSON can omit an unhandled error. The [workflow contract](https://github.com/lzehrung/trialkit/blob/main/spec/init.md#content) defines the replay checks, base-runner detection and install rules.

**Replay failed — comparison is diagnostic.** means the results cannot pass a gate. `Not compared` means no comparison is available to publish, including after a failed download. Older reruns do not update the current head's comment. If the job summary is truncated, download the full artifact. Inspect `trialkit init --dry-run` before updating an existing workflow.

For a real model, record the cassette first with `TRIALKIT_RECORD=1` and the provider key. This costs money. OpenAI uses `OPENROUTER_API_KEY` and an editable OpenRouter base URL. AI SDK uses its gateway and `AI_GATEWAY_API_KEY`. A replay requires the cassette; a key alone does not enable live calls. A real model with `--no-replay` gets no workflow because pull-request jobs must not have a key.

The generated eval closes the recorder after testing so a capture or save failure on the last model call still fails the run.

Follow [Dataset changes](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#dataset-changes) when reviewing deliberate input edits or case removals. The [regression rule](#the-regression-rule) defines acceptance conditions.

Nested projects use separate workflow paths based on their repository-relative paths. Init replaces or removes a generated workflow only when it belongs to this project. Remove or edit an ambiguous legacy workflow manually. When switching runners changes the example extension, `--force` retires the unedited generated example; remove or edit an edited example manually before retrying.

If a workflow exists at the generated path when CI is disabled or a real model no longer uses replay, init reports a conflict. `--force` removes it only if its generated marker and content hash still match. An edited or unrecognized workflow must be removed or edited manually; even a line-ending change counts as an edit.

Init refuses duplicate keys anywhere in `package.json`, including nested objects, and writes
nothing. Remove the duplicate; `--force` does not replace an ambiguous manifest.
Init checks all destinations before changing any and rechecks each update and removal just before changing it. It needs hard-link support to publish a new file without replacing a late entry, even with `--force`. A failed write names the failed path, any earlier changes and any draft it could not remove. Init does not roll back or install after a failed write.

Exit 0 means files were written or were already current. Exit 1 means a conflict, an unsupported installed runner version, or another error. Exit 2 means invalid arguments or an ambiguous choice. A conflict writes nothing; use `--dry-run` to review it and `--force` for replaceable conflicts.

## Cases from trace exports

Install the optional peer with `npm install --save-dev @trialkit/cases`; add `yaml` when writing YAML. The other CLI commands do not need the cases peer.

```sh
trialkit cases from-traces traces/ --out evals/draft.jsonl --redact ./redact.mjs --error
```

The redaction module exports a default function that takes and returns `TraceContent`: `input`, optional `output`, `spans`, `scores`, `traceId`, `spanId`, `start`, `file` and optional `service`. Redact provenance and score names as well as input, output and spans. You may omit `service` or remove scores; the other provenance fields must remain nonblank strings and `file` must remain a base name. Pass `--no-redact` only when retaining production data is intentional. The command reads OTLP/JSON, Phoenix OTLP pages and Langfuse Observations rows, with at most 128 MiB of input. It writes the new case file and `<name>.evidence.jsonl` without overwriting either. Outputs are evidence, not expected answers; review both files before committing.

Give exactly one of `--redact <module>` and `--no-redact`. The `--out` path must end in `.yaml`, `.yml` or `.jsonl`; `trialkit cases --help` lists the options.

`--attribute key=value` and `--score-below name=number` can be repeated; all filters, including `--error`, must match. Attribute values are parsed as JSON when possible. `--input` and `--output` choose attribute names (defaults: `input.value` and `output.value`); `--existing` names a case file whose inputs must not repeat; `--limit` sets the number of new cases (default: 50, newest first). The command reports malformed input, duplicates and skipped traces. It exits 1 when it writes no case, and 2 for invalid arguments or a missing cases peer.

## Example

```sh
npx trialkit report eval-history
npx trialkit compare eval-history eval-results --fail-on-regression
```

- Record one JSON Lines file per run with [`jsonlFile`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#node-files), labels, and case tags.
- Report groups by `model,prompt` by default; compare pairs by `model`. Give each run a `model` label: without it, a side with several runs of one eval cannot choose one, and `compare` exits 1. Tag cases that must not get worse with `regression`: `it(name, { tags: ['regression'] }, body)` (Python: `@eval_case(tags=["regression"])`).
- Give files or directories, not a shell glob. Directories are scanned recursively for `.jsonl` files.

Display names sort without locale collation. ASCII digit runs sort by integer value, so `case-2` comes before `case-10`; other text and ties sort by UTF-16 code units.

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

`labels` are string-valued. `model` and `prompt` are conventional names, not requirements. `config` is a plain JSON object recorded with its canonical hash; use it for settings that the run tested. See [the config of a run](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#the-config-of-a-run).

## Report

```sh
npx trialkit report eval-history
npx trialkit report eval-history --by model --last 30
npx trialkit report eval-history --format markdown --out summary.md
npx trialkit report eval-history --k 1,3
```

A report groups runs by eval and series, shows pass-rate trends, score and consistency distributions, usage and cost totals, recorded metric means, changes, the latest run, and recorded spans and logs when available. HTML and Markdown show the same tables from one model: the latest completed run of each series, usage totals (one table per eval, without columns that are unknown for every series), metric means, flips and incomplete runs. HTML adds charts, a list of every run, and a page per run with its usage, cases and trials. A trial lists the judge of each score: its template, model, prompt hash and settings hash. The template is `faithfulness@1` for the built-in prompt of a metric, and `faithfulness@1 · override sha256:0123456789ab…` when the judge has a `prompt` that replaced it (the hash is the prompt hash, cut to 12 hex digits). A shown unknown value is `unknown`, not zero. It warns and skips unusable lines or evidence; incomplete runs are shown but do not contribute to trends, distributions, or flips.

HTML previews recorded values at 300 characters and includes at most 4 KiB per value. Trace and log fragments use at most 256 KiB per trial; evidence shares a 10 MiB report budget. If the complete HTML would exceed 10 MiB, it is replaced by a notice to filter the history and consult the source JSONL. Both formats show at most 20 flips per series, and the reason of a flip cut at 300 characters. Markdown puts eval tables before details and evidence, shows at most 20 spans and 20 logs per trial, and is capped at 64 KiB. It omits table rows, shortens very long eval names, and omits source lines and evidence when they do not fit. HTML and Markdown validate selected-run logs and warn about malformed logs and sequence gaps; JSON reads the summary only. Capture is opt-in; redact before recording. A collapsed value is not redacted.

Reports build table rows as needed within the output limits instead of formatting every omitted row.

Reports separate known input changes from outcome flips and do not pool different inputs as
case variability. Without an input hash, records still match by case ID. Score samples retain
raw names and versions (`run.scores[name][version]`); distribution labels show `name@version`
and escape `%` and `@` in the components only to resolve collisions.

| Option              | Default                                             | Meaning                                                                                                       |
| ------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `--by <names>`      | `model,prompt`                                      | Comma-separated labels, `config`, or `config.<path>` that define a series. `--by=` makes one series per eval. |
| `--mark <labels>`   | `prompt` when `--by` omits `prompt`; otherwise none | Comma-separated labels whose changes inside a series are marked. `--mark=` marks none.                        |
| `--eval <name>`     | All evals                                           | Keep one eval.                                                                                                |
| `--since <date>`    | No limit                                            | Keep runs at or after an ISO 8601 date or date-time. A date is UTC; a zone-less date-time is local time.      |
| `--last <n>`        | No limit                                            | Keep the latest `n` runs per series after `--since`; `n` is an integer at least 1.                            |
| `--k <list>`        | Off                                                 | Comma-separated positive integers for pass@k and pass^k of the latest completed run.                          |
| `--format <format>` | `html`                                              | `html`, `markdown`, or `json`.                                                                                |
| `--out <file>`      | `trialkit-report.html` for HTML; stdout otherwise   | Output file, or `-` for stdout.                                                                               |
| `-h`, `--help`      | —                                                   | Print usage and exit 0.                                                                                       |
| `--version`         | —                                                   | Print the version and exit 0.                                                                                 |

`config` means the run's `configHash`; `config.<path>` reads object fields only. A missing value displays as `-`. `--by config.` is invalid. Report exits 0 when written, 1 for no matching runs or an operational error, and 2 for invalid arguments, a missing input path or an unsafe count sum.

Choose a separate `--out` path, such as `eval-results/report.html`. The CLI enforces the [output path rules](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#output-paths) before creating a file or folder.
If a path error prevents the CLI from checking for a conflict, fix the path or use `--out -` for stdout.
For a missing input or dangling link target, the CLI compares exact resolved absolute paths after platform normalization; it does not fold case.
On Windows, a trailing separator after normalization does not distinguish a missing name.
On Windows, use ordinary paths for file output and any missing input when writing a file; do not use the verbatim `\\?\` prefix.

With `--k`, report shows each estimate's mean over `pass` and `fail` cases with at least `k`
counted trials, and the number left out for having fewer. Markdown, the HTML latest run page, and
JSON show the per-case values. Both estimates say `not computed: earlyStop is enabled
with trials > 1; stopping depends on the outcomes` when the run has that policy. An empty eligible
set also says why it was not computed. No estimate has an interval.

### Pairwise verdicts

The latest completed run shows each pairwise scorer's candidate, baseline and tie counts over
recorded trial scores, including a score recorded before a later scorer errors. The win rate is
`(candidate + tie / 2) / trials`. The not-worse rate is `agreedNotWorse /
(orderReported - orderFlips)`: candidate wins and ties among verdicts with recorded agreement.
It is null when no verdict has recorded agreement. The judge's default pass rule still accepts
ties, including order flips, so a position-biased judge can inflate trial pass rates.

All three rates show nominal 95% score intervals. Their effective sample size is at most the
weighted number of cases, `(sum n)² / sum(n²)` for `n` counted trials per case, and it can decrease
with observed between-case variation. The intervals are approximate: coverage is not guaranteed,
especially with few or correlated cases, and a single case cannot reveal between-case variation.
Repeated trials can be correlated, and early stop can bias pooled rates.
A score is pairwise when its version or recorded judge template starts with `preference@`.
Unknown labels do not count. The not-worse and order-flip rates require a recorded boolean
`orderConsistent`; missing metadata is not treated as agreement. JSON includes the counts and
rates in `SeriesSummary.pairwise` and each `HistoryRun.pairwise`.

## Compare

```sh
npx trialkit compare main-results pr-results
npx trialkit compare main-results pr-results --format markdown --out comparison.md
npx trialkit compare main-results pr-results --by= --fail-on-regression
npx trialkit compare main-results pr-results --k 1,3
```

Choose a separate `--out` path. The [output path rules](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#output-paths) also protect a missing base allowed by `--allow-missing-base`.

Each side is a JSON Lines file or a directory of them. For every eval and `--by` series, `compare` uses the latest completed base run and the newest head run. A series with base runs but no completed base fails for coverage. An incomplete newest head also fails for coverage, even when an older run completed. It compares shared cases with the same recorded input hash (or a missing hash); rates use cases that are `pass` or `fail` in both runs. It lists changed inputs, uncounted cases, and series that were not compared. When no case is comparable, it still shows the run and outcome evidence without comparable rates. A config change is information, not a comparability warning.

Per-tag rates use comparable cases tagged on both sides. JSON retains tags found only on removed,
added or uncounted cases, with unavailable rates rather than zeros. Text and Markdown omit
empty tag cohorts. Known input changes contribute no tags.

A changed case is a `regression` only for a covered pass-to-fail change. An `errored` case fails separately for errors, whatever its tags or prior outcome. Other pass-to-fail changes are `flipped`; fail or error to pass is an `improvement`; other changes are `change`. A change in dataset hash, policy, scorer version, judge template, prompt hash, settings hash, prompt source or model warns; a change in config or labels only informs. The prompt source of a judge is `built-in` or `override` (`@trialkit/judge`: a `metricJudge` with a `prompt`), and a history that records none is `built-in`. It has its own line, `judge <scorer> prompt source: built-in → override`, so an override that has the text of the built-in prompt is still a change. Long or multiline config text displays as a short hash.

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

A selector's field value is JSON when valid JSON, otherwise a string. Repeat selectors require every match. With either selector flag, pairing leaves out whole `config` but keeps `config.<path>`. Without selectors, both names work as requested. Ambiguous hash prefixes and malformed selectors exit 2.

For `--k`, both sides use only shared cases that passed or failed on both sides and have at least
`k` counted trials on each side. The output gives per-case values, the mean, the number included
and left out, and the change in percentage points. If either policy has early stop and more than one trial, both
sides and the change are `not computed: earlyStop is enabled with trials > 1; stopping depends on
the outcomes`. The estimates have no interval and do not affect the regression gate.

The CLI permits at most 1,000,000 product iterations across all requested estimates. Above that
limit it exits 2 without a report or verdict; reduce `--k` or select fewer cases.

Pairwise comparisons match the scorer's name and version, then use cases scored on both sides
with the same input. They show each side's counts, win and not-worse rates, order flips, and the
change. They count cases left out. If no scored case matches, they show each available full-run
summary with no change. Pairwise results do not affect the gate.

Exit code 0 means the comparison was written and no enabled gate failed. It does not prove that no quality regression occurred. Exit code 1 means the base has no completed run, nothing was comparable, a series cannot choose a run, a gate failed, or an operational error occurred. Exit code 2 means invalid arguments, a missing input path, an unsafe count sum, or a Fisher or pass@k calculation above its limit. A comparison or cost gate writes its verdict before exit 1; a preparation error does not write one.

`--fail-on-regression` checks every discovered file on both sides; `--max-cost` alone checks head files, including with a cap of zero. An unreadable or unusable required input fails preparation, even beside usable runs. `--allow-missing-base` does not waive that error, a dangling link, a config miss or an incomplete base. It also does not allow a missing head or disable the cost gate.

### The regression rule

The summary counts failed series and names the categories. Only quality failures are regressions:

1. **Quality regression:** a case covered by `--gate-flips` changes from `pass` to `fail`; a tag on either side covers it. A set check changes from `pass` to `fail`. Unless `--no-gate-rate` is set, the paired case-mean 95% interval is wholly below 0.
2. **Errors:** any head case or set check ends in `error`, including added cases, changed inputs and errors already present in base. Recorded `errorClass` splits infrastructure errors from misuse. Old histories without it are unclassified; the CLI never guesses from a name or message.
3. **Coverage:** a covered base verdict has no head result or becomes `skip`, `xfail` or `xpass`; a base check verdict is absent or skipped; the head stops early, is partial or incomplete; a series has base runs but no completed base; a base with verdicts has no head or comparable case; or fewer than 80% of baseline verdict cases compare. Set `--min-coverage` to another finite fraction in `(0, 1]`; each series must meet it.
   A selected baseline with `stoppedBy` also fails coverage, even with 100% observed verdict coverage; its cause appears as `baseStoppedBy`, and dataset-change or missing-base options do not waive it.
4. **Cost:** with `--max-cost`, the latest completed head run exceeds the limit or has unknown cost.
   Cost failures show extra digits when rounding would make the operands look equal; the gate is unrounded.

Each errored case or check shows its recorded class and the first line of its message, clipped to
200 characters. At the first `/` or `\`, the CLI cuts and appends `[path]`. For an HTTP(S) URL
at that separator, it keeps only the scheme and host before `[path]`. Unicode whitespace ends the
host, and userinfo is removed. Nothing after the cut is retained, including URL paths or adjacent
fields. The comment never includes a stack.
Missing messages say `message not recorded`. An outage or replay miss is an error, not a quality
regression. It can also reduce baseline coverage.

JSON applies the same clipping to errored case and check records on either side of a flip,
including flips in a series with no comparable cases. Reasons for other outcomes stay unchanged.

`--max-cost` also checks a head-only series or an allowed missing base, and fails with code 1 even without `--fail-on-regression`. Other pass-to-fail changes are listed as flips but do not gate the command. A series absent on one side is `notCompared`; a new head-only series is informational unless it has errors, incomplete coverage or a failed cost limit. A removed eval can be permitted with `--allow-removed <eval>` only when it has no runs in the unfiltered head history. This does not waive incomplete runs, zero comparable cases or any other rule. With no compared series, the command exits 1 unless `--allow-missing-base` allowed a missing base or every selected series is an allowed removal.
With a standalone cost cap, `--allow-missing-base` can also accept a base that was read but yielded no usable runs. Use `--fail-on-regression` to check baseline integrity.

Flips covered by `--gate-flips` have no noise allowance. Suppose both runs have the same case
pass probability `P`, the two outcomes for each case are independent, and the `k` tagged cases
are independent of one another. Then the chance that at least one case flips from pass to fail
under no change is `1 - (1 - P * (1 - P)) ** k`. A pass-to-fail flip alone does not fail the gate
unless the flip rule covers it.
For a pass-to-fail flip, the CLI shows a one-sided Fisher exact p-value only if both policies
use fixed counts and the case supplies each side's requested trials. A short sample does not
waive a strict tagged flip. The p-value assumes exchangeable trials under the null; replayed or
dependent trials may not meet that assumption. A low p-value is descriptive, not a gate; a
large p-value does not establish noise.
The 0.05 display cutoff allows four relative machine epsilons for rounding. These per-case tests
are not adjusted for the number of cases.

Every format leads with baseline coverage, in total and for each series: compared, input changed,
removed (base only), added (head only), and uncounted (a baseline verdict with no head verdict).
The denominator is baseline `pass` or `fail` cases, not trials. Added cases do not increase it.
`--allow-dataset-change` accepts deliberate changed inputs and removals only when the retained
baseline cases still meet the floor and at least one case compares. The output retains the raw
coverage and says `dataset change accepted`. This never waives errors, lost verdicts, tagged
removals, a partial or incomplete head, or nothing compared. `--allow-removed` remains the
separate opt-in for an entirely absent named eval; its coverage also says the dataset change was accepted. An allowed missing base does not waive
coverage in other series that have a base. Total coverage includes these explicit exceptions.

The rate gate uses the **Agresti–Min Wald+2 paired interval**, extended to fractional case rates
through their first two moments. For one trial per case it is the established matched-binary
method, not an independent-sample test ([Agresti and Min, 2005, equation (2)](https://doi.org/10.1002/sim.1781)).
The [rate contract](https://github.com/lzehrung/trialkit/blob/main/spec/usage-and-rates.md#paired-case-change)
gives its formula, edge rules and shared fixtures. The extension is approximate. It can be
conservative with little variation and inaccurate with few cases. One case gets `[-1, 1]`;
identical observed rates do not produce a zero-width interval.

The interval describes generalization to new independent cases of this dataset, not trial noise
on its fixed cases. Six cases with three deterministic trials still supply six observations.
Each rate shows unique cases and trials together. Markdown comments show only the paired rate
table that controls the rate gate. Text and JSON also keep descriptive pooled trial and
case-verdict rates, without a change interval or rate gate. Tag rows use only cases tagged on
both sides. Each series is tested separately, without multiplicity correction. More series
increase the chance of at least one false alarm. If either policy enables early stop with more
than one trial, the interval is unavailable and there is no fixed-trial coverage failure, even
if the other side's sample is short. With two fixed policies, a short decided pair suppresses the
overall interval and only the intervals for tags shared by that pair. Each reason names the
short measurements in its own cohort. Short pairs keep their verdicts, means and counts.
`--no-gate-rate` disables only the paired rate condition. Incomplete fixed-trial evidence still
fails for coverage, and strict tagged flips still gate.

A seeded, deterministic simulation in both languages uses 2,000 comparisons of 50 cases × 3
trials. Each side draws a case-specific pass probability, 0.05 or 0.95; trials share that probability.
The base draws the high probability with chance 0.75. The unchanged head does likewise; the
regressed heads use 0.5 and 0.45, mean regressions of 22.5 pp and 27 pp. Observed results are pinned in the shared fixture:

| Head change | Paired 95% coverage | Old pooled 95% coverage | Power to detect a regression |
| ----------- | ------------------- | ----------------------- | ---------------------------- |
| None        | 95.05%              | 78.55%                  | 2.70% false alarms           |
| -22.5 pp    | 94.65%              | 77.80%                  | 69.40%                       |
| -27 pp      | 94.25%              | 77.15%                  | 84.25%                       |

These results describe this simulation, not a guarantee for every dataset. For transient
infrastructure errors, use `errorRetries`. The CLI reserves at most 10,000,000 Fisher terms
across all eligible flips before evaluating any tail; immediate exact tails use none. If the
limit is exceeded, it exits 2 and names the series and case. An unsafe count sum also exits 2.
If a known metric difference is too large to represent, rescale the metric and run again.

An allowed entirely missing base has no statistical comparison. A head-only series can pass if
another series was compared, subject to the incomplete-head and cost rules.

## Library API

The package root exports these functions:

| Export                                    | Contract                                                                                                                                                                                                                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readHistory(paths)`                      | Reads files without attachments and returns `{ runs, warnings }`; warnings cover invalid lines and spans.                                                                                                                                                                     |
| `summarizeHistory(runs, options?)`        | Builds the report model. `SummaryOptions`: `by` (`['model', 'prompt']`), `mark` (prompt when appropriate), `evalName`, `since`, `last`, and `k` (off).                                                                                                                        |
| `readTrials(runs, onWarning?)`            | Reads the task attachments, validated spans and logs of runs (`{ runId, file }`, such as the runs of a summary's series). Calls `onWarning` for malformed logs and sequence gaps.                                                                                             |
| `renderReport(summary, format?, trials?)` | Renders `html` (default) or `markdown`; trials add trace and log evidence.                                                                                                                                                                                                    |
| `compareRuns(base, head, options?)`       | Builds a comparison from complete histories. `CompareOptions`: `by` (`['model']`), `gateFlips` (`['regression']`), `gateRate` (`true`), `minCoverage` (`0.8`), `allowDatasetChange` (`false`), `maxCost`, `k`, `allowRemoved`, `baseConfig`, and `headConfig` (the rest off). |
| `renderComparison(comparison, format?)`   | Renders `text` (default) or `markdown`; serialize the returned models with `JSON.stringify` for JSON.                                                                                                                                                                         |

`readHistory` reports a count above `2^53 - 1` as an invalid line. `readHistory`,
`summarizeHistory` and `compareRuns` throw an `Error` named `UnsafeCount` when a count sum exceeds
that limit; the class is not exported. The CLI catches it, prints the run or series, and exits 2.

`compareRuns` validates gate options and rejects an ambiguous series. Pass complete histories;
`baseConfig` and `headConfig` select runs inside the comparison. Each is a list of config hash
prefixes or `<field>=<value>` selectors, with the same syntax as the CLI flags. Multiple selectors
must all match. Omit them to compare unfiltered histories.
A hash prefix must identify at most one distinct full hash after the other selectors have matched.
Several runs with the same full hash are allowed. An ambiguous prefix throws an error naming
`baseConfig` or `headConfig`; the CLI reports the corresponding flag and input path.

`allowRemoved` permits named evals only when no run of the eval exists in the supplied head
history **before** config selection. For example,
`compareRuns(base, head, { headConfig: ['cohort=selected'], allowRemoved: ['B'] })`
does not permit removing B if head contains a B run with another config. Both the CLI and the
library use this rule.

The library cannot recover data a caller discarded outside it. If the caller filters arrays
first, those arrays define the complete histories for the call; a discarded eval is
indistinguishable from a genuine removal. Use the config options rather than prefiltering arrays
to preserve this evidence. Without config options, a genuinely absent eval can still be allowed.

`Comparison` has numeric `coverage`, `failureCategories`, `by`, resolved `gate`, `evals`, `notCompared` and `failed`. Each compared or uncompared series has `coverage`, `failureCategories` and `errors`. Categories are ordered: `quality-regression`, `errors-infrastructure`, `errors-misuse`, `errors-unclassified`, `coverage`, `cost`. The total is their union; `failed` is true when it is nonempty. Each error has `kind` (`case` or `check`), `name`, `errorClass` and a bounded `message`. A compared eval also exposes runs, differences, descriptive `rates.cases` and `rates.trials`, gated `rates.paired`, tags, flips, checks, optional usage and metric changes, and detailed `failure` (null when none). A paired `notCompared` series keeps its nested `comparison` even when no case is comparable; it can also carry `noComparableCases`, `baseNoVerdicts`, `allowedRemoval`, `headNewestIncomplete`, `cost`, `headStoppedBy` or `headPartial`.

`compareRuns` and `summarizeHistory` reject option keys they do not declare.

Exported types: `CaseFlip`, `CompareOptions`, `Comparison`, `EvalComparison`, `GateRule`, `History`, `HistoryRun`, `HistorySummary`, `PassRateChanges`, `RateEstimate`, `SummaryOptions`, `TrialRecord` and `TrialRecordsByRun`. Policy and label changes use `previous` and `latest` for their values.

With `k`, `SeriesSummary.passK` includes aggregate `passAtK` and `passHatK`, `included` and
`excluded` counts, and per-case values for the latest completed run. `EvalComparison.passK`
includes `base`, `head`, `change`, and per-case values for shared cases. Each available side or
per-case estimate includes `trials`, the number of counted trials behind it; changes do not. An unavailable estimate
has `status: "not computed"` and a `reason`; its values are null. Early-stop refusal also sets the
included and excluded counts to null. With no `k` option these fields are absent.
