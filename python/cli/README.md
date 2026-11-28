# trialkit

Run the trialkit CLI without Node.js. Install the `trialkit` Python distribution or run it with `uvx trialkit`.

```sh
uvx trialkit init --yes
uvx trialkit report eval-results --format markdown
uvx trialkit compare base-results eval-results --format markdown --fail-on-regression
```

Requires Python 3.11 or later and `trialkit-core`. No Node.js installation is needed.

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

For deliberate input changes or case removals, a reviewer reads the coverage line, then adds the PR label `dataset-change`. The generated workflow adds `--allow-dataset-change` only with that label and reruns when it is added or removed. The report still prints coverage and says when the dataset change was accepted. The label never waives lost verdicts or the other comparison gates.

Init adds to `.gitignore` and `pyproject.toml` and keeps the rest of them. A missing `eval-results/` line or a missing requirement is an update, written without `--force`; a requirement that the file already has stays as it is. A generated file that differs (the eval or the workflow) is a conflict, and one conflict blocks every write: init writes nothing and exits 1. `--force` replaces such a file. A `pyproject.toml` that init cannot edit (for example `dependency-groups` as an inline table) is a conflict that `--force` does not replace.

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

- `--by <names>`: series labels, `config` or `config.<path>`, comma-separated; default `model,prompt`. `--by=` uses one series per eval.
- `--mark <labels>`: labels whose changes are marked; default `prompt` when not in `--by`. `--mark=` marks none.
- `--eval <name>`: select one eval; default all.
- `--since <date>`: keep runs at or after an ISO 8601 date or date-time; default no limit. A date is UTC; a zone-less date-time is local time.
- `--last <n>`: keep the latest `n` runs per series; default no limit.
- `--k <list>`: comma-separated positive integers for pass@k and pass^k; default off.
- `--format <format>`: `markdown` or `json`; required.
- `--out <file>`: write a file, or use `-` for stdout; default stdout.

## Compare

`compare` supports text, Markdown and JSON. It pairs the latest completed base run with the newest head run by eval and series, and compares cases with the same input. A newest incomplete head fails for coverage, not quality. It lists cases and series that it cannot compare.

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

`--max-cost` can fail even without `--fail-on-regression`. An allowed missing base does not waive head completion or the cost gate. A completed base series with verdicts fails for coverage when it has no head or comparable case. `--allow-removed` permits only an eval absent from the unfiltered head history, not one hidden by `--head-config`. With no compared series, all selected series must be allowed removals for that option to let the command pass. The [CLI reference](https://github.com/lzehrung/trialkit/blob/main/packages/cli/README.md#the-regression-rule) explains the gate, selectors, statistics and output.

Every format starts with numeric baseline coverage, in total and per series. The denominator is
unique baseline cases with a verdict, not trials. Below the floor, `--fail-on-regression` fails.
Dataset-change acceptance keeps the original coverage visible, says `dataset change accepted`,
and requires the retained cases to meet the floor. It does not waive partial or incomplete runs,
errors, tagged removals or nothing compared. Removal and missing-base options retain their
separate rules.

The summary counts failed series and names quality regression, errors, coverage and cost.
Only covered pass-to-fail cases, failed set-check changes and paired rate drops are quality
regressions. Every errored head case or check fails separately, including added cases and errors
already present in base. Recorded `errorClass` splits infrastructure from misuse; old histories
are unclassified. Each error shows its first-line message, clipped to 200 characters. At the first
`/` or `\`, the CLI cuts and appends `[path]`. For an HTTP(S) URL at that separator, it keeps
only the scheme and host before `[path]`. Nothing after the cut is retained, including URL paths
or adjacent fields. The comment has no stack. Missing text says `message not recorded`.

JSON has `failureCategories` per series and in total, `errors` per series, detailed paired
`failure`, and total `failed`. These replace `regression` and `regressed`. Category values are
`quality-regression`, `errors-infrastructure`, `errors-misuse`, `errors-unclassified`, `coverage`
and `cost`, in that order. An outage or replay miss is an error, not a quality regression.

The rate gate uses one equally weighted head-minus-base trial pass rate per case, with the
Agresti–Min Wald+2 paired interval ([2005, equation (2)](https://doi.org/10.1002/sim.1781)).
It reduces to the matched-binary method with one trial per case; the fractional-rate extension
uses the first two moments. This approximate 95% interval measures generalization to new
independent cases of this dataset, not repeated-trial noise. One case gets `[-1, 1]`, and
repeated deterministic trials do not increase the sample size. Each rate shows cases and trials.
Markdown compare comments show only the paired rate table used by the gate. Text and JSON keep
the descriptive pooled tables too. The note “A flip that no --gate-flips tag covers does not fail
the gate.” appears only for a flip outside the resolved flip-gate coverage. A tagged case with
`--gate-flips=none` is not covered.
If either side stops cases early, the paired interval is unavailable; other gate rules still apply.
The [shared formula and fixtures](https://github.com/lzehrung/trialkit/blob/main/spec/usage-and-rates.md#paired-case-change)
and the [simulation table](https://github.com/lzehrung/trialkit/blob/main/packages/cli/README.md#the-regression-rule)
state the method's assumptions and limits. No independent-trial power estimate is printed.
Fisher tails still have a 10,000,000-table limit; exceeding it exits 2 with a named error.

The Python implementation reports a count above `2^53 - 1` as an invalid line. Its history reader, summary and comparison raise an internal `UnsafeCountError` (an `Exception` subclass) when a count sum exceeds that limit. The CLI catches it, prints the run or series, and exits 2; the Python distribution does not expose those functions as a library API.

The internal Python comparison model follows the same rule as the public TypeScript API:
it takes complete histories and applies `CompareOptions.base_config` and `head_config` inside
`compare_runs`, before comparing selected runs. These lists use CLI selector syntax and default
to no filtering. `min_coverage` defaults to `0.8`; `allow_dataset_change` defaults to `False` and both validate at creation. Removal eligibility uses the supplied head before filtering; no fourth history
argument is needed. Both forms, with omitted or supplied options, use that history as the
evidence. The library cannot recover runs discarded by a caller before the call. A genuinely
absent eval remains eligible for `allow_removed` without config filtering.
Hash prefixes must identify at most one distinct full hash after all selectors have matched.
Several runs with the same full hash are allowed. Ambiguity errors name `base_config` or
`head_config` in the model, and the flag and input path in the CLI.

All commands support `--help`. `trialkit --version` prints the release version. Exit 0 means success; exit 1 means a conflict, failed gate or operational error; exit 2 means invalid arguments, an unsafe count sum or a comparison that exceeds the Fisher computation limit.
