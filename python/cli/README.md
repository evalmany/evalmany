# trialkit

This is the command-line package.

Run reports and gate regressions without Node.js. Install the `trialkit` Python distribution in your project environment. Before the first release, [install its wheel](https://github.com/lzehrung/trialkit/blob/main/README.md#before-the-first-release). After release, `uvx trialkit` can run the published CLI without a local install.

```sh
trialkit report eval-results --format markdown
trialkit compare base-results eval-results --format markdown --fail-on-regression
```

Requires Python 3.11 or later and `trialkit-core`. No Node.js installation is needed.

## Commands

- `trialkit init`: create a pytest eval and a pull-request workflow. Options: `--dir`, `--model fake|openai|anthropic`, `--replay` / `--no-replay`, `--pm uv|pip`, `--ci github|none`, `--install`, `--dry-run`, `--force`, `--yes`. See [Init](#init).
- `trialkit report <paths...>`: show how results change over time. Options: `--format markdown|json` (required), `--by`, `--mark`, `--eval`, `--since`, `--last`, `--k`, `--out`. For HTML, use `npx trialkit report`. See [Report](#report).
- `trialkit compare <base> <head>`: show what changed between two sets of results, and gate a pull request. Options: `--format text|markdown|json`, `--by`, `--eval`, `--base-config`, `--head-config`, `--k`, `--out`. Gate: `--fail-on-regression`, `--gate-flips`, `--no-gate-rate`, `--max-cost`, `--min-coverage`, `--allow-missing-base`, `--allow-removed`, `--allow-dataset-change`. See [Compare](#compare).
- `trialkit --version`, and `-h` / `--help`.

Exit codes: 0 success; 1 a failed gate, nothing to report or compare, or an error; 2 invalid arguments.

## Init

`trialkit init` sets up evals in a pytest project: an example eval, the development dependencies in `pyproject.toml`, an `eval-results/` ignore rule and a GitHub pull-request workflow. The default fake model runs offline, with no key. After release, use:

```sh
uvx trialkit init --yes --install
uv run pytest evals
```

Init adds `pytest-trialkit` to the dependency group `dev` of `pyproject.toml` and creates the file when it is missing. A real model adds `trialkit-judge`, and replay adds `trialkit-replay`. Init prints the install command and `--install` runs it: `uv sync`, or `pip install --group dev` (pip 25.1 or later). pytest must match `>=9.0.3,<10`. It asks questions only when input and output are terminals, unless `--yes` is set; an option answers its question.

An editable source install resolves the action pin from its Git checkout when it writes a GitHub
workflow. If the checkout or its action commit is unavailable, install a built release or build
from a checkout containing `action/action.yml`.

| Option                    | Default              | Meaning                                                        |
| ------------------------- | -------------------- | -------------------------------------------------------------- |
| `--dir <path>`            | Current folder       | Project to initialize.                                         |
| `--model <name>`          | `fake`               | `fake`, `openai` (through OpenRouter) or `anthropic`.          |
| `--replay`, `--no-replay` | Replay               | Record and replay real model calls with trialkit-replay.       |
| `--pm <name>`             | Detected, else `pip` | `uv` or `pip`. A `uv.lock`, `[tool.uv]` or `uvx` selects `uv`. |
| `--ci <name>`             | `github`             | `github` or `none`.                                            |
| `--install`               | Off                  | Run the install command.                                       |
| `--dry-run`               | Off                  | Show the plan and the diffs. Write nothing.                    |
| `--force`                 | Off                  | Replace conflicting generated files.                           |
| `--yes`                   | Off                  | Ask no question.                                               |

The generated workflow replays the exact head and base commits, compares their histories and posts the result from a separate job without a key. Running it unchanged requires a published release: `uv sync` resolves dependencies on both checkouts, and versioned `uvx` runs the replay check, comparison and summary.
Keep historical JSONL outside `eval-results/`. After installation, replay needs that path to be absent or an empty directory, not a link.

Keep ordinary tests outside `evals/`. The workflow runs pytest with `--maxfail=0` so a quality failure does not stop the remaining evals. Pytest writes a native JUnit report, not trialkit's JUnit export. Its totals cannot distinguish an ordinary test failure alongside a recorded eval failure. See the [workflow contract](https://github.com/lzehrung/trialkit/blob/main/spec/init.md#content) for the exact replay checks.

A recorded case or set check that ends in error blocks the workflow, even alongside a quality failure.

**Replay failed — comparison is diagnostic.** means the results cannot pass a gate. `Not compared` means no comparison is available to publish, including after a failed download. Older reruns do not update the current head's comment. If the job summary is truncated, download the full artifact. Inspect `trialkit init --dry-run` before updating an existing workflow.

Follow [Dataset changes](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#dataset-changes) when reviewing deliberate input edits or case removals.

To record a real model, set `TRIALKIT_RECORD=1` and its provider key (`OPENROUTER_API_KEY` or `ANTHROPIC_API_KEY`). This costs money and replaces `evals/cassette.json`. The eval uses `trialkit.judge` with an injected byte transport. A real model with `--no-replay` gets no workflow because a pull-request job must not have a key.

Init adds to `.gitignore` and `pyproject.toml` and keeps the rest of them. A missing `eval-results/` line or a missing requirement is an update, written without `--force`; a requirement that the file already has stays as it is. A generated file that differs (the eval or the workflow) is a conflict, and one conflict blocks every write: init writes nothing and exits 1. `--force` replaces such a file. A `pyproject.toml` that init cannot edit (for example `dependency-groups` as an inline table) is a conflict that `--force` does not replace.

Init refuses duplicate keys in `pyproject.toml` and writes nothing. Remove the duplicate;
`--force` does not replace an invalid manifest.
Init checks all destinations before changing any and rechecks each update and removal just before changing it. It needs hard-link support to publish a new file without replacing a late entry, even with `--force`. A failed write names the failed path, any earlier changes and any draft it could not remove. Init does not roll back or install after a failed write.

Nested projects use separate workflow paths based on their repository-relative paths. Init
replaces or removes a generated workflow only when it belongs to this project. Remove or
edit an ambiguous legacy workflow manually.

When CI is off or a real model no longer replays, an existing workflow is a conflict too. `--force` removes it only if its generated marker and content hash still match, and an edited or unrecognized workflow stays for you to remove. A second run changes nothing. The [contract](https://github.com/lzehrung/trialkit/blob/main/spec/init.md) has the rules that both CLIs share.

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

## Report

`report` requires `--format markdown` or `--format json`; use `npx trialkit report` for HTML.

Markdown reports build table rows as needed within the 64 KiB output limit instead of formatting every omitted row.

Reports separate known input changes from outcome flips and do not pool different inputs as
case variability. Without an input hash, records still match by case ID. Score samples retain
raw names and versions (`run["scores"][name][version]`); distribution labels show `name@version`
and escape `%` and `@` in the components only to resolve collisions.

- `--by <names>`: series labels, `config` or `config.<path>`, comma-separated; default `model,prompt`. `--by=` uses one series per eval.
- `--mark <labels>`: labels whose changes are marked; default `prompt` when not in `--by`. `--mark=` marks none.
- `--eval <name>`: select one eval; default all.
- `--since <date>`: keep runs at or after an ISO 8601 date or date-time; default no limit. A date is UTC; a zone-less date-time is local time.
- `--last <n>`: keep the latest `n` runs per series; default no limit.
- `--k <list>`: comma-separated positive integers for pass@k and pass^k; default off.
- `--format <format>`: `markdown` or `json`; required.
- `--out <file>`: write a file, or use `-` for stdout; default stdout.

Choose a separate `--out` path. The CLI enforces the [output path rules](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#output-paths) before creating a file or folder.
If a path error prevents the CLI from checking for a conflict, fix the path or use `--out -` for stdout.
For a missing input or dangling link target, the CLI compares exact resolved absolute paths after platform normalization; it does not fold case.
On Windows, a trailing separator after normalization does not distinguish a missing name.
On Windows, use ordinary paths for file output and any missing input when writing a file; do not use the verbatim `\\?\` prefix.

## Compare

`compare` supports text, Markdown and JSON. It pairs the latest completed base run with the newest head run by eval and series, and compares cases with the same input. A series with base runs but no completed base fails for coverage, as does a newest incomplete head. It lists cases and series that it cannot compare.
A selected baseline with `stoppedBy` fails coverage even when every observed verdict compares; `baseStoppedBy` names the cause, and dataset-change or missing-base options cannot waive it.

Choose a separate `--out` path. The [output path rules](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#output-paths) also protect a missing base allowed by `--allow-missing-base`.

Per-tag rates use comparable cases tagged on both sides. JSON retains tags found only on removed,
added or uncounted cases, with unavailable rates rather than zeros. Text and Markdown omit
empty tag cohorts. Known input changes contribute no tags.

- `--by <names>`: series labels, `config` or `config.<path>`; default `model`. `--by=` pairs by eval only.
- `--base-config <match>`, `--head-config <match>`: repeatable config hash prefix or `<field>=<value>` selectors; default all.
- `--eval <name>`: select one eval; default all.
- `--k <list>`: compare pass@k and pass^k over eligible cases; default off.
- `--format <format>`: `text` (default), `markdown` or `json`.
- `--out <file>`: write a file, or use `-` for stdout; default stdout.
- `--fail-on-regression`: exit 1 when a series fails for quality, errors, coverage or cost; default off.
- `--gate-flips <tags>`: repeatable comma-separated case tags, or `all` or `none`; default `regression`.
- `--no-gate-rate`: disable the paired case-mean rate condition, not coverage; default off.
- `--min-coverage <fraction>`: finite minimum compared fraction of baseline verdict cases in `(0, 1]`; default `0.8`.
- `--allow-dataset-change`: accept intended changed inputs and removals, not lost verdicts or zero comparisons; default off.
- `--max-cost <usd>`: fail when the latest completed head run's cost exceeds the finite non-negative limit or is unknown; default off.
- `--allow-missing-base`: allow an absent base path, empty history or eval never seen in base; write a notice. Default off.
- `--allow-removed <eval>`: permit an eval with no head runs to be removed deliberately; repeatable.

With either config selector flag, pairing leaves out whole `config` but keeps `config.<path>`.
Without selectors, both names work as requested. Repeated selectors must all match. An ambiguous
hash prefix or malformed selector exits 2.

`--fail-on-regression` checks every discovered file on both sides; `--max-cost` alone checks head files, including with a cap of zero. An unreadable or unusable required input fails preparation without writing a verdict. `--allow-missing-base` does not waive that error, a dangling link, a config miss or an incomplete base. It also does not allow a missing head or disable the cost gate.
With a standalone cost cap, `--allow-missing-base` can also accept a base that was read but yielded no usable runs. Use `--fail-on-regression` to check baseline integrity.

If `--k` exceeds the computation limit, reduce `--k` or select fewer cases. If a known metric
difference is too large to represent, rescale it and run again.

The [regression rule](https://github.com/lzehrung/trialkit/blob/main/packages/cli/README.md#the-regression-rule) defines gate categories, coverage, exceptions, cost limits and statistical assumptions for both CLIs. The [shared CLI contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#comparison-gate) fixes exact output and selection rules.

Read coverage before rates. The summary separates quality regression, errors, coverage and cost. JSON exposes `coverage`, `failureCategories`, `errors`, paired `failure` and total `failed`. Markdown comments show the paired rate table; text and JSON also include descriptive pooled rates.
If either policy enables early stop with more than one trial, the interval is unavailable and
there is no fixed-trial coverage failure, even if the other side is short. With two fixed
policies, a short decided pair keeps its verdict, means and counts, but suppresses the overall
interval and only the intervals for tags shared by that pair. Each reason names only its cohort's
short measurements. A pass-to-fail flip has no Fisher p-value unless both sides supply their
requested fixed counts. `--no-gate-rate` disables only the paired rate condition. Incomplete
fixed-trial evidence still fails for coverage, and strict tagged flips still gate.
Fisher p-values assume exchangeable trials under the null and do not gate. Replayed or
dependent trials need not meet that assumption.

Error messages in JSON flip records use the same first-line and path redaction as error evidence,
on both sides. URL previews omit userinfo and end at Unicode whitespace. Reasons for other
outcomes stay unchanged.

The CLI reports a count above `2^53 - 1` as an invalid line. A count sum above that limit stops the command with exit 2 and names the run or series. This distribution has no public comparison library API; the [shared contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#comparison-gate) defines comparison-model rules.

All commands support `--help`. `trialkit --version` prints the release version. Exit 0 means success; exit 1 means a conflict, failed gate or operational error; exit 2 means invalid arguments, an unsafe count sum, or a Fisher or pass@k calculation above its computation limit.
