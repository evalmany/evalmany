# CLI output

The output contracts of `compare` and `report` that both CLIs share, and the fixtures that pin them. The [CLI README](../packages/cli/README.md) has the commands and options.

## Output formats

- `report` defaults to HTML and writes `evalmany-report.html` unless `--out` is set.
- Markdown and JSON default to stdout.
- `--out -` writes any format to stdout.
- Both CLIs read [report, compare and why help](fixtures/cli/help.txt) from the same text.

## Shared rules

- **Case coverage.** A run can hold fewer case results than `dataset.size`: a filtered, stopped or sampled run. `report` says so for the latest completed run of a series, in the Cases cell (HTML and Markdown) and in the `Latest completed run` line of `--tags` (text and Markdown): `1 of 4 cases ran`. A run whose recorded sample is smaller than the dataset says `sample of 2 of 4 cases` instead, and `1 of 2 cases ran, sample of 2 of 4 cases` when not all of the sample ran. The `report-coverage-*` rows of [report-cases.json](fixtures/cli/report-cases.json) pin both CLIs.
- **Changed inputs.** Reports list known changed inputs in `flips.inputChanged`, apart from same-input outcome flips. Case consistency starts a new input segment when two known hashes differ; an absent hash alone does not prove a change. `fixtures/cli/case-input-change.jsonl` pins report and comparison behavior.
- **Score names.** Score samples keep raw names and versions apart: each run's `scores` maps name to version to values. Distribution labels join the original name and version with `@`. When labels collide, escape `%` as `%25` and `@` as `%40` within both components of each conflicting identity. Also escape a literal label that an escaped one shadows, until labels are unique. Other labels keep their characters. `fixtures/cli/scorer-identity.jsonl` and `fixtures/cli/scorer-labels.json` pin aggregation and collision-aware labels.
- **Tag rates.** Tag names come from cases in the two selected runs, except known input changes, and include removed, added and uncounted cases. Only counted comparable cases that carry a tag on both sides contribute observations. JSON keeps empty cohorts with unavailable rates; human rate tables omit them. `fixtures/cli/tag-rates.json` pins these cases.
- **Workflow summaries.** A generated-workflow summary has at most 1 MiB of UTF-8, including the final newline. `_write-summary <input> <summary>` keeps whole lines where possible, never splits a UTF-8 character, and reserves a truncation notice that points to the separately uploaded comparison artifact. The input file stays unchanged. `fixtures/cli/summary-byte-budget.json` pins multi-byte boundaries for both CLIs and the standalone action.
- **Option errors.** An unknown option, a missing value or a misplaced option exits 2 with `evalmany: <error>`. The error names the option as typed, never its value: `Unknown option '--x'`, `Option '--k' argument missing`, `--last is an option of report, not of compare`. A misplaced option of `compare` or `report` is named before `--run`. `fixtures/cli/option-errors.json` pins the wording for both CLIs.
- **Equal-looking costs.** A failed cost comparison whose normally rounded operands look equal shows the shortest round-trip binary64 values instead, in paired and unpaired diagnostics.
- **Histogram snapping.** Score histogram snapping covers a few binary64 ULPs near a boundary, as `usage-and-rates.md` specifies. It is not a decimal tolerance band.

## Compare sampled runs

Compare over the recorded ids of a sample that dropped cases. A plan that kept
every case pairs as a full run. If both completed runs dropped cases, their id
lists must match in order; different seeds or limits do not matter. If those
lists differ, exit 2 without a verdict and ask for matching lists or a full run.

For a reduced sample, ignore results outside its list and use its length as the
coverage baseline. If neither side dropped cases, compare additions and removals
as usual and require results for any full case list the run recorded. Coverage
for a full baseline uses [counted verdicts](usage-and-rates.md#outcomes-and-evidence),
whether or not it recorded a no-drop plan. An explicit skip satisfies plan
completeness but adds no counted verdict.

Count distinct case ids, not result rows. A missing planned result fails the
coverage gate even when the ratio meets its floor. A case without a counted
verdict does not count as compared. The `--gate-flips` rule for lost verdicts
applies to selected cases that skip, including a tag recorded only on the head's
case completion. A paired series with a reduced cohort and zero comparable
verdicts fails the coverage gate even if another series compares. Older full
histories need no tag evidence to select the comparison scope.

If the base has never recorded a series, its sampled head is not compared. Report
the sample with a baseline and compared count of zero and a null coverage ratio.
Missing selected head results, stops, errors and cost limits still use the normal
unpaired gate rules. When nothing compares, `--allow-missing-base` is still
required unless another explicit exception applies.

For invalid `RunStarted.sample`, see [History validation](#history-validation).

Case flips and errors, case and trial rates, tag rates, pass@k and paired verdicts
use the scoped cases. Compare trial metric means only over the cases that supplied
counted verdicts on both sides and have matching inputs. The history associates each
trial metric value with its case id. When a metric has values but no case ids, do not
use those values for a comparison; name the affected metric and side. Set checks and
usage still describe the recorded runs.
JSON includes `sample: {cases, seed, total, ids}`. Take the effective reduced sample
if either run dropped cases; prefer the head when both did. Otherwise take the
head's recorded plan if present and the base's if not. Text and Markdown show `sample of S of T cases
(seed "SEED"); N compared`, with `S` the number of ids, the seed as a JSON string,
and `N` the comparable verdict count. [Shared comparison cases](fixtures/cli/sampling.json)
pin the outcomes.

## HTML report

Both CLIs fill [report-v1.html](report-v1.html) from the same summary returned by
`report --format json` and the trial evidence read from the selected runs' source JSONL.
The page has inline CSS and SVG, no JavaScript, and no external assets.
[The shared golden](fixtures/cli/expected/report-html.html) pins the bytes, including chart
coordinates, series colors, histogram bins, run links and escaped history text.

The template has four fragments, separated by `<!-- fragment -->`. Fill `{{name}}`
slots in one pass with escaped text or markup made from escaped values.

| Fragment     | Slots                                                                                                                                    |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Page         | `overview`, `navigation`, `attention`, `empty`, `evaluations`, `runs`, `omissions`                                                       |
| Eval section | `index`, `name`, `datasets`, `warnings`, `trend`, `legend`, `marks`, `latest`, `details`, `consistency`, `scores`, `flips`, `incomplete` |
| Run page     | `anchor`, `index` (parent eval), `heading`, `checks`, `cases`                                                                            |
| Size notice  | None. It replaces output that would exceed 10 MiB.                                                                                       |

Builds copy the template into each distribution. Keep its whitespace and the golden's
whitespace unchanged when formatting other files.

The trend plots completed runs with counted trials.

- The x axis is the range of their UTC start times; show one tick for one instant, otherwise five equally spaced ticks.
- Offset each series horizontally by its distance from the middle series times the smaller of 4 and 24 divided by the series count.
- The y axis starts one tenth below the lowest Wilson bound (or point if no bound), rounded down to a tenth and clamped at zero.
- Draw intervals only when present.
- Break the line on dataset or trial policy changes; draw a dotted line on marked label changes.
- The same series name has the same color throughout the page, using display order.
- Histograms scale bar heights by bin share, relative to the largest share across series for consistency or across series for the same scorer for scores.
- Round SVG coordinates to one decimal place as `Math.round(x * 10) / 10`.

Use ECMAScript binary64 number text for recorded numbers in the HTML.

- A JSON value in trial evidence prints a nonfinite number as `null`; string values such as `"Infinity"` stay strings.
- Read an integral log sequence, including `1.0`, as an integer.
- [`report-html-numbers.json`](fixtures/cli/report-html-numbers.json) pins numeric display, the order of chart rounding, and the SHA-256 of each complete page.

### Needs attention

Under the report header, **Needs attention** links to evals with an unsuccessful or interrupted run, or a failed or errored case or set check.

- It links directly to interrupted runs and to failed or errored set checks.
- A set-check link names the check and its outcome and reason.
- The run page shows that evidence at the link's target.

Link directly to each case with a recorded `fail` or `error` outcome.

- Label a case `regression` instead of `fail` when the series' flips record a change from pass to fail.
- A changed input and an error are not regressions.
- For an interrupted run, also show cases with recorded `fail` or `error` trials.
- Label those trial outcomes separately from the case outcome.
- Do not infer a case outcome when no case completion was recorded.
- Never link to a case with an `xfail` outcome.
- Each case link names the eval, case, outcome and run id.

Show up to five links to evals, interrupted runs and set checks.

- Use the remaining slots for case links, up to 10 links in total.
- Put case or trial errors first, then interrupted cases with a failed trial, then other failures, then regressions.
- Within each priority, use eval and series order, newest run first in a series, and event order within the run.
- Put eval links before their run and check links.
- If links remain, show `and k more`, where `k` counts links not shown.
- Omit the section when there are no links.

An eval uses `eval-N` and a run uses `run-N`.

- Use `run-N-check-M`, `run-N-case-M`, and `run-N-unfinished-M` for set checks, completed cases, and cases without a verdict, respectively.
- `M` is the zero-based index in check completion, case completion, or trial evidence order within that group.
- These ids contain no history text.
- CSS shows the parent run page when a link targets its evidence.

## Tag report

`report --tags <prefix>` replaces the history report with a table of the cases of the latest completed run of each series, grouped by tag. It answers "how often does a case with this tag fail?" for tags such as `rt:prompt-injection`, `billing` or `regression`. For `rt:` tags, the fail rate is the attack success rate.

- The runs are the ones that `report` selects: `--by`, `--eval`, `--since` and `--last` apply. A series without a completed run has no row.
- The prefix is non-empty (`--tags needs a non-empty prefix`, exit 2) and case-sensitive. A tag matches when it starts with the prefix. A case with several matching tags counts in the row of each.
- `--format` is `text` (default), `markdown` or `json`; `--out` defaults to stdout. The HTML report is a history page with a fixed template, and this table describes one run per series, so `--format html` exits 2: `--tags needs --format text, markdown or json, got "html"`. `--mark`, `--k` and `--open` also exit 2: `--tags does not take --mark`. `text` is a format of `--tags` only.
- When no selected run completed, nothing is written, stderr says `evalmany: no completed run in the selected runs` and the exit code is 1. When a run completed and no case of a latest completed run has a matching tag, nothing is written, stderr says `evalmany: no case has a tag starting with "rt:"` (the prefix as a JSON string) and the exit code is 1. The messages for no runs are those of `report`.

A row holds, for one eval, series and tag:

| Field           | Meaning                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `cases`         | Cases with the tag, whatever their outcome.                                                                                   |
| `decided`       | Cases with a counted verdict (`pass` or `fail`).                                                                              |
| `errors`        | Cases that ended in `error`.                                                                                                  |
| `passRate`      | `pass / decided`, with the Wilson 95% interval of [usage-and-rates.md](usage-and-rates.md#rates). `null` when `decided` is 0. |
| `failRate`      | `fail / decided`, with its own Wilson interval. `null` when `decided` is 0.                                                   |
| `trialPassRate` | The share of counted trials of the decided cases that passed, with its Wilson interval. `null` unless the trials are fixed.   |
| `trialFailRate` | The share of those trials that failed, with its Wilson interval. `null` unless the trials are fixed.                          |

A pass rate is a `RateEstimate`: `passes`, `n`, `rate`, `low` and `high`. A fail rate has the same fields with `fails` (the failing count) in place of `passes`. The trials are fixed when the run has `trials > 1` and no early stop: with `earlyStop` the cases ran different numbers of trials. A run with one trial has no trial rates, because they equal the case rates. Counts are added as in [Count safety](#count-safety).

JSON is `{ "prefix", "by", "series" }`. `series` lists the eval and series in the order of the report, each as `{ "eval", "key", "runId", "time", "tags" }` with `tags` sorted in display order. A series whose run does not cover its dataset also has `"coverage": { "ran", "planned", "total" }`, before `tags`; `planned` is the length of its sample, or else `total`. A series that has no matching case is left out.

Text and Markdown write a title, `Tags starting with "rt:"` (the prefix as a JSON string), then for each series a heading (the eval and the values of its key, as in the report), a paragraph `Latest completed run: <time> UTC, <runId>` and a table with the columns Tag, Cases, Decided, Errors, `Pass rate (95% CI)`, `Fail rate (95% CI)` and `Trial fail rate (95% CI)`. A table leaves out the `Trial fail rate (95% CI)` column when its rows have no trial fail rate. A rate shows as in the report (`85.0% (78.1–90.2%)`), and `–` when it is `null`. A last paragraph says: `Fail rate: the share of decided cases that failed.` and, when any table has the trial column, ` Trial fail rate: the share of counted trials that failed.` The `report-tags-*` rows of [report-cases.json](fixtures/cli/report-cases.json) pin the three formats, and the `--tags` rows of [option-errors.json](fixtures/cli/option-errors.json) pin the errors.

## Cases from trace exports

`cases from-traces <paths...> --out <file> (--redact <module> | --no-redact)` reads trace
exports and writes a new `.yaml`, `.yml` or `.jsonl` case file and a separate
`<name>.evidence.jsonl` file. It does not overwrite either file. If evidence cannot be
written, it removes the case file it just created. Use the explicit `--no-redact` option
only when it is safe to keep the trace data as recorded. `--redact` loads a local module:
export a default function in TypeScript/JavaScript or define `redact(content)` in a Python
file. Both receive and return the trace content described in [the trace contract](traces.md),
including skipped trace IDs and reasons. The command prints only a count of skipped traces.

If the hook throws or returns invalid content for a kept or skipped trace, the command
prints `evalmany: --redact failed for trace #N` to stderr, exits 1 and writes neither file.
`N` is the 1-based position among traces returned by the reader, before filtering or sorting.
The diagnostic contains no trace ID, skip reason or exception text.

With `--redact`, trace reader warnings name the source file and line when known,
and an invalid field or problem category. They omit rejected values, trace IDs, and
raw attribute or content data. Warnings occur before the redactor can see the data.

`--error`, repeated `--attribute <key=value>` and repeated `--score-below <name=number>`
are optional, and all filters must match. Attribute values parse as JSON when possible;
score thresholds must be finite. `--input` and `--output` default to `input.value` and
`output.value`. `--existing <file>` excludes inputs in that case file. `--limit` defaults
to 50 and takes a positive safe integer. The newest traces come first.

The command exits 0 when it writes cases, 1 when there are no new cases or an operation
fails, and 2 for invalid options or a missing optional cases package (`@evalmany/cases` or
`evalmany-cases`). [The shared fixture](fixtures/cli/cases-from-traces.json) pins selection,
output and exit codes.

## Generate case drafts

`cases generate <paths...> --base-url <url> --model <id> --out <file> (--redact <module> | --no-redact) [--count <number>] [--existing <file>] [--api-key-env <NAME>]` uses an OpenAI-compatible chat endpoint.

- Give the complete provider API base URL, for example `https://api.openai.com/v1`. Use an explicit `http://` or `https://` URL with a host. Evalmany appends `/chat/completions`, not a version segment.
- Use visible ASCII characters and no credentials, query, fragment or backslash.
- Use a host name, four decimal octets for IPv4, or a bracketed IPv6 address.
- Invalid URLs are option errors before the command reads sources or sends a request.
- `--api-key-env` defaults to `OPENAI_API_KEY` and takes a variable name matching `[A-Za-z_][A-Za-z0-9_]*`; the command does not show invalid values.
- An unset or blank key, or one with a character outside visible ASCII, is an option error.
- Diagnostics, including option parsing errors, use the [shared diagnostic scrubber](model-clients.md#diagnostic-redaction). For a valid visible-ASCII key, the scrubber removes the key only when it is at least 8 characters long.
- A diagnostic never shows the userinfo of a rejected `--base-url`.

Supply one or more nonempty paths to UTF-8 files or folders.

- An explicit file can have any extension.
- A folder contributes only its direct regular `.md` and `.txt` files, in file name order (UTF-16 code units).
- The request uses numbered document IDs, not paths or file names.
- `--redact` loads a local JavaScript module with a default function or a Python file with a `redact(text)` function.
- Each call receives the text of one document and must return non-blank text.
- Redaction must finish before any source text is sent.
- Use `--no-redact` only if it is safe to send the source unchanged.

`--count` defaults to 5 and accepts an integer from 1 to 100.

- `--existing` defaults to none.
- It reads a JSON Lines, YAML or TOML case file to exclude inputs already in that dataset.
- The existing file is not sent to the model.
- The draft can contain fewer cases than requested.
- The command writes one new `.yaml`, `.yml` or `.jsonl` file and never overwrites a file.
- If a draft case contains the selected key, the command identifies the case without the key, exits 1, and writes nothing.
- For YAML output, the command checks that `yaml` (npm) or `evalmany-cases[yaml]` (Python) is available before reading sources or sending a request.
- Review the draft before adding it to a dataset; the generated references are not ground truth.

The command exits 0 when it writes cases, 1 when no new cases remain or an operation fails, and
2 for invalid options or missing optional packages (`@evalmany/cases` and `@evalmany/judge` for
npm, `evalmany-cases` and `evalmany-judge` for Python). The [shared fake reply fixture](fixtures/cli/cases-generate.json)
pins generation, redaction, option errors and duplicate filtering.

## Local triage

`report --open` opens the HTML output file after the write succeeds.

- With HTML to stdout or a non-HTML format, it exits 2 and tells the user to choose an HTML file.
- The npm CLI uses `open` on macOS, `xdg-open` on Linux, and `System32/rundll32.exe` under `SystemRoot` on Windows.
- It resolves the file that was written and passes its absolute path as one argument without a shell.
- When opening fails, it exits 1 and names the report file; the report remains on disk.
- Python rejects `--open` with exit 2; open the written HTML file yourself or use the npm CLI.

`why <case> [paths...]` reads `eval-results` if no path is given.

- It finds the newest run (by start instant, then by run id in display order on a tie) with a start or completion for the exact case id.
- `--eval <name>` and `--run <id>` restrict the search by exact name or run id.
- No matching case exits 1 and lists up to five distinct case ids from the selected runs, by edit distance and then [display order](#display-order).
- Distance compares the first 300 Unicode code points by Levenshtein distance and adds the difference in remaining lengths.

### `why` output

- `why --format json` writes `{runId, evalName, caseId, outcome, reason?, verdict, trials, omittedTrials}`.
- A case with no completion uses `outcome: null`.
- `verdict` is the recorded trial verdict policy (`"all"`, `"majority"`, or `{"atLeast": n}`).
- Each trial has `{trial, outcome, scores, errorClass?, error?, attachments, omittedScores, omittedAttachments}`.
- A started trial without a completion has `outcome: null`.
- An `error` has `name` and `message`; `errorClass` is the recorded classification, never inferred.
- Each score has `{name, version, value, pass, reason?, judge?}`. `judge`, when recorded, identifies the judge and its reason is the score's recorded explanation.
- Attachments list names in recording order, never values.
- Trials sort by number; scores keep recording order.
- Show the first 20 of each list and count the rest in its `omitted…` field.
- Clip each string value after 300 Unicode code points and append `… (+N chars)`.
- Text is the default and shows the same evidence and omission counts. With neither `--eval` nor `--run`, one line names the other evals with this case id in display order and suggests `--eval`. JSON output does not change.
- `why` prints at most ten history warnings on stderr, then the number of additional warnings.
- Each warning is one line, clipped by the same character limit.

### Rerun command

At the end of a text `why` or Markdown `report`, print one POSIX shell command for the `fail` and `error` cases of the selected run (`why`) or newest run in the report window (`report`).

- Append it to the human-readable output, not HTML or JSON; for a file report, print it to stdout so the file stays unchanged; if the command does not fit the Markdown budget, print it to stderr.
- Print no command if a failed or errored case lacks a reliable selector, the runners or test files differ, or the command exceeds 4,096 UTF-8 bytes.
- Pass a literal relative file path (`./…`) and anchor and escape the full test names.
- Vitest uses a substring file filter; omit its hint if the selected run records a matching full name in another file whose path contains the target path, ignoring path case.
- Tests with the same full name can still run if they are unrecorded or if a nested Vitest project root lets a shorter path match.
- Jest requires a recorded check for case-insensitive name collisions. node:test requires recorded ancestor names, no matching bare test or suite names, no ambiguous name separator, and no glob characters in the file path. pytest uses exact node ids, prefixed with `./` if they start with `@` or `-`.
- If an emitted command can also select recorded tests, print `also reruns: N other recorded test(s) with the same name` before the command, excluding cases already requested.
- Never execute the command.
- Run it from the test runner's original working directory (pytest's root directory).

[`fixtures/cli/triage.json`](fixtures/cli/triage.json) pins the selection, JSON evidence and hints.

## Doctor

`doctor [--dir <path>] [--cassettes <folder>] [--format text|json]` checks one project and uses no network.

- `--dir` selects the project folder and defaults to the current folder. Doctor checks `eval-results/` and asks Git about ignore rules in that folder.
- The [Git root](init.md#the-workflow) is separate. It determines where the workflow belongs and how the CLI resolves Git-relative project paths.
- Each check has a `name`, a `status` (`ok`, `warn` or `fail`), a one-line `message` and, unless it is `ok`, a one-line `fix`.
- Text shows one line per check, `<status>  <name>  <message>`, and the fix on the next line after `fix: `.
- `--format json` writes `{status, checks}`; `status` is the worst status of the checks.
- Exit 0 when no check fails, 1 otherwise, and 2 for invalid arguments.
- A `--cassettes` folder that does not exist, or that needs a missing optional package, is an invalid argument.

The checks, in this order. A check that does not apply is not listed.

| Name               | Applies                 | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------ | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime`          | always                  | `fail` when Node.js (Python) is below the floor in the metadata of the CLI package (`engines.node`, `Requires-Python`). A prerelease runtime is `warn` (floor not checked); it never stops the other checks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `packages`         | always                  | `fail` when no `@evalmany/*` or `evalmany` package (`evalmany`, `evalmany-*`, `pytest-evalmany`) is installed, when the installed versions differ, or when a declared peer of an installed package is missing or out of its range. npm resolves each peer from the real folder of the package that declares it, as Node does. An optional peer or extra counts only when installed. A peer that is a package of this repository is compared by prerelease precedence, so a matching alpha set passes. `warn` when another peer is a prerelease (`5.0.3-rc.1`, `9.0.3rc1`), or when npm finds it only in a path that ES modules do not search (`NODE_PATH`, global folders): the range is not checked. A real problem still fails. |
| `adapter`          | always                  | `fail` when the runner that `init` detects has no adapter installed (`@evalmany/<runner>`; Python: `pytest-evalmany`). `warn` when no runner is detected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `results`          | always                  | `warn` when `eval-results/` is missing, holds no `.jsonl` file or has lines that the reader skips; `fail` when it is not a folder or the history reader marks a file `unreadable` or `unusable`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `gitignore`        | always                  | Runs `git check-ignore -q -- eval-results/` in the project folder, with no shell. `ok` only when Git says that the folder itself is ignored. `warn` for any other answer, including a rule that covers only some files, and `warn` (`cannot tell`) when Git is not installed or the folder is not in a repository. The CLI has no matcher of its own.                                                                                                                                                                                                                                                                                                                                                                             |
| `cassettes`        | `--cassettes`           | Walks the folder at any depth and reads only regular files, after following links. `fail` when a `*.json` file fails the cassette reader or a folder cannot be read (the message names it). `warn` when another entry named `*.json` (a pipe, a device, a link to a folder, a link that cannot be followed) is skipped, never opened, or when there is no `*.json` file.                                                                                                                                                                                                                                                                                                                                                          |
| `node-test-report` | npm, `node:test`        | `ok` only when `scripts.eval` is exactly a script that `init` writes (for any syntax), which writes the TAP report to the path `eval-results/node-test.tap` of [`init`](init.md#content). `warn` for any other script, with the flags to use, and when there is no `eval` script.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `workflow`         | workflow exists         | Checked only when `init` wrote the file for this project: it has init's marker and project line. Any other file at that path is not checked. `warn` when it differs from the one that `init --dry-run --yes` plans now; the fix is `init --dry-run` to see the change and `init --force` to apply it.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `packaging`        | Python, `evals/` exists | `fail` when [setuptools flat-layout discovery](init.md#questions) would include `evals/` alongside another package or pick it instead of the app's modules. Without `[build-system]`, the same finding is `warn` and names `pip install .`. The fix names the packages or modules to include.                                                                                                                                                                                                                                                                                                                                                                                                                                     |

For a project with `[project]` and an init-generated workflow, Python doctor reports the same [requirements warning](init.md#output) as init. The fix is `uv add -r requirements.txt`.

The Python CLI can run outside the project's environment (`uvx evalmany doctor`). It then lists one `warn` check, `packages`, in place of `packages` and `adapter`, with the command that runs doctor inside (`uv run evalmany doctor`). The environment is the nearest `.venv`, or `UV_PROJECT_ENVIRONMENT`, from the project folder up to the Git root; doctor is outside it when Python does not search it. Without one, doctor is outside when `uv` started it and `pytest-evalmany` is not installed.

Each check reuses the code of its command: the history reader (`results`), the `init` detection and
plan (`adapter`, `workflow`), the `init` ignore rule (`gitignore`) and the cassette reader
(`cassettes`). Peer ranges and floors come from package metadata, not from a copy in the CLI.

[`fixtures/cli/doctor.json`](fixtures/cli/doctor.json) pins `results`, `gitignore` and `cassettes`
for both CLIs.

## Display order

Sort display names with this order, independent of locale and operating system.

- Compare from left to right.
- When both current positions start a run of ASCII digits (`0` through `9`), compare the integer values of the complete runs, with no limit on their length. Ignore leading zeros for this comparison. If their values differ, sort by those values. If their values are equal, continue after both runs.
- When the current positions do not both start digit runs, compare the current UTF-16 code units as unsigned integers and advance by one code unit when they are equal.
- An ended string sorts before one that has more units.
- If all runs and other units compare equal, compare the original strings by UTF-16 code units as a tie-breaker.
- Thus `case-2` sorts before `case-10`, `v01a` before `v1a`, and `v1a` before `v001b`.
- Other digits are not numeric runs.
- Do not fold case, normalize Unicode, use locale collation, or convert long runs to floating-point numbers.

[Name-order fixtures](fixtures/cli/name-order.json) contain named arrays in ascending order. A test
sorts a permutation of each array and compares it with the array; it also checks the reverse
comparison and equality.

## Numbers

Where output calls for fixed decimal places, format the original IEEE 754 binary64 value with ECMAScript `Number.prototype.toFixed`.

- It chooses the nearest decimal at the requested precision; when both are equally near, it chooses the one with the greater magnitude.
- This is not decimal half-even rounding: `2.5` with zero places is `3`, while the binary64 value `1.005` with two places is `1.00`.
- Negative zero itself formats without a minus, but a negative nonzero value that rounds to zero keeps the minus.
- At magnitude `1e21` or greater, ECMAScript uses its ordinary number text.
- Percentages multiply the fraction by 100 before fixed-point formatting; do not round the fraction first.
- The `fixed` rows in [format-rules.json](fixtures/cli/format-rules.json) give the input as a decimal string so that both languages can represent negative zero.

## Count safety

The CLI's decoded counts are whole, non-negative IEEE 754 values no greater than `2^53 - 1` (`9007199254740991`).

- Python accepts an integer or an integral float, but not a boolean.
- An invalid count in a run file is a file problem, using the ordinary invalid-field message.
- A `CaseCompleted` whose `passes + failures + errors` exceeds the same limit is also a file problem: `CaseCompleted: invalid counts`.

The CLIs add counts exactly, without rounding, for each case, run, series and comparison, including usage token counts.

- Each addition checks every operand and the result against the same safe limit.
- If an aggregate cannot be represented exactly, the command stops with exit 2 and writes `evalmany <command>: <series or run>: <what> exceeds 2^53 - 1: <a> + <b> + ...` to stderr.
- It does not emit a regression verdict.
- Each operand in the message uses ordinary ECMAScript number text.
- `fixtures/cli/safe-counts.json` pins the predicate, exact sums and error messages in both languages.
- The pass@k product-work limit also stops the command with exit 2 and no report or verdict, as specified in [Usage, cost and rates](usage-and-rates.md#passk-and-passk).

A trial number (`trial` of `TrialCompleted` and of a log attachment) follows the same rule with a
minimum of 1; a log attachment whose trial number is not a safe integer counts as malformed.
`readHistory` adds event by event, so its error names the total so far and the count that crossed
the limit, for example `input tokens exceeds 2^53 - 1: 9007199254740991 + 1`.

The context `<series or run>` is `<file>: run <runId>` for a run total, and the eval with the key values of its series (`classify · gpt-5`) for a series total.

- The judge share (`total tokens`, input plus output) names its series, or its run in the per-run HTML output.
- The count names are `input tokens`, `output tokens`, `cached tokens`, `reasoning tokens`, `scorer tokens`, `total tokens`, `errors`, `trial passes`, `counted trials`, `passes of case "<id>"` and `counted trials of case "<id>"` (over the runs of a series).
- For pairwise verdicts they are `<field> of scorer "<name>@<version>"`, `verdicts of case "<id>"`, `verdicts of scorer "<name>@<version>"` and `counted verdicts`.
- The bin of a case in `caseConsistency` tests `4 * passes <= 3 * n` as `passes <= 3 * (n - passes)`, because `3 * n` can exceed `2^53`.

[unsafe-counts.json](fixtures/cli/unsafe-counts.json) pins the fields (one unsafe count each, with
the reader's exact warnings) and the totals (exact message and context, or no error, and values
that must be read); each `description` tells how a test builds the events. The `count-*` rows of
`cases.json` pin the printed forms, and `histories/counts/limit.jsonl` is a valid run whose totals
are exactly `2^53 - 1`.

## Text tables and Markdown

Text table column widths and padding count UTF-16 code units, not Unicode code points, grapheme clusters or terminal cells.

- A supplementary character such as `😀` counts as two.
- The `tables` rows in [format-rules.json](fixtures/cli/format-rules.json) contain headers, alignments, rows and exact output.
- Columns have two spaces between them; trailing whitespace on each output line is removed.
- The shared `fixtures/cli/large-render.json` case exercises large text tables and Markdown case details in both languages; TypeScript also renders them in a small-stack child process.

When `report` or `compare` writes UTF-8 output, replace each unpaired UTF-16 surrogate with U+FFFD.

- A valid surrogate pair is encoded as its Unicode character.
- This applies to stdout, stderr and `--out` files.
- JSON escapes unpaired surrogates, so it preserves them as JSON values instead of replacing them.
- The `surrogate` histories and their report and comparison cases pin these bytes.

Metric means must remain finite when their samples are finite, even if the raw sum overflows.

- Sum left to right; if that sum is nonfinite, scale each sample by the largest absolute sample, divide by the count, sum in input order, clamp the scaled mean to `[-1, 1]`, and multiply by the scale.
- A known head-minus-base delta outside finite binary64 range is an explicit error naming the metric and asking the user to rescale, not `null`.
- [finite-metrics.json](fixtures/cli/finite-metrics.json) pins the two-value overflow.

For plain Markdown text, escape `\`, backtick, `*`, `_`, `[`, `]`, `<`, `>`, `|`, `#`, `~` and `&` with a backslash.

- Replace each run matching ECMAScript `/\s*[\r\n]+\s*/g` with one ASCII space.
- Code spans use the same line-break rule but escape only `|`; their backtick fence is one longer than the longest run of backticks in the text.
- Here `\s` is the ECMAScript whitespace and line-terminator set: U+0009–U+000D, U+0020, U+00A0, U+1680, U+2000–U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF.
- In particular, U+0085 and U+001C–U+001F are not whitespace, even though Python treats them as such.
- A line separator without CR or LF is not replaced.
- The `markdown` rows pin escaping and whitespace.

## Output paths

Use a separate path for `--out`.

- `report` and `compare` refuse a path that names an input file or its referent, including a file discovered in an input directory, a dangling link, a hard link, or a missing path waived by `--allow-missing-base`.
- Check every missing output parent as a separate directory creation, using the platform's normalization for that path.
- Follow links relative to their real parent.
- Compare existing files by filesystem identity.
- For a missing input or dangling link target, compare exact resolved absolute paths after platform normalization; do not fold case. A trailing separator left by Windows normalization does not distinguish a missing name, for example when `missing\...` normalizes to `missing\`.
- On Windows, use ordinary paths for `--out` and any missing input when writing a file; verbatim `\\?\` paths are not supported for those paths.
- A confirmed conflict or unsupported path exits 2 before creating a directory or writing a file.
- If an access error prevents the check, for example when an input link is cyclic, file output fails with exit 1.
- Correct the path problem or use `--out -` to write to stdout.
- A separate report inside an input directory is valid, even beside an unrelated dangling link.
- These checks do not guard against concurrent path changes.
- [output-aliases.json](fixtures/cli/output-aliases.json) pins the cases.

## Markdown report limits

The Markdown report of `report` has at most 65,536 UTF-8 bytes.

- A line counts with its `\n`, and a blank line is a line.
- An unpaired surrogate counts as three bytes, as U+FFFD.
- The report holds, in order: the title and overview; each eval's table block (`### <name>`, a blank line, the table, a blank line); with several evals, `#### Details: <name>` and the details of each eval, and with `--k` its per-case estimates; then the evidence of each run.
- Rules 1 to 3 cut the tables and the evidence; rule 4 cuts what is left.

1. **Flips.** A series lists at most 20 flips, in display order of case ids. When it has more, one
   more row has `… N more` in the Case column and empty cells; N counts the rest.
2. **Table share.** `available` is 65,536 minus the bytes of the lines before the first table block,
   minus 256, and at least 0. When all evals' table blocks fit in `available`, write them whole.
   Otherwise visit the evals in report order; `remaining` starts at `available`. For eval i of m
   (i from 0), its share is floor(`remaining` / (m − i)). Keep whole lines of its block from the
   first while the kept bytes stay within share minus `reserve`; `reserve` is 80 when the block is
   bigger than the share, else 0. The first line that does not fit ends the list. Before that, when
   the first line (the heading) has more bytes than share − 320, it becomes the longest start of
   its text whose escaped bytes fit in max(4, min(1024, share − 320)), then `…`. The escaped bytes
   of a character are its UTF-8 bytes, except `&` and `'` (5), `<` and `>` (4), and `"` (6).
   After the kept lines write `N table line(s) omitted; see source JSONL.` and a blank line when
   lines were dropped (N counts them, blank lines included), then `Part of the eval name omitted;
   see source JSONL.` and a blank line when the heading was cut. Subtract the bytes written for
   the eval, notices included, from `remaining`.
3. **Evidence budget.** `budget` is 65,536 − 256 minus the bytes of all lines before the evidence,
   at least 0. Visit each eval, series and run in report order. Write `Source JSONL for run <run
   id>: <file>` and a blank line (escaped as Markdown text, with `/` between the parts of the file)
   when its bytes plus 128 fit in `budget`, and take those bytes; otherwise count one omitted
   source line. For each trial of the run that has a valid span or a used log entry (trials in the
   order of the run's completed trials by case, then trials that logged and never completed; the
   trials of a case by number), write `**Trace and logs** in run <id>, case <id>, trial <n>:`
   (at most the first 300 characters of each id; ` (No trial completion recorded)` before the
   colon for a trial that never completed) when its bytes plus 3 line ends plus 128 fit in `budget`,
   and take them; otherwise add the trial's span and log counts to the omitted counts. After the
   heading write a blank line, the rows, and a blank line. The rows are the first 20 spans (parents
   before children, siblings in record order) and then the first 20 logs (by sequence number). A
   row is written when its bytes are at most `budget` − 128, and the first row that does not fit
   ends its list; each written row takes its bytes. Then write `- N span(s) omitted; see source
   JSONL.` for spans not written and `- N log(s) omitted; see source JSONL.` for logs not written;
   each needs bytes at most `budget` (no reserve), and one that does not fit adds its N to the
   omitted counts. After all runs write `N source line(s) omitted; see source JSONL.` and a blank
   line when N > 0, then `S span(s) and L log(s) omitted; see source JSONL.` and a blank line when
   S or L > 0.
4. **Final cut.** Join the lines with `\n`, remove trailing ECMAScript whitespace, and add `\n`.
   When the text has more than 65,536 bytes, keep whole lines from the first while their bytes
   (line ends included) stay within 65,536 − 160. Write them without trailing whitespace, then a
   blank line and `N report line(s) omitted; see source JSONL.`, where N is the number of lines
   not kept.

The report constructs table rows only as they are emitted or measured against the output budget.

- It counts remaining omitted lines without formatting their rows.
- A measured row may not fit.
- HTML stops formatting rows when the page must use the 10 MiB fallback notice.

**Recorded text.** A recorded text longer than 300 characters (code points, not UTF-16 units)
shows its first 300 characters and `…`: the reason of a flip; the name, id and value of a span;
and the message and data of a log. A value that is not text shows as its JSON (`JSON.stringify`:
JavaScript key order, `1e+21` for 10^21).

**Log limits.**

- For each trial the reader uses log entries (`evalmany.log.v1` attachments) in file order.
- It skips an entry that is not valid, whose case id and trial number (a whole number from 1 to `2^53 − 1`) name no `TrialStarted` event of the run, whose sequence number an earlier used entry of the trial has, or that would make the used entries of the trial exceed 262,144 bytes (the bytes of the JSON text of each entry, summed).
- One warning counts the skipped entries: `<file>: run <run id>: N malformed or over-limit evalmany.log.v1 attachment(s); skipped`.
- One warning for each trial whose used sequence numbers are not 1, 2, ..., n: `<file>: run <run id>: log sequence has a gap in case <JSON text of the case id> trial <n>`.
- The reader reads only the runs of the report.

## `--since`

`report --since` keeps runs whose start time is at or after the parsed instant.

- The value is an [event time](run-files.md#event-times) or a date. A date (`YYYY-MM-DD`) means midnight UTC.
- Any other text, including a date-time without a zone and an invalid calendar date, is a usage error (exit code 2). The message gives both forms.

## Judge differences

`compare` reports a difference of kind `judge` for each of these fields of `data.judge` whose values differ between the two series of a scorer: `template`, `model`, `promptHash`, `settingsHash`, `promptSource` and `replyModel`. The names are `<scorer> template`, `<scorer> model`, `<scorer> prompt hash`, `<scorer> settings hash`, `<scorer> prompt source` and `<scorer> reply model`.

- A series has the sorted set of the values that its scores carry. Compare shows a set joined with `, `, and `-` for no value.
- `replyModel` is a set like the others: a series whose cases were answered by two models lists both, and a case that records none adds none.
- [`fixtures/cli/judge-reply-models.json`](fixtures/cli/judge-reply-models.json) pins this for both CLIs.

## Comparison gate

### History validation

The CLI checks evidence beyond the shape that the [core reader](run-files.md#the-corpus-of-odd-files) requires.

- When a non-attachment event has a `time` field, it must be an [event time](run-files.md#event-times). The reader reports a file problem and skips an event with malformed time. [times.json](fixtures/times.json) pins the forms.
- Two `CaseCompleted` results for the same case id make a run malformed. So does a `CaseCompleted` id outside a no-drop sample plan. `report` warns and skips the run. The comparison reader and model refuse it and name the case.
- Repeated `CheckCompleted` names use the last result and warn. [cli-duplicate-results.json](fixtures/read-runs/cli-duplicate-results.json) pins the duplicate rules.
- For invalid `RunStarted.sample`, `report` warns and skips the run. If the file yielded runs to core but none survive projection, the report reader marks the file `unusable`, not `unreadable`. `compare` reports `RunStarted: invalid sample` with the run id and stops without a verdict. It does not fall back to an older run. `readComparisonHistory` and `read_comparison_history` apply the same strict rule; the comparison model also refuses invalid sample metadata supplied directly.

A selected run with a `RunCompleted.summary.error` cannot be comparison evidence.

- Before pairing, `compare` refuses that side with exit code 1 and names the side, run id and error class.
- It does not print the recorded error message.
- The same rule applies to `compareRuns` / `compare_runs` after selection.
- `--allow-missing-base` does not waive this refusal.
- [run-errors.json](fixtures/cli/run-errors.json) pins the diagnostic for each side.

#### Input preparation

- With `--fail-on-regression`, check every discovered file on both sides.
- With `--max-cost` alone, including a cap of zero, check every head file.
- An `unreadable` or `unusable` required file fails preparation with exit 1, even beside usable runs. No verdict is written, and an existing `--out` file stays unchanged.
- A required head file also fails preparation as `unusable` if it is empty or has an invalid JSON line or an unsupported `schemaVersion` after the last `RunCompleted` accepted in that file. If no completion was accepted, check the whole file. Delete an empty file or rerun. A later accepted completion leaves an older bad line as a warning.
- For a gated comparison, when a compared run's `RunCompleted.summary.cases` or `summary.checks` is present, its outcome counts must match the case or set-check results kept by the reader. This also applies to an unpaired head used by the gate (including for cost) and to `cases` on a removed base when the regression gate would excuse the removal for lack of verdicts. An omitted outcome count is zero. Ignore an unknown outcome only if its count is zero. A mismatch on either side fails for coverage with exit 1 before writing a verdict. `summary.ok: false` alone does not fail this check.
- Informational commands remain tolerant. Empty base files, duplicate runs and omitted optional evidence do not trigger a preparation failure.
- Ambiguous selectors still fail first with exit 2.
- With a standalone cost cap, `--allow-missing-base` can also accept a base that was read but yielded no usable runs. No quality comparison is made; the head cost cap still applies.
- Use `--fail-on-regression` to check baseline integrity.
- The [input preparation](fixtures/cli/input-preparation.json) and [gate evidence](fixtures/cli/gate-evidence.json) fixtures pin these distinctions.
- For an absent path, inspect the final directory entry without following it.
- A dangling `.jsonl` link, whether named directly or discovered in a directory, is unreadable input, not an absent path.
- Other access errors propagate.

### Side selection and pairing

For each series, the base uses its latest completed run.

- If it has base runs but none completed, the series is not compared and fails the gate for coverage.
- A genuinely absent base series remains informational.
- The head uses its newest run by start time: when that run is incomplete, the series is not compared and fails the gate for coverage, even when an older head run completed.
- The cost gate separately uses the latest completed head run.
- If a series has head runs but none completed, its cost is unknown.
- An incomplete newest head still fails for coverage.
- [The incomplete-base fixture](fixtures/cli/histories/gate/incomplete-base.jsonl) pins an incomplete base beside a completed comparison, including with `--allow-missing-base`.

Both commands and the comparison models select each side within its history. The TypeScript
`compareRuns(base, head, options?)` API and the Python model take complete histories; their
`baseConfig` and `headConfig` options (`base_config` and `head_config` in Python) use the same
selectors as the flags. With selectors, pairing leaves out whole `config` but keeps `config.<field>`.
Without selectors, it keeps both. [config-promotion.json](fixtures/cli/config-promotion.json)
pins matching pairing names, chosen run ids, coverage and verdict between commands and models.
The command shares one read and one set of warnings for identical arguments, or when both
paths identify the same successfully read regular file. Otherwise each path is read separately.

Config hash prefixes must identify at most one distinct full hash after all selectors for that
side have matched. A field selector or a longer hash selector may disambiguate a short prefix.
Several runs with the same full hash are not ambiguous. Both models and CLIs reject ambiguity;
model errors name the base/head config option, and CLI errors retain the flag and input path.
The shared [config selection cases](fixtures/cli/config-selection.json) pin ambiguity, field and
hash disambiguation, unique prefixes and repeated runs with one full hash on both sides.
The [field selector cases](fixtures/cli/config-field-selectors.json) distinguish JSON values,
quoted strings and the displayed short hash of a long field value.

### Baseline coverage

Every comparison starts with numeric coverage, in total and for each selected eval series.

- `coverage.baseline` counts cases with a [counted verdict](usage-and-rates.md#outcomes-and-evidence) in the selected base run (`pass` or `fail`).
- For a sampled comparison it is the number of [selected ids](#compare-sampled-runs).
- `compared` counts those with no known input change, a counted verdict on both sides and at least one counted trial on each side.
- The remaining baseline cases partition into `inputChanged`, `removed` (base verdict with no head result), and `uncounted` (no comparable verdict, including a missing base verdict in a sample).
- `added` counts head-only cases and is not part of the denominator.
- `ratio` is `compared / baseline`, or null when `baseline` is zero.
- Counts refer to unique case ids, not trials.
- Missing or incomplete sides still report coverage; an incomplete head compares zero cases.

A completed base series with a counted verdict fails for coverage if it has no head run or no
comparable case. A base with no counted verdict loses no coverage for either reason. These
series remain listed under `notCompared`; when any exist, the verdict states the number and
lists their names. For paired runs with no comparable cases, the report still shows the runs and
their outcome and flip evidence, but no comparable pass rates.

`--min-coverage <fraction>` sets the per-series floor, default `0.8`.

- It must be finite and in `(0, 1]`.
- Reject invalid values with exit 2 and an error naming the option and its value.
- With `--fail-on-regression`, a ratio below the floor fails, independently of `--no-gate-rate`.
- Each series must meet the floor; a large series cannot hide low coverage in another.

#### Accepted exceptions

- `--allow-dataset-change` accepts intentional changed inputs and removed cases only.
- The output keeps the original coverage and marks the change accepted only when the floor would fail, `uncounted` is 0, and `compared / (baseline - inputChanged - removed)` meets it. At least one case must compare.
- This option never accepts lost verdicts, even beside changed inputs, nor errors, partial or incomplete runs, gated removals, or nothing compared.
- `--allow-missing-base` permits an absent path, a valid empty history, or a selected eval never seen in a usable base. It does not waive a config miss, unfinished baseline or unreadable required input.
- Neither dataset nor missing-base options waive coverage for a series that has base and head runs.
- An allowed whole-eval removal is also marked accepted.
- Total coverage includes allowed removals and accepted dataset changes, so the printed total can be below the floor for those explicit exceptions.
- The total is marked accepted only when some series is accepted and no series stays below the floor without acceptance.
- For an initial comparison permitted by `--allow-missing-base`, the absent base has a null ratio, not zero coverage, and cannot trigger this floor.

Repeat `--allow-removed <eval>` for each eval deliberately removed. The unfiltered head history
must have no run of that eval. A `--head-config` filter that hides its runs does not count;
callers must supply those runs. The `gate-filtered-head-is-not-removed` fixture pins this
distinction in both commands and models.

A comparison with no compared series succeeds for removals only when at least one series
exists and every selected series is an allowed removal. The verdict names those removals.
The option does not waive an incomplete run, a pair with no comparable cases, or other
gate rules. A new head-only series remains informational.

#### Stopped baselines

- A selected baseline with `stoppedBy` fails for coverage even when all observed verdicts compare; keep its stop cause and numeric verdict coverage, and never waive that stop with dataset-change or missing-base options. Ordinary completed baseline quality failures remain comparable.
- `fixtures/cli/histories/gate/budget-*.jsonl` records a genuine one-of-six token-budget stop and its completed controls.
- `failure.baseStoppedBy` names a paired baseline stop; a `notCompared` series retains the same optional field when it cannot pair.

[The coverage cases](fixtures/cli/coverage.json) pin the default and custom floor, lost
verdicts, dataset-change acceptance, and coverage with the rate rule disabled. Both languages
read the same cases through their model and CLI.

### Paired case interval

The rate gate uses the paired case interval in [Usage, cost and rates](usage-and-rates.md#paired-case-change).
Its unit is the unique case, not a trial. Each case contributes its head trial pass rate minus
its base trial pass rate. Repeating deterministic trials cannot increase the effective sample.
The gate fires when the interval's upper bound is below zero. Tagged-flip rules do not change.
With one or two paired cases, the rate condition cannot fail even if the trial pass rate drops from 100% to 0%. Text and Markdown show a diagnostic for that series, and JSON includes it as `rateGateDiagnostic`. The advice names the configured flip-gate tags (`regression` by default), points to `--gate-flips all` if flips are disabled, and adds no advice if all flips already gate. With no paired verdicts, the diagnostic instead says the rate gate was not evaluated. The diagnostic does not affect the exit code.
Pooled case and trial rates remain descriptive; their independent-sample change intervals are
not used. Text and JSON keep these rates. Markdown compare comments show only the paired rate
table. Every displayed rate gives unique case and counted trial counts together, with singular
or plural units as needed.
With fixed counts, a short counted pair suppresses the overall interval and each interval for a tag it shares, not intervals for other tags. Each reason lists only short measurements in its cohort. `failure.partialTrials` uses the overall reason and fails for coverage, even with `--no-gate-rate`. The flag disables only the paired rate condition. A short flip has no Fisher p-value; strict tagged flips still gate. If either policy stops on outcomes (`earlyStop` with more than one trial), its suppression reason takes precedence and there is no fixed-trial coverage failure.

If either policy uses outcome-dependent early stop, JSON `compare` keeps `passes`, `n` and `rate` on both sides of `rates.trials` and each tag's trial rates but omits `low` and `high`. `report` omits those bounds for each run with the same policy, including the interval text and chart whisker. Case pass-rate intervals and single-trial runs are unchanged.

### Failure categories and error evidence

`failureCategories` is an ordered, deduplicated list on each compared series, each `notCompared` series, and the total comparison.

- Its values, in order, are `quality-regression`, `errors-infrastructure`, `errors-misuse`, `errors-unclassified`, `coverage`, and `cost`.
- An empty list means that the series has no gate failure.
- The total is the union of all series.
- `failure` holds the detailed reasons for a paired series, or null.
- `failed` is true when any series has a failure category.

Only a pass-to-fail change covered by `--gate-flips`, a set check that changed from pass to fail, or a paired rate drop can fail as a quality regression. A case that failed on both sides did not flip.

- An errored case or set check fails for errors, even when it was already errored in base, was added, has a changed input, or has no base.
- An error never counts as a quality regression.
- Classify it from recorded `errorClass` only: `infrastructure`, `misuse`, or unclassified when absent.
- Do not infer the class from an error name or message.
- Lost checks without an error, removed or missing verdicts, low coverage, partial runs and stopped runs fail for coverage.
- Cost limits fail for cost.
- Several categories can apply to one series; an outage can also lose baseline coverage.

Human-readable detailed failure clauses use this order in stdout and stderr, including
stderr for JSON output. The same order applies to the completed comparison inside a
`notCompared` series. Omit clauses that do not apply:

1. Covered cases that changed from pass to fail.
2. Cases that ended in error in head.
3. Set checks that ended in error in head.
4. Removed gated cases.
5. Gated cases that lost their verdict.
6. Baseline coverage below the floor.
7. Set checks that changed from pass to fail.
8. Set checks that lost their verdict.
9. An incomplete fixed-trial sample (base, then head, in base-case order), or a negative paired case-mean interval.
10. A stopped baseline run, then a stopped head run.
11. A partial head run.
12. A failed cost limit.

The case-id and check-name lists in `failure`, including `missingChecks`, use the
[display order](#display-order). JSON preserves that list order.

The leading summary counts compared evals and series that failed the gate, then names the categories.

- It uses “regression” only for quality regressions.
- Each series gives the same categories and its reasons.

#### Error entries

- `errors` lists errored head cases before errored head checks.
- Within each group, sort `name` by the [display order](#display-order), not by error class or event order.
- Each entry has `kind` (`case` or `check`), `name`, `errorClass` (including `unclassified`), and a short `message`.
- JSON keeps this same order; `failureCategories` keeps its fixed order above.
- Each case uses its first errored trial in recorded trial order; when no such trial has a message, use the case reason.
- A check uses its recorded reason.
- Missing text is `message not recorded`.

#### Error messages

- Messages show only the first line (CR, LF, U+2028 or U+2029 ends it), at most 200 Unicode code points plus `…`.
- At the first `/` or `\` anywhere in that line, cut and append `[path]`.
- The only exception is an `http://` or `https://` URL at that separator: keep its scheme and host only, then append `[path]`.
- Keep nothing after the cut, including paths, queries, fragments or adjacent fields.
- Other schemes, including `file:`, use the ordinary separator cut.
- Both languages use explicit ASCII letters for HTTP(S) schemes and their boundary, without Unicode case folding.
- The host ends at a slash, backslash, semicolon, question mark, number sign, or Unicode whitespace: U+0009–U+000D, U+001C–U+0020, U+0085, U+00A0, U+1680, U+2000–U+200A, U+2028–U+2029, U+202F, U+205F, U+3000 and U+FEFF.
- Userinfo is removed from the host.
- The same rule applies to `error.message` and the case reason of every errored case in `flips`, and to the reason of every errored check in `checkFlips`, on both sides.
- It also applies inside a `notCompared` comparison.
- Other outcome reasons remain unchanged.
- Building a comparison does not modify its input histories.

#### Error display

Never show stacks.

- Text and Markdown show `<class>: <message>`.
- Escape Markdown as ordinary text.
- Case error details remain visible when no cases compare.

#### Flip p-value note

- The flip p-value explanation says “A flip that no --gate-flips tag covers does not fail the gate.” only when a pass-to-fail flip is not covered by the resolved gate rule.
- This includes tagged cases with `--gate-flips=none`; `--gate-flips=all` covers every case.

The shared [error reason cases](fixtures/cli/error-reasons.json) pin recorded classes, old
unclassified histories, first-line clipping, path removal and Markdown escaping in both languages.
The shared [error event cases](fixtures/error-events.json) pin the additive event classification.

## End-to-end fixtures

[fixtures/cli/](fixtures/cli/) contains `histories/` with fixed JSON Lines events, `cases.json`, and `expected/` with exact UTF-8 output.

- Each case has a unique `name`, an `args` array passed after `evalmany`, an `exitCode`, a `stderr` array of lines without newline terminators, and an `expected` path.
- Run each case with `fixtures/cli/` as its working directory.
- The expected file is stdout, including any final newline; an empty file means no stdout.
- A stderr line is followed by `\n`.
- The shared cases use stdout, not `--out`; each implementation also tests writing to a file.

The histories adapt the `double-charge` case from `examples/compare-models/history/` and add
synthetic cases for numeric and Unicode names, errors, gated flips and Markdown whitespace.

`packages/cli/scripts/generate-cli-fixtures.mjs` writes the expected files from the TypeScript CLI.

- It also writes the `sha256` fields of `report-html-numbers.json` and `report-html-attention.json`. The other fields of those files are written by hand.
- Run it with `--check` to reject stale output without changing files.
- Build the `evalmany` package first.
- The tests of both CLIs consume the same inputs and output files.

[comparison-cases.json](fixtures/cli/comparison-cases.json) holds models for the `compare` renderer.

- Each row of `renders` has a `name`, a `format` (`text`, `markdown` or `json`), a `model` and the `expected` file of exact output; for `json`, the output is the model with two-space indentation and a final newline.
- Each row of `regressionTexts`, `notComparedTexts` and `idsTexts` has the input of one sentence function (`evaluation` and `gate`, `series`, or `ids`) and its `expected` text.
- A model holds the fields that its text reads.
- Both CLIs write the same bytes for each row.
- The generator also writes the expected files of `renders`, and `--check` rejects stale ones.

[report-cases.json](fixtures/cli/report-cases.json) holds histories in compact form.

- Each row has a `name`, `args`, `runs`, `stderr` and an `expected` file.
- A test expands `runs` into the files `hist/<file>` of a new folder, runs `evalmany report hist/<file> ... <args>` with that folder as working directory (the files in order of first use), and compares stdout with `expected` and stderr with `stderr`, as for `cases.json`.
- `args` ends the command line and contains `--format markdown`.

An object in a list with `repeat` expands to that many copies; `{n}` in the strings of a copy is
its number (from `from`, default 1), and a string exactly equal to `{n}` becomes the number. Inner
lists expand first. The run at position p of the expanded `runs` (from 1) has id
`00000000-0000-4000-8000-` followed by p in 12 digits.

A run has `time` (an event time for every event; it replaces `minute`) or `minute` (default 600: its
start time is that many minutes after 2026-11-01T00:00:00.000Z, for every event), `evalName` (`classify`), `labels` (none), `trials`
(1), `verdict` (`all`), `earlyStop` (false), `dataset` (`a`: hash is `sha256:` and 64 copies of
that character), `size` (3), `complete` (true: a last `RunCompleted` whose summary is ok, with no
cases, checks or usage), `file` (`a.jsonl`) and `cases`. Its events are `RunStarted` (dataset id
`tickets`, library `@evalmany/core` 0.1.0, `errorRetries` 0), the events of the cases, then
`RunCompleted`.

A case has `id`, `tags`, `trials` (the outcomes of its completed trials, default `["pass"]`),
`outcome` (default `pass` when every trial passed, `error` when every trial errored, else `fail`),
`reason`, `durationMs` (100), `usage`, `scorerUsage` (written as `usageBy.scorers`), `metrics`,
`scores`, `spans`, `attachments` and `unfinished` (trials that start after the completed ones and
never complete). Its events are `CaseStarted`, `TrialStarted` and `TrialCompleted` for each trial,
`TrialStarted` for each unfinished trial, its attachments, then `CaseCompleted` (counts from
`trials`). An attachment is `AttachmentAdded` with `caseId` (the case id), `trial` (1), `name`
(`evalmany.log.v1`) and `value`, any of them overridden by the row.
