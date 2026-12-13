# trialkit

Report on recorded eval runs, compare two histories, and gate pull requests on regressions, without Node.js. Install the `trialkit` Python distribution in your project environment (before the first release, [install its wheel](https://github.com/lzehrung/trialkit/blob/main/README.md#before-the-first-release); after release, `uvx trialkit` runs without a local install).

```sh
trialkit report eval-results
trialkit compare base-results eval-results --format markdown --fail-on-regression
```

Requires Python 3.11 or later and `trialkit-core`. No Node.js installation is needed.

## Commands

| Command                          | Purpose                                                                                            |
| -------------------------------- | -------------------------------------------------------------------------------------------------- |
| `trialkit init`                  | Create a pytest eval and a pull-request workflow. See [Init](#init).                               |
| `trialkit doctor`                | Check the setup and say what to fix. See [Doctor](#doctor).                                        |
| `trialkit report <paths...>`     | Build HTML, Markdown, or JSON trend reports. See [Report](#report).                                |
| `trialkit why <case> [paths...]` | Explain one case's last recorded result. See [Why](#why).                                          |
| `trialkit compare <base> <head>` | Compare two histories and gate pull requests. See [Compare](#compare).                             |
| `trialkit cases from-traces`     | Draft cases from trace exports. See [Cases from trace exports](#cases-from-trace-exports).         |
| `trialkit cases generate`        | Draft cases from source documents with a model. See [Generate case drafts](#generate-case-drafts). |

- Run `trialkit --version` for the version, or `-h` / `--help` on any command.
- Open HTML reports in a browser. Use the npm [`trialkit`](https://github.com/lzehrung/trialkit/blob/main/packages/cli/README.md) CLI to open them automatically with `report --open`.

**Exit codes**

| Code | Meaning                                                                                                                                                                                                               |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Success.                                                                                                                                                                                                              |
| `1`  | Conflict, failed gate, failed `doctor` check, nothing to report or compare, or operational error.                                                                                                                     |
| `2`  | Invalid arguments, missing input path, `--out` conflict or verbatim `\\?\` path, multiple/unsupported `init` lockfiles (non-interactive without `--pm`), ambiguous hash prefix, or count/Fisher/`--k` limit exceeded. |

## Init

`trialkit init` sets up evals in a pytest project: an example eval, `pyproject.toml` dev dependencies, an `eval-results/` ignore rule, and a GitHub pull-request workflow. The default fake model runs offline without a key. After release:

```sh
uvx trialkit init --yes --install
uv run pytest evals
```

- **Dependencies and prompts:**
  - Adds `pytest-trialkit` (`pytest>=9.0.3,<10`) to the `dev` dependency group of `pyproject.toml`, creating the file if missing. Real models also add `trialkit-judge`, and replay adds `trialkit-replay`.
  - Prints the install command; pass `--install` to run `uv sync` or `pip install --group dev` (pip 25.1+).
  - Prompts interactively only when both input and output are terminals, unless `--yes` or an explicit option answers the question.
  - Editable source installs resolve the GitHub Action pin from the Git checkout; if unavailable, install a built release or build from a checkout containing `action/action.yml`.

| Option                    | Default              | Meaning                                                         |
| ------------------------- | -------------------- | --------------------------------------------------------------- |
| `--dir <path>`            | Current folder       | Project to initialize.                                          |
| `--model <name>`          | `fake`               | `fake`, `openai` (through OpenRouter), or `anthropic`.          |
| `--replay`, `--no-replay` | Replay               | Record and replay real model calls with `trialkit-replay`.      |
| `--pm <name>`             | Detected, else `pip` | `uv` or `pip`. A `uv.lock`, `[tool.uv]`, or `uvx` selects `uv`. |
| `--ci <name>`             | `github`             | `github` or `none`.                                             |
| `--install`               | Off                  | Run the install command.                                        |
| `--dry-run`               | Off                  | Show the plan and the diffs. Write nothing.                     |
| `--force`                 | Off                  | Replace conflicting generated files.                            |
| `--yes`                   | Off                  | Ask no question.                                                |

- **Workflow and replay:**
  - Replays exact head and base commits without an API key, runs `uvx trialkit@<version> compare --fail-on-regression`, and posts from a separate job.
  - Uses `uv sync --locked` on head when `--pm uv` and a matching project or workspace `uv.lock` exists; otherwise runs `uv sync` (base always runs `uv sync`).
  - Pins GitHub Actions by commit SHA; running unchanged requires a published release.
  - Keep historical JSONL outside `eval-results/` (replay requires it absent or an empty directory, not a link) and ordinary tests outside `evals/`.
  - Runs pytest with `--maxfail=0` and native JUnit XML; any recorded case or set-check error blocks the workflow, even alongside quality failures.
  - `**Replay failed — comparison is diagnostic.**` means results cannot pass a gate; `Not compared` means no comparison was published. Older reruns do not overwrite the current head comment. Inspect updates with `trialkit init --dry-run`.
- **Real models:**
  - Replays `evals/cassette.json` via `trialkit.judge` byte transports; record only with `TRIALKIT_RECORD=1` and `OPENROUTER_API_KEY` or `ANTHROPIC_API_KEY` (paid).
  - `--no-replay` generates no workflow because PR jobs must not hold keys.
- **Dataset changes:** Follow [Dataset changes](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#dataset-changes) when reviewing deliberate input edits or case removals.
- **Files and conflicts:**
  - Edits `.gitignore` and `pyproject.toml` in place and refuses duplicate keys or uneditable `pyproject.toml` shapes (even with `--force`).
  - Checks all destinations first (needing hard links to publish new files; failed writes report changes without rollback) and exits `1` without writing on conflict.
  - `--force` replaces conflicting generated files or removes an unmodified generated workflow for this project (nested projects use separate repo-relative workflow paths). See the [shared init contract](https://github.com/lzehrung/trialkit/blob/main/spec/init.md).

## Record a history

Write JSON Lines from a Python eval, then pass the results directory to `report` or `compare`.

```python
import asyncio

from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    jsonl_file,
    run_eval,
    scorer,
)


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed)


def task(value: str) -> str:
    return value.upper()


definition = EvalDefinition(
    name="uppercase",
    dataset=Dataset(id="examples", cases=[EvalCase(id="one", input="hello", expected="HELLO")]),
    task=task,
    scorers=[exact],
)
result = asyncio.run(run_eval(definition, reporters=[jsonl_file(dir="eval-results")]))
```

## Why

After a local eval, replace `refund` with the case id shown by pytest:

```sh
trialkit why refund
```

`why` shows trial evidence, including score and judge reasons, errors, and attachment names. In text, it prints a POSIX shell rerun command when the recorded selectors can identify the failed or errored tests. Run it from the original working directory (the project root for pytest). Vitest can still rerun another test with the same full name if that test is unrecorded or if a nested project root lets a shorter path match.

| Option              | Default                        | Meaning                     |
| ------------------- | ------------------------------ | --------------------------- |
| `[paths...]`        | `eval-results`                 | Input files or directories. |
| `--eval <name>`     | All evals                      | Search only this eval.      |
| `--run <id>`        | Latest run containing the case | Search only this run id.    |
| `--format <format>` | `text`                         | `text` or `json`.           |

An unknown case id exits `1` and suggests nearby ids. See the [local triage contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#local-triage) for evidence limits and report hints.

## Doctor

When setup is wrong, one command says what to fix:

```sh
trialkit doctor
```

```text
ok    runtime    Python 3.12.8 (needs >=3.11)
ok    packages   3 installed, all 0.1.0
ok    adapter    pytest-trialkit 0.1.0 installed
warn  results    no eval-results folder here
                 fix: run your evals, for example pytest evals
warn  gitignore  eval-results/ is not ignored by git
                 fix: add eval-results/ to .gitignore
```

Each check prints `ok`, `warn` or `fail`, and a one-line fix for the last two. The command exits `1` when a check fails, and writes nothing. It uses no network. When a check cannot tell (no Git, a prerelease peer), it prints `warn` with the reason, never `ok`. It checks the Python side only; the npm CLI checks Node.js projects.

| Check       | Looks at                                                                                                                                                    |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime`   | Python against the `Requires-Python` floor of `trialkit`.                                                                                                   |
| `packages`  | Installed `trialkit-*` distributions share one version, and their requirements are installed in range.                                                      |
| `adapter`   | `pytest-trialkit` is installed.                                                                                                                             |
| `results`   | `eval-results/` exists and the history reader reads every file.                                                                                             |
| `gitignore` | `git check-ignore` says Git ignores the `eval-results/` folder; `warn` for any other answer.                                                                |
| `cassettes` | With `--cassettes`: every regular `*.json` file under the folder reads as a cassette (requires `trialkit-replay`); other entries are skipped with a `warn`. |
| `workflow`  | A workflow that `init` wrote is what `trialkit init --dry-run` would write now. Other files are not checked.                                                |

| Option              | Default        | Meaning                                         |
| ------------------- | -------------- | ----------------------------------------------- |
| `--dir <path>`      | Current folder | The project folder.                             |
| `--cassettes <dir>` | None           | Also read each `*.json` file under this folder. |
| `--format <format>` | `text`         | `text` or `json` (`{status, checks}`).          |

See the [doctor contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#doctor).

## Report

`trialkit report eval-results` writes `trialkit-report.html`. Open it in a browser to see
trends and select a run to inspect its recorded cases and trials. No server or JavaScript is needed.
Choose a link under **Needs attention** to jump to a failed eval, an interrupted run,
or the evidence for a failed set check or case.

- `report --tags <prefix>` shows, instead of the history, the cases of each tag that starts with the prefix in the latest completed run of each series: the cases, the decided cases and the errors, and the pass rate, the fail rate and the trial fail rate with 95% intervals. For `rt:` tags, the fail rate is the attack success rate. `--format` is `text` (default), `markdown` or `json`. `--mark`, `--k` and `--open` are refused with `--tags` (exit `2`). See the [tag report contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#tag-report).
- Markdown reports build table rows incrementally within the `64 KiB` output limit instead of formatting omitted rows.
- Known input changes stay separate from outcome flips and are not pooled as case variability. Records without input hashes still match by case ID.
- Score samples retain raw names and versions (`run["scores"][name][version]`). Distribution labels show `name@version` and escape `%` and `@` in components only to resolve collisions.

| Option              | Default                                             | Meaning                                                                                                         |
| ------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `--by <names>`      | `model,prompt`                                      | Comma-separated labels, `config`, or `config.<path>`. `--by=` uses one series per eval.                         |
| `--mark <labels>`   | `prompt` when `--by` omits `prompt`; otherwise none | Comma-separated labels whose changes are marked. `--mark=` marks none.                                          |
| `--eval <name>`     | All evals                                           | Keep one eval.                                                                                                  |
| `--since <date>`    | No limit                                            | Keep runs at or after an ISO 8601 date (UTC) or a date-time with `Z` or an offset, as `2026-11-01T10:00:00Z`.   |
| `--last <n>`        | No limit                                            | Keep the latest `n` runs per series after `--since`.                                                            |
| `--k <list>`        | Off                                                 | Comma-separated positive integers for pass@k and pass^k.                                                        |
| `--format <format>` | `html`                                              | `html`, `markdown`, or `json`.                                                                                  |
| `--out <file>`      | `trialkit-report.html` for HTML; stdout otherwise   | Output file, or `-` for stdout.                                                                                 |
| `--open`            | Off                                                 | Not supported by this CLI. Open the HTML file in your browser.                                                  |
| `--tags <prefix>`   | Off                                                 | Show the cases of each tag with this prefix in the latest completed run of each series, instead of the history. |

- **Output path rules:**
  - Choose a separate `--out` path. The CLI enforces [output path rules](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#output-paths) before creating files or folders; if path checks fail, fix the path or use `--out -`.
  - For missing inputs or dangling links, paths compare as exact resolved absolute paths after normalization without case folding.
  - On Windows, trailing separators do not distinguish missing names, and you must pass ordinary paths (never `\\?\` verbatim prefixes).

## Cases from trace exports

Install `trialkit-cases` for JSON Lines. Install `trialkit-cases[yaml]`
(`pip install 'trialkit-cases[yaml]'`) to write YAML or pass a YAML file to `--existing`.
Then draft cases from OTLP/JSON, Phoenix, or Langfuse trace exports:

```sh
trialkit cases from-traces traces/ --out evals/draft.jsonl --redact ./redact.py --error
```

Define `redact(content)` in `redact.py` to return redacted trace content. The command writes a
new case file and a separate evidence file with observed outputs, not expected answers.
Review both before committing.

| Option                     | Default        | Meaning                                                      |
| -------------------------- | -------------- | ------------------------------------------------------------ |
| `--out <file>`             | Required       | New `.jsonl`, `.yaml` or `.yml` case file.                   |
| `--redact <file.py>`       | None           | File defining a synchronous `redact(content)` function.      |
| `--no-redact`              | Off            | Keep raw trace data. Give exactly one redaction option.      |
| `--error`                  | Off            | Require an error span.                                       |
| `--attribute <key=value>`  | None           | Require an attribute; parse the value as JSON when possible. |
| `--score-below <name=num>` | None           | Require a score below a finite threshold.                    |
| `--input <attribute>`      | `input.value`  | Attribute to use as case input.                              |
| `--output <attribute>`     | `output.value` | Attribute to keep as output evidence.                        |
| `--existing <file>`        | None           | Skip inputs already in this case file.                       |
| `--limit <n>`              | `50`           | Maximum number of new cases, newest first.                   |

Repeat `--attribute` or `--score-below` for different keys. All filters must match.
The command exits `1` if there are no new cases or a write fails, and `2` for invalid
options or a missing `trialkit-cases` package. See the [shared command contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#cases-from-trace-exports).

## Generate case drafts

Install `trialkit-cases` and `trialkit-judge`, and set `OPENROUTER_API_KEY` in your environment.
With a UTF-8 `handbook.txt` that you can share with the provider, run:

```sh
trialkit cases generate handbook.txt --base-url https://openrouter.ai/api/v1 \
  --model anthropic/claude-haiku-5.5 --api-key-env OPENROUTER_API_KEY --out draft.jsonl --no-redact
```

- For OpenAI, set `OPENAI_API_KEY`, use `--base-url https://api.openai.com/v1 --model gpt-4.1-mini`, and omit `--api-key-env` (default: `OPENAI_API_KEY`). The command can incur provider charges. It exits `2` if the selected key is missing or blank. It hides the key in errors and rejects drafts that contain it.
- Pass UTF-8 files or folders of `.md` and `.txt` files. Use `--redact ./redact.py` instead of `--no-redact` to filter text before sending it. Define a synchronous `redact(text)` that returns non-blank text. Neither redaction option is on by default.
- `--count` defaults to `5` (range: `1` to `100`). Use `--existing <file>` to exclude inputs in a dataset (default: none). `--out` must name a new `.jsonl`, `.yaml` or `.yml` file. For YAML, the command requires `trialkit-cases[yaml]` before it reads the sources. Review generated references before use. See the [command contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#generate-case-drafts) for exit codes and input rules.

## Compare

`compare` supports text, Markdown, and JSON. It pairs the latest completed base run with the newest head run per eval and series, compares cases with matching inputs, and lists uncompared cases and series.

- **Coverage and tags:**
  - A series with base runs but no completed base fails coverage, as does a newest incomplete head.
  - A selected baseline with `stoppedBy` fails coverage even when every observed verdict compares (`baseStoppedBy` names the cause; dataset-change and missing-base flags cannot waive it).
  - Choose a separate `--out` path. The [output path rules](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#output-paths) also protect a missing base allowed by `--allow-missing-base`.
  - A selected base or head run with a run-level error (`summary.error`, for example a failed `redact` hook) is not gate evidence. `compare` exits `1` and names the run and its error class, also with `--allow-missing-base`.
  - Per-tag rates use comparable cases tagged on both sides (known input changes contribute no tags). JSON keeps tags found only on removed, added, or uncounted cases with unavailable rates instead of zeros; text and Markdown omit empty tag cohorts.
  - A sampled run records its case ids, and `compare` uses them for coverage, with no flag. If both runs dropped cases, their case lists must match. For a small PR sample, use `--fail-on-regression --gate-flips all` to fail on every pass-to-fail flip. See the [sampling gate rules](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#compare-sampled-runs).

| Option                      | Default       | Meaning                                                                                             |
| --------------------------- | ------------- | --------------------------------------------------------------------------------------------------- |
| `--by <names>`              | `model`       | Comma-separated labels, `config`, or `config.<path>` that pair runs. `--by=` pairs by eval only.    |
| `--base-config <match>`     | All base runs | Repeatable base selector: a `sha256:` hash prefix or `<field>=<value>`.                             |
| `--head-config <match>`     | All head runs | Repeatable head selector, with the same syntax.                                                     |
| `--eval <name>`             | All evals     | Keep one eval.                                                                                      |
| `--k <list>`                | Off           | Compare pass@k and pass^k over eligible cases; no gate.                                             |
| `--format <format>`         | `text`        | `text`, `markdown`, or `json`.                                                                      |
| `--out <file>`              | stdout        | Output file, or `-` for stdout.                                                                     |
| `--fail-on-regression`      | Off           | Exit `1` when a series fails for quality, errors, coverage, or cost.                                |
| `--gate-flips <tags>`       | `regression`  | Repeatable, comma-separated case tags for the flip gate, or `all` / `none`.                         |
| `--no-gate-rate`            | Off           | Disable the paired case-mean rate condition, not coverage.                                          |
| `--min-coverage <fraction>` | `0.8`         | Minimum compared fraction of baseline verdict cases; finite and in `(0, 1]`.                        |
| `--allow-dataset-change`    | Off           | Accept intended changed inputs and removals, not lost verdicts or zero comparisons.                 |
| `--max-cost <usd>`          | Off           | Fail when the latest completed head run's cost exceeds the finite non-negative limit or is unknown. |
| `--allow-missing-base`      | Off           | Allow an absent base path, empty history, or eval never seen in base; write a notice.               |
| `--allow-removed <eval>`    | Off           | Repeatable; permit an eval with no head runs to be removed deliberately.                            |

- **Config selectors and file checks:**
  - When `--base-config` or `--head-config` is set, pairing leaves out whole `config` (`config.<path>` still pairs); without selectors, both work. Repeated selectors must all match; ambiguous hash prefixes or malformed selectors exit `2`.
  - `--fail-on-regression` checks every discovered file on both sides; `--max-cost` alone checks head files (even with `--max-cost 0`). Unreadable or unusable required inputs fail preparation without a verdict.
  - `--allow-missing-base` does not waive unreadable/unusable base files, dangling links, config misses, incomplete bases, missing heads, or `--max-cost`. With a standalone cost cap, it accepts a base read with no usable runs; use `--fail-on-regression` to verify baseline integrity.
  - If `--k` exceeds `1,000,000` product iterations (exit `2`), reduce `--k` or select fewer cases. If a known metric difference overflows, rescale it and rerun.
- **Regression rule and statistics:**
  - See [the regression rule](https://github.com/lzehrung/trialkit/blob/main/packages/cli/README.md#the-regression-rule) for gate categories, coverage, exceptions, cost limits, and statistical assumptions, and the [shared CLI contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#comparison-gate) for exact output and selection rules.
  - Read coverage before rates. Summaries separate quality regression, errors, coverage, and cost. JSON exposes `coverage`, `failureCategories`, `errors`, paired `failure`, and total `failed`. Markdown shows only the paired rate table; text and JSON also include descriptive pooled rates.
  - With one or two paired cases, the rate condition cannot fail. Tag must-pass cases with a configured `--gate-flips` tag (`regression` by default), or use `--gate-flips all` for every pass-to-fail flip.
  - If either policy enables `early_stop` with `trials > 1`, the interval is unavailable with no fixed-trial coverage failure, even if the other side is short.
  - In that case, comparison JSON omits trial-rate Wilson bounds on both sides. `report` omits trial bounds for each run with that policy and keeps trial counts and rates.
  - With two fixed-trial policies, a short decided pair keeps its verdict, means, and counts, suppresses the overall interval and intervals for tags shared by that pair (naming only that cohort's short measurements), omits Fisher p-values, and fails coverage (`--no-gate-rate` disables only the paired rate condition; strict tagged flips still gate).
  - A `pass → fail` flip gets a Fisher p-value only when both sides supply their requested fixed counts. Fisher p-values assume exchangeable trials under the null (replayed or dependent trials may violate this) and do not gate.
  - Pairwise comparisons show each side's order-flip rate and its change in percentage points for shared scored cases. JSON gives the difference as `change.orderFlipRate`, or `null` if either rate is unavailable. It does not gate.
- **Error redaction and limits:**
  - Error messages in JSON flip records apply first-line and path redaction on both sides (matching error evidence); URL previews omit userinfo and end at Unicode whitespace. Other outcome reasons stay unchanged.
  - Counts above `2^53 - 1` become invalid lines; count sums above `2^53 - 1`, Fisher tests above `10,000,000` terms, and `--k` above `1,000,000` product iterations exit `2`.

### Read histories for a gate

`trialkit.cli.read_comparison_history(paths)` reads JSON Lines files or folders and
returns the runs, warnings, and `files` statuses. Malformed sample or case evidence
raises `ValueError`. Before evaluating a gate, reject required files with status
`unreadable` or `unusable`. See the [comparison gate](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#comparison-gate)
for which files are required and when an absent baseline is allowed.
