# trialkit

The command line of trialkit. `trialkit report` turns the JSON Lines files of many eval runs into a trend report. `trialkit compare` compares two sets of results, and it can gate a pull request on regressions.

`trialkit report` shows how the results change over time. Per eval and series (for example per model and prompt version), the report shows:

- the trial pass rate of each run as a trend, with 95% intervals;
- a histogram of case consistency and a histogram of the values of each scorer;
- the latest run, the cases that changed outcome since the run before it, and the runs that did not complete.
- token usage, USD cost, scorer share and named metric means, per run and per series.

Formats: one self-contained HTML file (the start time of each run opens a page with its cases and trials), Markdown (for `$GITHUB_STEP_SUMMARY` or a pull request comment), or JSON. HTML and Markdown show recorded tool calls in each trial, in their span order.

`trialkit compare` takes two sets of results, for example those of your main branch and of a pull request. It pairs the runs of an eval by their `model` label. For each pair, it shows:

- the cases and the set checks that changed outcome;
- the change of the pass rates (overall and per tag), with 95% intervals;
- what differs between the two runs: the dataset, the trial policy, the scorers, the judges, the config and the labels.
- token, cost and named metric mean changes (head minus base).

It compares a case only when both runs ran the same input: a case whose input hash changed is listed as `input changed`, not as a flip. Formats: text, Markdown (for a pull request comment), or JSON. It can fail a CI job when an eval regressed. The rule does not fail for one case that flips by chance, but it does fail for a case that ends in `error` (see [The regression rule](#the-regression-rule)).

## Install

Pre-release: nothing is published yet, so this command works after the first release.

```sh
npm install --save-dev trialkit @trialkit/core
```

- Node.js 22.23.4 or later. ESM only.
- The package has no dependencies; `@trialkit/core` is a peer.

`trialkit --version` prints the version of the package and exits with code 0.

## Record each run

Write one file per run with `jsonlFile({ dir })`, and add labels that tell what the run used. In the test form, give both to `describeEval` (here from `@trialkit/vitest`; `@trialkit/jest` and `@trialkit/node-test` have the same function):

```ts
import { jsonlFile } from '@trialkit/core/node';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { classify } from '../src/classify';

describeEval(
  'classify',
  {
    task: classify,
    trials: 3,
    verdict: 'majority',
    reporters: [jsonlFile({ dir: 'eval-results' })],
    labels: {
      model: 'openrouter:deepseek/deepseek-v4.1-flash',
      prompt: 'triage@4+879b9a', // the declared version plus a hash of the prompt text
      commit: process.env.GITHUB_SHA ?? 'local',
      env: process.env.CI ? 'ci' : 'local',
    },
  },
  (it) => {
    it('double-charge', async ({ run }) => {
      expect(await run('I was charged twice.')).toBe('billing');
    });
  },
);
```

The definition form takes the same `reporters` and `labels`, in `runEval(definition, options)` and in `evalSuite(definition, options)`:

```ts
import { runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { classifyEval } from './classify.eval';

await runEval(classifyEval, {
  reporters: [jsonlFile({ dir: 'eval-results' })],
  labels: {
    model: 'openrouter:deepseek/deepseek-v4.1-flash',
    prompt: 'triage@4+879b9a', // the declared version plus a hash of the prompt text
    commit: process.env.GITHUB_SHA ?? 'local',
    env: process.env.CI ? 'ci' : 'local',
  },
});
```

Labels are free-form strings. The report uses these names:

| Label    | Value                                                                           | Use in the report                                                   |
| -------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `model`  | Provider and model, for example `openai:gpt-5.2`                                | Makes the series (default `--by model,prompt`)                      |
| `prompt` | Prompt id and version, with a hash of the prompt text (`<id>@<version>+<hash>`) | Makes the series; with `--by model`, each prompt change gets a mark |
| `commit` | Git commit                                                                      | Shown with the latest run (a Git hash is cut to 7 characters)       |
| `branch` | Git branch                                                                      | Use `--by branch` to compare branches                               |
| `env`    | `ci`, `local` or another name                                                   | Use `--by env`, or keep one history per environment                 |

Give the cases of your dataset `tags`: `trialkit compare` shows the pass rates per tag. Tag the cases that must never fail with `regression`: the gate of `trialkit compare` fails when such a case changes from pass to fail (see [The regression rule](#the-regression-rule)). The command also lists every label that differs between two runs, and it pairs the runs of an eval by the `model` label (see [Compare](#compare)).

Give the run its `config` too: the settings that it tested, such as the model, the effort and the prompts, as a JSON object (see [The config of a run](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#the-config-of-a-run) in the `@trialkit/core` README). `RunStarted` then records `config` and `configHash`, and the commands can group, compare and select runs by it:

- `--by config` makes one series per config, and `--by config.<field>` one series per value of a field (see [Report](#report)).
- `trialkit compare` lists the config fields that differ, and `--base-config` and `--head-config` choose the runs of each side (see [Compare two configs of one history](#compare-two-configs-of-one-history)).
- The commands skip a run whose `config` is not an object (a string, a list, `null`) or has a lone surrogate, or whose `configHash` is empty or not a string. The warning says so: `<file>: line 1: RunStarted: invalid config: not an object; skipped`. A run with a `configHash` and no `config` is read, because a writer may keep the config out of its files.
- A label named `config`, or a label whose name starts with `config.`, cannot be used in `--by`: those names read the config.

## Report

```sh
trialkit report eval-history                      # HTML: trialkit-report.html
trialkit report eval-history --by model --last 30 # one series per model, prompt changes marked
trialkit report eval-history --by model,config.effort # one series per model and effort
trialkit report eval-history --format markdown >> "$GITHUB_STEP_SUMMARY"
```

`trialkit report <paths...>` reads each file path, and the `.jsonl` files under each directory (also in subdirectories). It skips invalid lines and files with a warning on stderr, for example an empty file or a last line that a stopped process cut off.

Pass a directory, not a pattern. On Windows, `cmd.exe` and PowerShell do not expand a pattern such as `eval-history\*.jsonl` before they start the program. The command then gets the pattern as text, finds no such file, and exits with code 2. A directory works in every shell, because the command finds the `.jsonl` files itself.

| Option            | Meaning                                                                                                                                                                                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--by <names>`    | The names whose values make a series, comma-separated: labels, `config` (the config hash) and `config.<path>` (a field of the config). Default: `model,prompt`. `--by=` gives one series per eval.                                                                     |
| `--mark <labels>` | The labels whose changes inside a series get a mark. Default: `prompt` when `--by` does not contain `prompt`. `--mark=` marks nothing. It takes labels only.                                                                                                           |
| `--eval <name>`   | Report only this eval.                                                                                                                                                                                                                                                 |
| `--since <date>`  | Use only the runs that started at or after this ISO 8601 date or date-time. Without a time zone, a date is UTC and a date-time is local time. Write `Z` or an offset to be exact. A day that the month does not have, such as `2026-02-30`, is an error (exit code 2). |
| `--last <n>`      | Per series, use only the latest n runs (after `--since`). Incomplete runs count.                                                                                                                                                                                       |
| `--format <f>`    | `html` (default), `markdown` or `json`.                                                                                                                                                                                                                                |
| `--out <file>`    | The output file, or `-` for stdout. Default: `trialkit-report.html` for HTML, stdout for Markdown and JSON.                                                                                                                                                            |
| `-h`, `--help`    | Show the usage text and exit with code 0.                                                                                                                                                                                                                              |
| `--version`       | Print the version and exit with code 0.                                                                                                                                                                                                                                |

Exit codes: 0 when the report is written, 1 when no run matches or an error occurs, 2 for invalid arguments. `--by config.` without a field name is invalid: `trialkit: --by "config." needs a field name after "config.", for example config.model`.

With `--format json`, each run in `series[].runs[]` has `config` and `configHash` when it recorded them, and `series.key` holds the values that the report shows (the short hash for `config`).

### What the numbers mean

- **Series**: the runs of one eval that have the same values of the `--by` names. A missing label or field shows as `-`. Runs are in the order of their start time.
  - `config` makes one series per `configHash`. Its label is the short hash: `sha256:` and the first 12 hex digits, then `…` (`sha256:8ed18d338ee2…`). The same config with its keys in another order is the same series.
  - `config.<path>` reads a field. `<path>` is keys joined by `.` through objects only (`config.model`, `config.responseSchema.additionalProperties`). It never reads into a list, so `config.stop.0` is `-`, and a key that contains a dot cannot be named.
  - A string value shows as it is, and any other JSON value as canonical JSON with sorted keys (`0.2`, `false`, `null`, `["###"]`, `{"temperature":0.2,"topP":1}`). A text of more than 40 characters, or with a line break, shows as its short hash, so `--by config.systemPrompt` labels a series `sha256:8ed18d338ee2…`.
  - A series is made by the value, not by its text: the number `1` and the string `"1"`, `null` and the string `"null"`, and a missing value and the string `"-"` are different series. When two series of one eval would show the same text, the report shows each string that reads like another kind of value in JSON quotes (`"null"`, `"-"`), and each config hash in full.
  - For example, `--by config.model,config.effort` gives the series `gpt-5.2 · low`, `gpt-5.3 · high`, `gpt-4.1 · -` and `- · -`.
- **Case pass rate**: `pass / (pass + fail)` over the cases of a run; `error`, `skip`, `xfail` and `xpass` cases are not in it. **Trial pass rate**: passed trials / (passed + failed trials), over the trials of the cases that passed or failed; the trials of the other cases are not in it. Each rate has its 95% Wilson interval.
- **Error trials**: the trials that ended in `error` (a timeout, an HTTP error status such as a 503, a network failure). They tell you about infrastructure, not quality. A trial that threw anything else is a `fail`, and it is in the pass rates.
- **Usage and cost**: input, output, cached input and reasoning tokens, and cost in USD. The series total covers completed runs in the window. Unknown optional values are shown as `unknown`, not zero. The judge share is the scorers' share of tokens and cost; it is unknown without attribution or a nonzero total.
- **Metric means**: per series, the mean of each `TrialCompleted.metrics` value over the completed trials that recorded that name. Names carry no assumed unit. `compare` shows the mean of each run and head minus base.
- **Incomplete run**: a run without `RunCompleted` (the process stopped, or the file is cut off). The report lists it, but it is not in the trend, the histograms or the flips.
- **Dataset or policy change**: the dataset hash, or the trial policy (`trials`, `verdict`, `earlyStop`, `errorRetries`, compared as canonical JSON), differs from the previous completed run of the series. The rates do not compare, so the HTML trend marks the run with a hollow diamond and a dashed line and breaks the series line there. The tables and the Markdown flag it, for example `policy changed: trials 3 → 5`.
- **Label change**: a `--mark` label differs from the previous completed run of the series. The trend shows a dotted line with the new value. Use it to see how one model does as the prompt changes.
- **Case consistency**: per case, the trial pass rate over all completed runs in the window, in 6 bins: 0%, (0, 25%], (25%, 50%], (50%, 75%], (75%, 100%), 100%. At 0% and 100% the task gives the same result each time.
- **Score distribution**: per scorer (`name@version`), the values of all trials of the completed runs in the window, in 10 bins: [0, 0.1), …, [0.9, 1].
- **Flips**: the cases in the latest completed run and in the completed run before it whose outcome is different.

Dataset, policy and label changes, and flips, compare with the run before, also when that run is outside the window. The Markdown table lists the changes in the window per series. The HTML trend starts its y axis 10% below the lowest interval bound (rounded down to 10%), and says so on the axis. The Markdown sparkline uses a fixed scale from `▁` (0%) to `█` (100%), so rows compare.

### Run pages

In the HTML report, select the start time of a run to open its page. The page lists the cases of the run by id, and the trials of each case:

- the input and the output of the task call (the `run` attachment). A text of more than 300 characters shows its start; select `Show all` to read the rest;
- each score with its value and its reason and, for a judge, its template, model and prompt hash;
- the error of a trial, as `<name>: <message>`.

When a trial has `execute_tool` spans, HTML lists each tool's name, arguments, result and error state below its scores. The Markdown report lists the same calls per run, case and trial. Missing arguments or results show as `null`. HTML clips long values behind `Show all`; both formats escape recorded content. Arguments and results may contain sensitive data.

A trial shows `Not recorded` when it has no `run` attachment: its file comes from a version that did not write one, or the trial ended before the task call settled. The attachments that a task adds with `ctx.attach` are not in the report. Select `← Back to the report` to return.

The page also shows the config of the run, after the labels, behind a click: `Config` and the short hash, with the full hash as its tooltip. Each top-level field shows its value: a string as it is, any other value as indented JSON. A text of more than 300 characters shows its start, with `Show all N characters`. A run with `config: {}` shows `The config has no field.`, a run with a hash and no config shows `Config not recorded. Hash: sha256:…`, and a run with neither shows nothing.

The pages are in the same file. They need no script, no other file and no network, so the report works offline and as one CI artifact. Each trial in the window adds its texts to the file, so use `--last` or `--since` for a long history. Markdown and JSON have no run pages.

## Compare

```sh
trialkit compare main-results pr-results                       # text, for the terminal
trialkit compare main-results pr-results --format markdown --out comparison.md
trialkit compare main-results pr-results --fail-on-regression  # exit code 1 for a regression
trialkit compare main-results pr-results --by=                 # pair the runs by eval name only
```

`trialkit compare <base> <head>` compares two sets of results. Each one is a file path, or a directory with `.jsonl` files (also in subdirectories). Pass a directory, not a pattern (see [Report](#report)). Use the results of your main branch as the base, and the results of a pull request as the head. Like `report`, the command skips invalid lines and files with a warning on stderr.

The command pairs the runs by eval name and by the values of the `--by` names (default: `model`). The runs of one eval that have the same values are a **series**. A suite per model gives one series per model, and the command never compares a run of one model with a run of another. For each series that both sides have, the command takes the latest completed run of each side, by start time. When a side has several runs of the series, the output says so (`the latest completed of 3 runs`). Per series, the output has:

- a verdict: `Regression:` with the reasons, or `No regression.`;
- the run of each side, and the labels that differ;
- a warning for each difference that can make the two runs not comparable;
- the cases that only one run has, the cases whose input changed, and the cases that the pass rates leave out;
- the cases that changed outcome, regressions first;
- the set checks that changed outcome;
- the trial pass rate and the case pass rate of both runs, with their change and its 95% interval, over all cases and per tag.

The heading of a series shows the eval and the values of the `--by` labels, for example `classify · openai:gpt-5.2`. Choose the labels that must be the same in base and head. A label that you change on purpose in the pull request, such as `prompt`, does not belong in `--by`: with `--by model,prompt`, a new prompt makes a new series, and nothing is compared. To compare two models of one eval, use `--by=`. Then the latest completed run of each side is one pair, whatever its labels, so each side needs the runs of one model only.

Several runs of one series are normal: a history holds many runs of one model, and the latest one stands for them. But when no run of a series has a value for any of the `--by` names, nothing tells its runs apart. They may be one run for each model of a matrix that nobody labeled, and the latest run would stand for all of them, so a regression in the others could not show.

When a side has several completed runs of such a series, the command stops with exit code 1, writes no output, and names the side, the runs and the names in a message on stderr (for example `no run has a value for the config field nope`). Give each run the label (see [Record each run](#record-each-run)), or pass `--by` with names that tell the runs apart, for example `config.model`. `--by=` does not stop: use it when each side has the runs of one model only.

A series that cannot be compared is listed under **Not compared**: a side has no run of it, a side has no completed run of it, or no case can be compared. No case can be compared when the two runs have no case in common (for example, after you rename the cases), when every case that they share has another input, or when no case passed or failed in both runs (for example, when every case of the base run ended in `error`).

A series under **Not compared** does not make the command fail. But when nothing was compared (for example, after you rename an eval or change its model), the command exits with code 1, so that the change does not pass unseen. A case that passed or failed in the base run and ended in `error` in the head run is another matter: the series is compared, and it regressed (see [The regression rule](#the-regression-rule)).

| Option                  | Meaning                                                                                                                                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--by <names>`          | The names whose values pair the runs, comma-separated: labels, `config` and `config.<path>`, as for `report`. Default: `model`. A run without the label or field has the value `-`. `--by=` pairs the latest completed run of each eval, whatever its labels. |
| `--eval <name>`         | Compare only this eval.                                                                                                                                                                                                                                       |
| `--format <f>`          | `text` (default), `markdown` or `json`.                                                                                                                                                                                                                       |
| `--out <file>`          | The output file, or `-` for stdout. Default: stdout.                                                                                                                                                                                                          |
| `--fail-on-regression`  | Exit with code 1 when an eval regressed (see [The regression rule](#the-regression-rule)). The output says why. Default: off, so the exit code is 0.                                                                                                          |
| `--gate-flips <tags>`   | Tags of cases that fail the gate when they change from `pass` to `fail` or `error`, or had a verdict in base and are absent in head. Comma-separated and repeatable. `all`: every case. `none`: no case. Default: `regression`.                               |
| `--no-gate-rate`        | A fall of the trial pass rate does not make an eval regress. Default: it does, when the 95% interval of its change is below 0.                                                                                                                                |
| `--max-cost <usd>`      | Fail if a latest completed head run costs more than this amount, or if any of its trials has unknown cost. A finite non-negative USD amount. Default: no cost gate.                                                                                           |
| `--allow-missing-base`  | Exit with code 0, with a notice on stderr, when `<base>` does not exist or has no run (see [The first pull request](#the-first-pull-request)). A `<head>` without a run still fails. Default: off.                                                            |
| `--base-config <match>` | Use only the runs of `<base>` whose config matches. The option can repeat (see [Compare two configs of one history](#compare-two-configs-of-one-history)).                                                                                                    |
| `--head-config <match>` | Use only the runs of `<head>` whose config matches. The option can repeat.                                                                                                                                                                                    |
| `-h`, `--help`          | Show the usage text and exit with code 0.                                                                                                                                                                                                                     |
| `--version`             | Print the version and exit with code 0.                                                                                                                                                                                                                       |

Exit codes: 0 when the comparison is written and, with `--fail-on-regression`, no eval regressed. 1 for a regression with `--fail-on-regression`, a failed `--max-cost` gate, when nothing was compared, when a side has no completed run, when a side has several runs that no `--by` name tells apart, or when an error occurs. 2 for invalid arguments.

- The command writes its output before it exits with code 1 for a regression or for nothing compared, so a later CI step can still post it. For a regression, it also writes the reasons to stderr, one line for each eval that regressed.
- For a side with no completed run, and for runs that no name tells apart, it writes no output.
- With `--allow-missing-base`, a base that does not exist or has no run does not make the exit code 1.

If base and head choose the same run id for a series, the command exits 1 with a reason, also without `--fail-on-regression`. Comparing a run with its copy proves no change.

### What the output means

- **Which runs**: per series and side, the latest completed run. A run without `RunCompleted` is not used; it counts in `of 3 runs`. A run that stopped early (`stoppedBy` in its `RunCompleted`: `tokenBudget`, `signal` or `error`; a reason from a newer writer is read too) is used, and the output says `stopped early (tokenBudget)`.
- **Cases**: the flips cover the cases that both runs have and that ran the same input. The pass rates cover the cases that passed or failed in both runs, so both sides of a rate count the same cases. The output lists the others: the cases that only one run has (`Cases in the head run only: g.`), the cases whose input changed (`Cases whose input changed, so they are not compared: b.`), and the cases that did not pass or fail in both runs (`error`, `skip`, `xfail` or `xpass` in at least one run). A new case, or a case that errored, does not change the rates. For a case that passed or failed in the base run and ended in `error` in the head run, the gate has a reason of its own (see [The regression rule](#the-regression-rule)).
- **Input changed**: each case records the hash of its input, `inputHash` in the `CaseCompleted` event: the input of the case in the definition form, and the input of the first `run` call in the test form. When both runs have a hash for a case and the hashes differ, the runs did not test one thing. So the case has no flip, no rate and no gate: the command only lists it. A case that fails in the head run with another input cannot be a regression. When one run has no hash for a case (a run that an earlier version wrote, a case that did not start, a test body that never called `run`), the case is compared as before. A series whose shared cases all have another input is not compared. What the hash does not see: the expected values and the checks in a test body, and an input that reaches the app without `run`.
- **Flips**: the cases whose outcome differs, and the set checks whose outcome differs. A `regression` is `pass` to `fail` or `error` of a case that the gate covers, or of a set check. An `errored` case passed or failed in the base run and ended in `error` in the head run, and the gate does not cover it by its tags. A `flipped` case is `pass` to `fail` of any other case. The table says `flipped, within noise` for it when the 95% interval of the change of the trial pass rate includes 0. An `improvement` is `fail` or `error` to `pass`. Any other change (for example `pass` to `skip`) is a `change`.
- **Pass rates**: the case pass rate and the trial pass rate, as in the report, over the cases that passed or failed in both runs. The change is head minus base, in percentage points (pp), with its 95% interval. When the interval includes 0, the data do not show a change.
- **Early stop**: `report` and `compare` print one warning per series when they show a trial pass rate from a run with `policy.earlyStop: true` and `policy.trials > 1`. Cases that stop after different numbers of trials can bias the pooled rate. Use `earlyStop: false` for measurements.
- **The interval** comes from `rateDifference` in `@trialkit/core`: Newcombe's method for two independent samples. Your data are not independent. The two runs have the same cases, and a case that is hard in one run is hard in the other. A method for independent samples ignores this pairing, so its interval is wider than it needs to be (conservative). The trials of one case are not independent either, because they have the same input. The method counts each trial as a new sample, so its interval is narrower than it should be (optimistic). Which effect is stronger depends on your data. Use the interval as a guide, not as a test.
- **Tags**: a case counts for each of its tags, which the `CaseStarted` event holds. A case that was skipped before it started has no `CaseStarted` event, so it has no tags.
- **Regression**: see [The regression rule](#the-regression-rule). `--fail-on-regression` checks it.
- **Differences**: see the table. A difference in the dataset, the policy, a scorer or a judge gets a warning (`⚠ The runs may not compare`): the outcomes and the rates of the two runs may not compare. The command still computes them, and `--fail-on-regression` still checks them. Labels such as `commit`, and the config, differ on purpose in many comparisons, so they are listed without a warning. A config difference never makes an eval regress.
- **Pairing**: the first line of the output names the pairing in words, for example `by the label model`, `by the config`, `by the config fields model, effort` or `by the label env and the config field effort`.

| Kind    | What it compares                                                                                  | Output                                                                                   |
| ------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Dataset | The dataset hash                                                                                  | `dataset hash: sha256:0123456789ab… → sha256:ba9876543210…`                              |
| Policy  | `trials`, `verdict`, `earlyStop` and `errorRetries`, as canonical JSON                            | `policy trials: 3 → 5`                                                                   |
| Scorer  | The version of each scorer, found by its name. A scorer that only one run has shows as `-`.       | `scorer tone version: classifier@1 → classifier@2`                                       |
| Judge   | `data.judge.template`, `data.judge.model` and `data.judge.promptHash` of the scores of a scorer   | `judge tone prompt hash: sha256:15163b3a5520… → sha256:30498effa1fe…`                    |
| Label   | Every label of either run. A missing label shows as `-`.                                          | `Labels that differ: commit 879b9a0 → 1c2d3e4; prompt triage@4+879b9a → triage@5+1c2d3e` |
| Config  | Each top-level field of `config`, as canonical JSON, or the `configHash` when a run has no config | `Config that differs: model: gpt-5.2 → gpt-5.3 · effort: low → high`                     |

A difference compares values, not their text: a missing label, the label `-` and an empty label (`""`) are three values, and `null` and the string `"null"` differ. When the two sides of a difference would show the same text, the output shows each in its exact form: a string that reads like another kind of value in JSON quotes (`env - → "-"`, `x: null → "null"`), a list of values as JSON (`["a, b"]` and `["a","b"]`), and a config hash in full.

The config line comes after the `Base:` and `Head:` lines and before `Labels that differ:`, in text and Markdown:

```text
- Config that differs: model: gpt-5.2 → gpt-5.3 · effort: low → high · systemPrompt: sha256:8ed18d338ee2… → sha256:ca482fce7d53… · maxOutputTokens: - → 400 · stop: ["###"] → -
```

- A field is one key of the top level, and a nested object is one value. Values show as in a report: a string as it is, another value as canonical JSON, and a text of more than 40 characters, or with a line break, as its short hash.
- The fields of the head config come first, in its order, then the fields that only the base config has. `-` means that the config has no such field. Two configs with the same fields and values in another key order differ in nothing, and print nothing.
- When a run has no config to compare field by field, the line compares the hashes, and only when they differ: `- Config that differs: hash: - → sha256:1a81dfb92f52…`. Two runs without a config print nothing.

### The regression rule

`--fail-on-regression` is the gate: the command exits with code 1 when an eval regressed. An eval regressed when at least one of these reasons applies. The verdict line of the output names each reason that applies, and so do the stderr lines of the gate. In JSON, `regression` has one finding for each reason.

1. **A tagged case changed.** A case that has a gated tag changed from `pass` to `fail` or `error`. The gated tag is `regression` by default. A case counts when its record in the base run or in the head run has the tag.
2. **A case ended in error.** A case that passed or failed in the base run ended in `error` in the head run, for example `2 cases ended in error in head (c, d)`. The tags do not matter. An `error` takes a case out of both pass rates, so no rate shows it. When every case errors, as after an outage of the model host, no rate is left to compare, and without this reason the gate would pass. A case that had an `error` in the base run too does not count, and neither does a case that was `skip`, `xfail` or `xpass` in the base run.
3. **A set check changed.** A set check changed from `pass` to `fail` or `error`. A set check that only one run has is not compared.
4. **The trial pass rate fell (the interval rule).** The 95% interval of the change of the trial pass rate (`rateDifference(head, base)`) is below 0. The rate covers the cases that passed or failed in both runs. An interval that includes 0 is not a regression.
5. **The head run stopped early.** The `RunCompleted` event of the head run has `stoppedBy`. The cases that did not run cannot show a regression, so a run that did not run everything does not pass. A base run that stopped early does not count.
6. **A gated case was removed.** A case that passed or failed in base, with a tag that `--gate-flips` covers, has no result in head: `1 case tagged regression removed (guard)`. The default tag is `regression`. The rates still use only shared cases.
7. **The head run is partial.** It has fewer case results than `RunStarted.dataset.size`, even when `summary.ok` is true and no `stoppedBy` is set: `1 of 4 cases ran in head`. A name filter such as `vitest -t a` can write such a run. A partial base does not count.
8. **The head cost is over the limit or unknown.** With `--max-cost`, the latest completed head run must have a known cost for every trial, and its total must not exceed the USD limit. The command fails even without `--fail-on-regression`. It applies to head-only series and with `--allow-missing-base`.

Any other case that changed from `pass` to `fail` is **flipped**. The output lists it, and the gate passes. The pass rate of a tag, an improvement and a series that only one side has never make an eval regress.

Why: a per-case majority of a few trials is a smoke signal, not a measurement, so one flipped case does not fail the gate unless you tagged the case or a set check covers it.

Be careful with `atLeast` on a small set of cases. A set check that you build with `rate(...).atLeast(x)` is a point rule: it compares the rate of one run with a fixed threshold, and it does not look at the interval. On a small set, one case that flips by chance moves the rate by a large step. So the check fails, and the gate fails, although nothing changed.

For example, take five covered cases that each pass a majority of 3 trials at 90% per trial. Each case passes 97.2% of the time, so `atLeast(1)` over the five fails in 13% of the runs of an unchanged prompt. Because the check must have passed in the base run, the gate fails in about 11% of the comparisons. The interval rule of reason 4 failed in about 2% of the same comparisons (in a seeded simulation of unchanged runs).

So prefer the interval rule: let reason 4 catch a fall of the pass rate. Use `atLeast` only on a set with many cases, or with a threshold below 1 that you took from the low bound of the 95% interval of a baseline (`wilson(passes, n).low` in `@trialkit/core`), not from the rate of one run. Give the tag `regression` only to the few cases that must never fail.

`--gate-flips` changes reasons 1 and 6, and `--no-gate-rate` turns reason 4 off. Reasons 2, 3, 5 and 7 have no option, because an infrastructure error, a failed check and unfinished coverage must not pass.

```sh
trialkit compare eval-history eval-results --fail-on-regression                  # the default rule
trialkit compare eval-history eval-results --fail-on-regression --gate-flips all # the strict rule: every case that got worse fails the gate
trialkit compare eval-history eval-results --fail-on-regression --gate-flips regression,critical
trialkit compare eval-history eval-results --fail-on-regression --gate-flips none --no-gate-rate # only errors, set checks and stopped or partial runs fail the gate
```

`--gate-flips` takes tags, comma-separated, and the option can repeat. `all` and `none` are words of the option, not tags, and they stand alone. The command warns when no case has a tag that you list, so that a misspelled tag does not leave the gate open without a sign. `--no-gate-rate` turns reason 4 off, for example when you accept a lower rate on purpose and your set checks hold the floor. The options also decide which evals the output calls a regression, with or without `--fail-on-regression`.

### Example

The Markdown output for a prompt change. It renders as headings, lists and tables in a pull request comment or in `$GITHUB_STEP_SUMMARY`. Here, the case `refund-3` has the tag `regression` and changed from pass to fail, so the set check `no regressions` failed too. The case `general-2` flipped as well, but the change of the trial pass rate is within the noise, so it does not fail the gate. The judge rubric changed too:

```md
## trialkit compare

2 evals compared; 1 with a regression. Runs are paired by eval name and by the label model. A change is head minus base, in percentage points (pp), with its 95% interval.

### classify · openai:gpt-5.2

Regression: 1 case tagged regression changed from pass to fail or error (refund-3); 1 set check changed from pass to fail or error (no regressions).

- Base: run f14a308b-e487-48d1-b2bb-82f2c583bee8, started 2026-10-30 14:05 UTC, the latest completed of 2 runs
- Head: run e86dd6f0-cac7-44c2-b472-35b6b1620f93, started 2026-10-31 10:30 UTC
- Labels that differ: commit 879b9a0 → 1c2d3e4; prompt triage@4+879b9a → triage@5+1c2d3e

⚠ The runs may not compare:

- judge tone prompt hash: sha256:15163b3a5520… → sha256:30498effa1fe…

3 cases changed outcome (outcome, passed / counted trials), regressions first:

| Case      | Base       | Head       | Kind                  |
| :-------- | :--------- | :--------- | :-------------------- |
| refund-3  | pass (3/3) | fail (1/3) | regression            |
| general-2 | pass (3/3) | fail (1/3) | flipped, within noise |
| billing-2 | fail (1/3) | pass (3/3) | improvement           |

1 set check changed outcome, regressions first:

| Set check      | Base | Head | Kind       |
| :------------- | :--- | :--- | :--------- |
| no regressions | pass | fail | regression |

Trial pass rate (passed / counted trials), over the 12 cases that passed or failed in both runs:

| Scope          |           Base |           Head |           Change (95% CI) |
| :------------- | -------------: | -------------: | ------------------------: |
| All cases      |  94.4% (34/36) |  88.9% (32/36) |   -5.6 pp (-20.3 to +8.7) |
| Tag billing    |  83.3% (10/12) | 100.0% (12/12) | +16.7 pp (-10.4 to +44.8) |
| Tag general    | 100.0% (12/12) |  83.3% (10/12) | -16.7 pp (-44.8 to +10.4) |
| Tag refund     | 100.0% (12/12) |  83.3% (10/12) | -16.7 pp (-44.8 to +10.4) |
| Tag regression |   100.0% (3/3) |    33.3% (1/3) |  -66.7 pp (-93.9 to +5.9) |

Case pass rate (passed / counted cases):

| Scope          |          Base |          Head |             Change (95% CI) |
| :------------- | ------------: | ------------: | --------------------------: |
| All cases      | 91.7% (11/12) | 83.3% (10/12) |    -8.3 pp (-37.3 to +21.3) |
| Tag billing    |   75.0% (3/4) |  100.0% (4/4) |   +25.0 pp (-28.1 to +69.9) |
| Tag general    |  100.0% (4/4) |   75.0% (3/4) |   -25.0 pp (-69.9 to +28.1) |
| Tag refund     |  100.0% (4/4) |   75.0% (3/4) |   -25.0 pp (-69.9 to +28.1) |
| Tag regression |  100.0% (1/1) |    0.0% (0/1) | -100.0 pp (-100.0 to +12.2) |

### extract · openai:gpt-5.2

No regression.

- Base: run 913f5c16-6535-41c2-83d1-0cb44e219622, started 2026-10-30 14:06 UTC
- Head: run aca7ea47-a09b-4b07-8785-94577fc7c295, started 2026-10-31 10:31 UTC
- Labels that differ: commit 879b9a0 → 1c2d3e4

No case changed outcome.

Trial pass rate (passed / counted trials), over the 6 cases that passed or failed in both runs:

| Scope     |           Base |           Head |         Change (95% CI) |
| :-------- | -------------: | -------------: | ----------------------: |
| All cases | 100.0% (18/18) | 100.0% (18/18) | 0.0 pp (-17.6 to +17.6) |

Case pass rate (passed / counted cases):

| Scope     |         Base |         Head |         Change (95% CI) |
| :-------- | -----------: | -----------: | ----------------------: |
| All cases | 100.0% (6/6) | 100.0% (6/6) | 0.0 pp (-39.0 to +39.0) |

### Not compared

- summarize · openai:gpt-5.2: no run in base
```

### Post the comparison to a pull request

Get the base from where you keep the history (see below), for example the files on the `eval-history` branch. This job step compares and posts the comparison, also when the comparison found a regression:

```yaml
- run: trialkit compare eval-history eval-results --format markdown --out comparison.md --fail-on-regression
- if: always() && hashFiles('comparison.md') != ''
  run: gh pr comment "$PR_NUMBER" --body-file comparison.md
  env:
    GH_TOKEN: ${{ github.token }}
    PR_NUMBER: ${{ github.event.pull_request.number }}
```

### The first pull request

The first pull request has no history yet: the base directory does not exist, or it has no run. Then `trialkit compare` exits with code 2 for a path that does not exist, and with code 1 for a directory without runs, so the job fails before anyone has a baseline. Add `--allow-missing-base`:

```yaml
- run: trialkit compare eval-history eval-results --allow-missing-base --format markdown --out comparison.md --fail-on-regression
```

With the option, a base that does not exist, or that has no run (of the `--eval`), is no error. The command writes a notice and a comparison that says nothing was compared. It exits with code 0 unless a `--max-cost` gate fails on head. Add the results of this run to the history (see [Keep the history](#keep-the-history)), so that the next pull request has a base.

The option excuses a base without runs only. A head without a run still fails (exit code 1, or 2 for a path that does not exist), and so does a base that has runs and no completed run. A wrong base path passes with the notice too, so read the notice in the job log, and take the option out when you want a wrong path to fail.

### Compare two configs of one history

One history can hold the runs of production and of a candidate config. Give the history as `<base>` and as `<head>`, and choose the runs of each side by config. The command reads the path once.

```sh
trialkit compare eval-results eval-results --by config \
  --base-config sha256:0123456789ab --head-config model=gpt-5.3 --fail-on-regression
```

`--base-config <match>` and `--head-config <match>` keep only the runs of their side whose config matches. Both are optional, and each can repeat: a run must match all the options of its side. Then the command goes on as before, and the latest completed run of each side stands for it (`the latest completed of 2 runs`). `<match>` is one of:

- a config hash: `sha256:` and hex digits, the whole hash or its start (`sha256:0123456789ab` or `sha256:01`). A short hash as a report shows it, with its `…`, works too.
- `<field>=<value>`: `model=gpt-5.2`, a nested field `responseSchema.additionalProperties=false`, or a list as its JSON, `stop=["###"]`. The field is split at the first `=`. The value is read in this order:
  - A short hash as a report shows it, `sha256:`, 12 hex digits and `…`: the field whose text is too long to show (more than 40 characters, or with a line break) and has this short hash (`systemPrompt=sha256:8ed18d338ee2…`).
  - JSON: that JSON value, with its keys in any order. `maxOutputTokens=400` is the number 400, `stop=null` is `null`, `stream=true` is `true`, and `effort="1"` is the string `1`.
  - Any other text: that string, as it is. `model=gpt-5.2` is the string `gpt-5.2`.

  So write a string that is also JSON (`1`, `true`, `null`) with its quotes, and quote the option for your shell: `--base-config 'effort="1"'`. A string with the text of a short hash needs its quotes, too.

With one of the options, `--by config` (the whole config hash) is ignored, because the two sides differ in config on purpose. So `--by config` pairs production and candidate by eval name only, and `by` in the JSON output lists the other names. `config.<path>` names stay, and pair runs by the value of that field. So `--by config.model --base-config effort=low --head-config effort=high` compares low and high effort for each model, and a model that only one side has is listed under **Not compared**.

The default `--by model` is unchanged. A history without a `model` label that has two completed runs of the chosen config on a side stops with `cannot choose a run`, as before: write `--by config`, `--by=` or `--by config.model`.

| Problem                                               | Exit code | Message                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No run of a side matches                              | 1         | `trialkit: no run of eval "triage" in eval-results matches --base-config model=gpt-9; the config hashes are: sha256:8ed1…, sha256:1a81…` (up to 5; a hash is in full when two short hashes are the same), or `…; no run has a config`. `--allow-missing-base` does not cover it. No output is written.     |
| Only runs that did not complete                       | 1         | `no completed run in <path>`                                                                                                                                                                                                                                                                               |
| A hash start that matches 2 or more configs of a side | 2         | `trialkit: --base-config sha256:ab matches 2 configs in eval-results: sha256:ab12…, sha256:ab34…. Give more digits.` A hash is in full when two short hashes are the same.                                                                                                                                 |
| A text that is neither a hash nor `<field>=<value>`   | 2         | `trialkit: --base-config must be a config hash (sha256: and its first digits) or <field>=<value>, got "model". A <value> that is JSON means that JSON value (x=1 is the number 1, x="1" the string 1); any other <value> is a string (x=low).` So are `=x`, `.a=x`, `a..b=x`, `sha256:` and uppercase hex. |
| A JSON value that no config can hold                  | 2         | `trialkit: --base-config x="\ud800": the value is JSON that no config can hold (…)`. A string with a lone surrogate is one.                                                                                                                                                                                |
| The option given to `report`                          | 2         | `--base-config is an option of compare, not of report`                                                                                                                                                                                                                                                     |

`--eval` and the config options combine.

## Keep the history

Each run writes `<eval name>.<run id>.jsonl`. The run id is unique, so you can merge the files of many runs into one directory and nothing is overwritten. A run that is in two files is read once. Keep the files in one of these places:

- **A git branch.** Commit the new files to a branch that holds only results, for example `eval-history`. The history is versioned and works offline. The CI job needs permission to push.

  ```sh
  git fetch origin eval-history && git worktree add eval-history origin/eval-history
  cp eval-results/*.jsonl eval-history/
  git -C eval-history add . && git -C eval-history commit -m "eval results" && git -C eval-history push origin HEAD:eval-history
  trialkit report eval-history --format markdown >> "$GITHUB_STEP_SUMMARY"
  ```

- **CI artifacts.** Upload `eval-results/` as an artifact in each run. To report, download the artifacts of the runs that you want into one directory (for example with `gh run download <run id> --dir eval-history`). Artifacts expire, so this keeps a recent history only.

- **A bucket.** Copy the files of each run to object storage, and copy them back to report:

  ```sh
  aws s3 cp eval-results/ s3://my-bucket/eval-history/ --recursive
  aws s3 sync s3://my-bucket/eval-history/ eval-history/
  trialkit report eval-history
  ```

## Library

The same steps are functions:

```ts
import { writeFile } from 'node:fs/promises';
import {
  compareRuns,
  readHistory,
  readTrials,
  renderComparison,
  renderReport,
  summarizeHistory,
} from 'trialkit';

const { runs, warnings } = await readHistory(['eval-history']);
const summary = summarizeHistory(runs, { by: ['model'], last: 30 });
await writeFile('report.html', renderReport(summary, 'html', await readTrials(summary)));
await writeFile('summary.md', renderReport(summary, 'markdown'));

const head = await readHistory(['eval-results']);
const comparison = compareRuns(runs, head.runs, { gateFlips: ['regression', 'critical'] });
await writeFile('comparison.md', renderComparison(comparison, 'markdown'));
if (comparison.regressed || comparison.evals.length === 0) process.exitCode = 1; // as the command does
```

`summarizeHistory(runs, options)` and `compareRuns(base, head, options)` take these options:

| Option      | Function           | Meaning                                                                                                                         | Default                                           |
| ----------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `by`        | `summarizeHistory` | The names whose values make a series: labels, `config` and `config.<path>`.                                                     | `['model', 'prompt']`                             |
| `mark`      | `summarizeHistory` | The labels whose changes inside a series are marked.                                                                            | `['prompt']` when `by` has no `prompt`, else none |
| `evalName`  | `summarizeHistory` | Keep only the runs of this eval.                                                                                                | all evals                                         |
| `since`     | `summarizeHistory` | A `Date`. Keep only the runs that started at or after it.                                                                       | no limit                                          |
| `last`      | `summarizeHistory` | Per series, keep only the latest n runs (an integer >= 1). Applied after `since`.                                               | no limit                                          |
| `by`        | `compareRuns`      | The names whose values pair the runs: labels, `config` and `config.<path>`. A run without the label or field has the value `-`. | `['model']`                                       |
| `gateFlips` | `compareRuns`      | `'all'`, `'none'` or a non-empty list of tags: the cases that fail the gate when they change from pass to fail or error.        | `['regression']`                                  |
| `gateRate`  | `compareRuns`      | `false`: a fall of the trial pass rate does not make an eval regress.                                                           | `true`                                            |
| `maxCost`   | `compareRuns`      | A finite non-negative USD limit for the head run. Unknown cost is a regression.                                                 | no cost gate                                      |

Both results are plain JSON: `trialkit report --format json` and `trialkit compare --format json` write them. To compare one eval, filter the runs of `compareRuns`: `runs.filter((run) => run.evalName === 'classify')`. The library has no selection by config: filter the runs by `config` and `configHash` before `compareRuns`.

`compareRuns` throws a `RangeError` for a `gateFlips` that is not valid, and a `TypeError` for a `gateRate` that is not a boolean. The message names the option. It throws an `Error` when a side has several completed runs of a series and no run has a value for any `by` label (see [Compare](#compare)): the message names the side, the eval, the runs (their ids and files) and the labels. An empty `by` does not throw.

The result of `compareRuns` has `by`, `gate`, `evals`, `notCompared` and `regressed`.

- `gate` is the rule that it used: `{ flips, rate, maxCost? }`. `maxCost` is absent when no limit was given.
- `evals` holds one comparison per series, with `name`, `key`, `base`, `head`, `differences`, `cases`, `rates`, `tags`, `flips`, `checkFlips`, optional `usage` and `metrics` changes, and `regression`.
- An entry of `differences` for a config field is `{ kind: 'config', name: 'model', base: 'gpt-5.2', head: 'gpt-5.3' }`. `name` is the field, or `hash`, and each value is the text that the output shows (a short hash for a long value). `DifferenceKind` includes `'config'`.
- Each entry of `flips` has a `kind`: `regression`, `errored`, `flipped`, `improvement` or `change`. `checkFlips` lists the set checks whose outcome differs, with the same kinds except `errored` and `flipped`.
- `regression` is null, or it has one finding for each reason: `cases` (the ids of the cases that a gated tag covers and that changed from pass to fail or error), `errored` (the ids of the cases that passed or failed in the base run and ended in `error` in the head run, whatever their tags), `checks` (the names of the set checks that changed from pass to fail or error), `trialPassRate` and `stoppedEarly` (each true or false).
- A series that cannot be compared is in `notCompared`, with the state of each side (`completed`, `incomplete` or `none`). For two completed runs with no case to compare, it has the ids of the cases that explain it.

`cases` of a comparison has `compared` (the cases in both runs that were compared), `uncounted` (the ids of the compared cases that did not pass or fail in both runs), `inputChanged` (the ids of the cases in both runs whose `inputHash` differs, sorted: they have no flip, no rate and no tag), `onlyBase` and `onlyHead`. A case of a `HistoryRun` has the optional `inputHash`. A series in `notCompared` that has two completed runs but no case to compare has `cases` with the same lists, except `compared`. Its `uncounted` has the cases that both runs have with the same input, and that did not pass or fail in both runs.

`renderReport(summary, format, trials)` writes `'html'` (default) or `'markdown'`. With the `trials` that `readTrials` returns, HTML has a page for each run, and both formats show recorded tool calls. Without them, HTML has no run pages and Markdown has no tool calls. `renderComparison(comparison, format)` writes `'text'` (default) or `'markdown'`. Any other format throws a `RangeError`. For JSON, use `JSON.stringify`.

`readHistory(paths)` reads files and directories as the commands do. It reads them with `readRuns` of `@trialkit/core/node`, and it also checks the fields that the reports read. It returns the `runs` and the `warnings`. A `HistoryRun` has `config?: Record<string, unknown>` and `configHash?: string`, and `readHistory` skips a run with an invalid `config` or `configHash`, with a warning. A warning names the file, and the line when it is about one line. A file gets a warning for each of its first 3 invalid lines (a line that is not a valid event, or an event after `RunCompleted`, as in a file that holds its run twice) and one count for the others. Other warnings tell about an empty or unreadable file, a run without its `RunStarted` event, and a run that an earlier file has too. It throws for a path that does not exist; the commands check the paths first and exit with code 2. The package is ESM only: use `import`.

`readTrials(summary)` reads the trials of the runs in the summary, for HTML run pages and Markdown tool calls. It reads the files again with the checks of `readHistory`, and it asks `readRuns` for the `run` attachments, which `readHistory` leaves out. It returns a `Map` by run id, of a `Map` by case id, of the trials of the case. A trial has its `trial` number, `outcome`, `scores`, an `error` (`<name>: <message>`) when it has one, its projected `toolCalls` when it recorded spans, and its `run` (`input`, and `output` when the task returned) when the file has the attachment. It keeps the runs of the summary only, so `since` and `last` bound memory. A trial that `readHistory` skipped is not in the result. It throws when a file is gone since `readHistory` read it.
