# @trialkit/cli

Command line for trialkit. `trialkit report` reads the JSON Lines files of many eval runs and shows how the results change over time. Per eval and series (for example per model and prompt version), the report shows:

- the trial pass rate of each run as a trend, with 95% intervals;
- a histogram of case consistency and a histogram of the values of each scorer;
- the latest run, the cases that changed outcome since the run before it, and the runs that did not complete.

Formats: one self-contained HTML file, Markdown (for `$GITHUB_STEP_SUMMARY` or a pull request comment), or JSON.

## Install

Pre-release: nothing is published yet, so this command works after the first release.

```sh
npm install --save-dev @trialkit/cli @trialkit/core
```

Node.js 22.12 or later. ESM only. The package has no dependencies; `@trialkit/core` is a peer.

## Record each run

Write one file per run with `jsonlFile({ dir })`, and add labels that tell what the run used:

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

## Report

```sh
trialkit report eval-history                      # HTML: trialkit-report.html
trialkit report eval-history --by model --last 30 # one series per model, prompt changes marked
trialkit report eval-history --format markdown >> "$GITHUB_STEP_SUMMARY"
```

`trialkit report <paths...>` reads each file path, and the `.jsonl` files under each directory (also in subdirectories). It skips invalid lines and files with a warning on stderr, for example an empty file or a last line that a stopped process cut off.

| Option            | Meaning                                                                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--by <labels>`   | The labels whose values make a series, comma-separated. Default: `model,prompt`. `--by=` gives one series per eval.                                                               |
| `--mark <labels>` | The labels whose changes inside a series get a mark. Default: `prompt` when `--by` does not contain `prompt`. `--mark=` marks nothing.                                            |
| `--eval <name>`   | Report only this eval.                                                                                                                                                            |
| `--since <date>`  | Use only the runs that started at or after this ISO 8601 date or date-time. Without a time zone, a date is UTC and a date-time is local time. Write `Z` or an offset to be exact. |
| `--last <n>`      | Per series, use only the latest n runs (after `--since`). Incomplete runs count.                                                                                                  |
| `--format <f>`    | `html` (default), `markdown` or `json`.                                                                                                                                           |
| `--out <file>`    | The output file, or `-` for stdout. Default: `trialkit-report.html` for HTML, stdout for Markdown and JSON.                                                                       |
| `-h`, `--help`    | Show the usage text and exit with code 0.                                                                                                                                         |

Exit codes: 0 when the report is written, 1 when no run matches or an error occurs, 2 for invalid arguments.

### What the numbers mean

- **Series**: the runs of one eval that have the same values of the `--by` labels. A missing label shows as `-`. Runs are in the order of their start time.
- **Case pass rate**: `pass / (pass + fail)` over the cases of a run; `error`, `skip`, `xfail` and `xpass` cases are not in it. **Trial pass rate**: passed trials / (passed + failed trials), over the trials of all cases of a run; error trials are not in it. Each rate has its 95% Wilson interval.
- **Error trials**: the trials that ended in `error` (a timeout, a 5xx). They tell you about infrastructure, not quality.
- **Incomplete run**: a run without `RunCompleted` (the process stopped, or the file is cut off). The report lists it, but it is not in the trend, the histograms or the flips.
- **Dataset or policy change**: the dataset hash, or the trial policy (`attempts`, `verdict`, `earlyStop`, `errorRetries`, compared as canonical JSON), differs from the previous completed run of the series. The rates do not compare, so the HTML trend marks the run with a hollow diamond and a dashed line and breaks the series line there. The tables and the Markdown flag it, for example `policy changed: attempts 3 → 5`.
- **Label change**: a `--mark` label differs from the previous completed run of the series. The trend shows a dotted line with the new value. Use it to see how one model does as the prompt changes.
- **Case consistency**: per case, the trial pass rate over all completed runs in the window, in 6 bins: 0%, (0, 25%], (25%, 50%], (50%, 75%], (75%, 100%), 100%. At 0% and 100% the subject gives the same result each time.
- **Score distribution**: per scorer (`name@version`), the values of all trials of the completed runs in the window, in 10 bins: [0, 0.1), …, [0.9, 1].
- **Flips**: the cases in the latest completed run and in the completed run before it whose outcome is different.

Dataset, policy and label changes, and flips, compare with the run before, also when that run is outside the window. The Markdown table lists the changes in the window per series. The HTML trend starts its y axis 10% below the lowest interval bound (rounded down to 10%), and says so on the axis. The Markdown sparkline uses a fixed scale from `▁` (0%) to `█` (100%), so rows compare.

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
import { readHistory, renderHtml, renderMarkdown, summarizeHistory } from '@trialkit/cli';

const { runs, warnings } = await readHistory(['eval-history']);
const summary = summarizeHistory(runs, { by: ['model'], last: 30 });
await writeFile('report.html', renderHtml(summary));
await writeFile('summary.md', renderMarkdown(summary));
```

`summarizeHistory` takes `by`, `mark`, `evalName`, `since` (a `Date`) and `last`. Its result is plain JSON: `trialkit report --format json` writes it.

`readHistory(paths)` reads files and directories as the command does. It throws for a path that does not exist; the command checks the paths first and exits with code 2. The package is ESM only: use `import`.
