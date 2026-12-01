# trialkit

Run the trialkit CLI without Node.js. Install the `trialkit` Python distribution or run it with `uvx trialkit`.

```sh
uvx trialkit init --yes
uvx trialkit report eval-results --format markdown
uvx trialkit compare base-results eval-results --format markdown --fail-on-regression
```

Requires Python 3.11 or later and `trialkit-core`. No Node.js installation is needed.
With `--fail-on-regression`, an unreadable or nonempty unusable input file fails preparation. `--allow-missing-base` does not waive it. Informational reports remain tolerant.
A named dangling baseline link is unreadable, not missing; the waiver applies only to an absent directory entry.
`--out` cannot replace a source file, including a discovered file or a filesystem alias. Choose a separate report path inside or outside the results directory.
Nested projects use workflow identities derived from the full repo-relative path, so matching basenames do not collide. A workflow must record this project's owner before init replaces or removes it. Ambiguous legacy workflows stay for manual review.
Config selectors remove whole `config` from pairing in both the CLI and comparison model; `config.<field>` remains, and no selector preserves whole-config pairing.
The TypeScript initializer retires unedited generated examples when switching runners changes the extension; edited variants require manual review. Python has one pytest example path.
Metric means remain finite when the raw sum overflows. An unrepresentable known delta is an explicit rescaling error, not a missing measurement.
Reports separate known input changes from outcome flips and do not pool different known inputs as case variability. Missing hashes retain legacy matching.
Score samples retain raw names and versions (`run["scores"][name][version]`). Distribution labels normally show the original `name@version`; only collisions require escaping `%` and `@` within the components.
JSON retains tags found only on removed, added or uncounted cases, with unavailable rates rather than measured zeros. Human rate tables omit empty cohorts. Known input changes contribute no tags.
Fisher flip p-values assume exchangeable trials under the null. Replayed or dependent trials need not satisfy that assumption; the p-value is descriptive, never a gate, and a large value does not establish noise.
Fisher work is reserved across the whole comparison before any tail is enumerated. The 10,000,000-term limit exits 2 with the series and case; immediate exact tails consume no budget.
The generated workflow evaluates the exact PR head and base commits named in its comment, not GitHub's default merge ref.
Generated summaries stay within GitHub's 1 MiB UTF-8 limit, including the final newline. Truncated summaries direct readers to the complete comparison artifact.
Cost failures show extra digits when rounding would make the unequal operands look equal. The USD gate itself remains unrounded.
Score histograms snap only binary64-scale roundoff near bin boundaries; a genuinely sub-boundary score such as `0.09999999995` stays below `0.1`.

## Init

`trialkit init` sets up evals in a pytest project: an example eval, the development dependencies in `pyproject.toml`, an `eval-results/` ignore rule and a GitHub pull-request workflow. The default fake model runs offline, with no key.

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

The workflow replays the evals of the pull request and of its base commit, compares them with `uvx trialkit@<version> compare --fail-on-regression`, and posts the comparison from a separate job. It installs with uv: the head with `uv sync --locked` when the project has a `uv.lock` (its own, or that of the uv workspace that holds it), and the base always with a plain `uv sync`. It holds no key and pins every action by commit SHA. A real model replays `evals/cassette.json` and records only with `TRIALKIT_RECORD=1` and the key of its provider (`OPENROUTER_API_KEY` or `ANTHROPIC_API_KEY`); recording costs money and replaces the cassette. The eval keeps using `trialkit.judge` with an injected byte transport; no SDK or global patch is needed. A real model with `--no-replay` gets no workflow, because a pull-request job must not hold a key.
Pytest replay requires a parseable JUnit report with at least one test and zero reported errors. Exit 0 requires at least one recorded eval case and zero reported failures. Exit 1 requires at least one reported failure and a recorded quality failure (`fail`). Setup, teardown and collection errors block preparation. A runner-failure notice follows the diagnostic comparison in the artifact and comment. The same command rejects a Vitest or Jest failed test that carries a second native failure, and a node:test `hookFailed` diagnostic, even beside a recorded quality failure. A recorded `xpass` is a native pass with a warning.
Unreadable history files, invalid records and duplicate results also block preparation; invalid optional trace spans do not.
A failing ordinary test in `evals/` can go undetected when an eval also records a quality failure because the workflow checks report totals, not individual test identities.
Python uses pytest on both sides. TypeScript workflows detect the base checkout's own runner at replay time and fail preparation if it cannot be determined.

For deliberate input changes or case removals, a reviewer reads the coverage line, then adds the PR label `dataset-change`. The generated workflow adds `--allow-dataset-change` only with that label and reruns when it is added or removed. The report still prints coverage and says when the dataset change was accepted. The label never waives lost verdicts or the other comparison gates.

Init adds to `.gitignore` and `pyproject.toml` and keeps the rest of them. A missing `eval-results/` line or a missing requirement is an update, written without `--force`; a requirement that the file already has stays as it is. A generated file that differs (the eval or the workflow) is a conflict, and one conflict blocks every write: init writes nothing and exits 1. `--force` replaces such a file. A `pyproject.toml` that init cannot edit (for example `dependency-groups` as an inline table) is a conflict that `--force` does not replace.

Init refuses duplicate keys in `pyproject.toml` and writes nothing. Remove the duplicate;
`--force` does not replace an invalid manifest.
Init rechecks every destination before committing files; an intervening edit or create stops all writes and asks you to rerun, even with `--force`.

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

- `--by <names>`: series labels, `config` or `config.<path>`, comma-separated; default `model,prompt`. `--by=` uses one series per eval.
- `--mark <labels>`: labels whose changes are marked; default `prompt` when not in `--by`. `--mark=` marks none.
- `--eval <name>`: select one eval; default all.
- `--since <date>`: keep runs at or after an ISO 8601 date or date-time; default no limit. A date is UTC; a zone-less date-time is local time.
- `--last <n>`: keep the latest `n` runs per series; default no limit.
- `--k <list>`: comma-separated positive integers for pass@k and pass^k; default off.
- `--format <format>`: `markdown` or `json`; required.
- `--out <file>`: write a file, or use `-` for stdout; default stdout.

## Compare

`compare` supports text, Markdown and JSON. It pairs the latest completed base run with the newest head run by eval and series, and compares cases with the same input. A series with base runs but no completed base fails for coverage, as does a newest incomplete head. It lists cases and series that it cannot compare.
A selected baseline with `stoppedBy` fails coverage even when every observed verdict compares; `baseStoppedBy` names the cause, and dataset-change or missing-base options cannot waive it.

Per-tag rates use comparable cases tagged on both sides. Tags with no shared cases remain listed.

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
- `--allow-missing-base`: allow a missing base path or absent base eval, with a notice; default off.
- `--allow-removed <eval>`: permit an eval with no head runs to be removed deliberately; repeatable.

Pass@k calculations allow at most 1,000,000 product iterations per command. Above the limit,
reduce `--k` or select fewer cases; the command exits 2 without a report or verdict.

The [regression rule](https://github.com/lzehrung/trialkit/blob/main/packages/cli/README.md#the-regression-rule) defines gate categories, coverage, exceptions, cost limits and statistical assumptions for both CLIs. The [shared CLI contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#comparison-gate) fixes exact output and selection rules.

Read coverage before rates. The summary separates quality regression, errors, coverage and cost. JSON exposes `coverage`, `failureCategories`, `errors`, paired `failure` and total `failed`. Markdown comments show the paired rate table; text and JSON also include descriptive pooled rates.
A short fixed-trial sample suppresses the paired interval and names each short side, case and observed/requested count; an enabled rate gate fails for coverage, not a rate regression, while `--no-gate-rate` keeps descriptive counts without that completeness gate.

Error messages in JSON flip records use the same first-line and path redaction as error evidence,
on both sides. URL previews omit userinfo and end at Unicode whitespace. Reasons for other
outcomes stay unchanged.

The CLI reports a count above `2^53 - 1` as an invalid line. A count sum above that limit stops the command with exit 2 and names the run or series. This distribution has no public comparison library API; the [shared contract](https://github.com/lzehrung/trialkit/blob/main/spec/cli.md#comparison-gate) defines comparison-model rules.

All commands support `--help`. `trialkit --version` prints the release version. Exit 0 means success; exit 1 means a conflict, failed gate or operational error; exit 2 means invalid arguments, an unsafe count sum, or a Fisher or pass@k calculation above its computation limit.
