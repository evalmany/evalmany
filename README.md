# trialkit

**Primitives for testing LLM code. No extra dependencies. No platform.**

trialkit adds what a test runner lacks for code that answers differently on each run: repeated trials with a pass rule, an `error` outcome for outages, scorers and LLM judges, and results as JSON Lines files. Use it in Vitest, Jest, `node:test` or pytest, with your own model client.

> Pre-release: not published to npm or PyPI yet. Until the first release, [install from a clone](#before-the-first-release).

```sh
npm install --save-dev @trialkit/core @trialkit/vitest vitest
```

```ts
// classify.eval.test.ts
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';

// Your app's own function. This stub keeps the example runnable: call your model here.
const classify = (ticket: string): string => (/charge|refund/i.test(ticket) ? 'billing' : 'other');

describeEval(
  'classify',
  {
    task: classify,
    trials: 3,
    verdict: 'majority',
    earlyStop: false,
    labels: { model: 'stub' },
  },
  (it) => {
    it('double-charge', { tags: ['regression'] }, async ({ run }) => {
      expect(await run('I was charged twice.')).toBe('billing');
    });
  },
);
```

Run with `npx vitest run --reporter=verbose`: the default reporter shows trial counts for failing cases only.

```text
 ✓ classify.eval.test.ts > classify > double-charge 9ms

   ❯ trials
     ↳ 3/3 trials passed
```

Three trials run and a majority (two passes) decides. `earlyStop: false` runs all three, so that runs compare like with like. `labels` name the series that `report` and `compare` pair runs by, and the `regression` tag marks a case that the pull-request gate must not lose.

Use `vitest run`: watch mode repeats every eval, with its model calls, on each save. A run writes `eval-results/` with every input and output, so add that folder to `.gitignore`; the report in [Reports and CI](#reports-and-ci) goes there too. `npx trialkit init` writes an example like this one, the ignore line, npm scripts and a GitHub workflow. [`examples/minimal`](examples/minimal) calls a real model with recorded replies.

## Why trialkit

- **No extra dependencies.** A trialkit package depends on trialkit and, for an integration, on a tool you already use: your test runner, model client, OpenTelemetry API or YAML/TOML parser. That tool is a peer (npm) or a wide version range (Python), so your installed copy is used. See [Packages](#packages).
- **No platform.** No account, hosted service or telemetry. Results are JSON Lines files; reporters for MLflow and Databricks, OpenTelemetry and JUnit are optional packages.
- **Primitives, not a framework.** Trials and verdicts, `error` apart from `fail`, scorers, judges, HTTP replay and a pull-request gate that lists untagged flips without failing on them. Tagged flips still fail the gate. Use one without the others; core also runs without a test runner.

Not sure that trialkit fits? See [when to use something else](#use-something-else-when).

## Requirements and install

| You write                                   | Needs                                                                                                                                       | Install                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| TypeScript with Vitest, Jest or `node:test` | Node.js 22.23.4 or later, TypeScript 5.4 or later, and Vitest 4.1.12+ or 5.0.3+ (on Vitest 3, upgrade first), Jest 29 or 30, or `node:test` | The command above                                                           |
| Python with pytest                          | Python 3.11 or later and pytest 9                                                                                                           | `pip install pytest-trialkit`                                               |
| Reports and the pull-request gate           | Node.js, as above, or Python 3.11 or later                                                                                                  | `npm install --save-dev trialkit @trialkit/core`, or `pip install trialkit` |

The command above installs the Vitest adapter; for the other runners, install [`@trialkit/jest`](packages/jest/README.md) or [`@trialkit/node-test`](packages/node-test/README.md). [Packages](#packages) lists the supported versions of each runner and model client. [`pytest-trialkit`](python/pytest/README.md#example) has a pytest example; its scorers and judges are the separate installs `trialkit-scorers` and `trialkit-judge`.

A Python project has no `package.json`, and without one npm installs into the nearest parent folder that has one. Run `npm init -y` in the project folder first, and check that `npm prefix` prints that folder. To install nothing, run `npx --package trialkit --package @trialkit/core trialkit report eval-results`.

Use Node.js 22.23.4 or later for supported Node installations. Yarn Classic can bypass an engine check with `--ignore-engines`, but an older Node release remains unsupported.

## Before the first release

The registries do not have the packages yet. Build them from a clone, which needs pnpm (`corepack enable pnpm`) and [uv](https://docs.astral.sh/uv/), and install the files (POSIX shell):

```sh
git clone https://github.com/lzehrung/trialkit && cd trialkit
pnpm install && pnpm build
TRIALKIT_DIST="$PWD/dist"
pnpm --filter "./packages/*" pack --pack-destination "$TRIALKIT_DIST"
uv build --all-packages --out-dir "$TRIALKIT_DIST"
```

Then, in your own project, install the tarballs of the packages that you use (add `trialkit-0.1.0.tgz` for reports) and the wheels. A project with no `package.json` needs `npm init -y` first, and `npm prefix` must print the project folder: without a `package.json`, npm installs into the nearest parent folder that has one.

```sh
npm init -y   # only if the folder has no package.json
npm prefix    # prints this folder
npm install --save-dev "$TRIALKIT_DIST"/trialkit-core-0.1.0.tgz "$TRIALKIT_DIST"/trialkit-vitest-0.1.0.tgz vitest
pip install --find-links "$TRIALKIT_DIST" pytest-trialkit
```

The [examples](examples) run in the clone, after `pnpm install && pnpm build` for TypeScript or `uv sync` for Python. Each README names its first commands.

## Start here

- First eval without an API key: [Vitest](examples/minimal) or [pytest](examples/quickstart-pytest). The other [examples](examples) cover replay, a pull-request gate, an HTTP service, model comparison, drafted cases, metric calibration, [agent sessions](examples/agent), configs from a database and all three levels ([support-triage](examples/support-triage)).
- [Guide](docs/guide.md): scoring, judges, trial policies, replay and CI.
- Leaving OpenAI Evals, [Evalite](docs/migrating.md#from-evalite), promptfoo or vitest-evals: [migration notes](docs/migrating.md).


## Reports and CI

`npx trialkit init` writes a GitHub workflow that replays the evals on a pull request and on its base, runs `compare`, and posts the result as a comment ([what it writes](packages/cli/README.md#init)). The same two commands work by hand:

```sh
npx trialkit report eval-history --by model --out eval-results/report.html
npx trialkit compare eval-history eval-results --fail-on-regression
```

Keep past runs in `eval-history`, and give each run a `model` label: `compare` pairs runs by it (`--by` picks other labels). `report` shows pass rates, scores and trials as HTML (the default), Markdown or JSON. The HTML holds case inputs and outputs, so `--out eval-results/report.html` writes it under the ignored folder. With `--fail-on-regression`, `compare` exits 1 when a case tagged `regression` stops passing, a case that had a verdict ends in `error`, a set check stops passing, the trial pass rate falls significantly, or the head run is incomplete. Any other flip is listed and does not fail ([all rules](packages/cli/README.md#the-regression-rule), [example report](docs/guide.md#history-and-reports)). Let `compare` gate, not the eval step: [Gate a pull request](docs/guide.md#gate-a-pull-request).

Python: `uvx trialkit compare eval-history eval-results --fail-on-regression` runs without Node.js; Python reports use Markdown or JSON.

## Packages

Each package depends only on trialkit and the tool in its last column. Most projects need a runner adapter with `@trialkit/core`, and `trialkit` for reports and the gate. Each range starts at the oldest release that has the APIs we use and no known security advisory; CI tests that release.

### TypeScript

| Package                                                       | Purpose                                                                    | Uses from your project                                       |
| ------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| [`@trialkit/vitest`](packages/vitest/README.md)               | Vitest adapter                                                             | `vitest` ^4.1.12 \|\| ^5.0.3                                 |
| [`@trialkit/jest`](packages/jest/README.md)                   | Jest adapter                                                               | `jest` ^29 \|\| ^30                                          |
| [`@trialkit/node-test`](packages/node-test/README.md)         | `node:test` adapter                                                        | None (Node.js built-in)                                      |
| [`@trialkit/core`](packages/core/README.md)                   | Run evals without a test runner                                            | None                                                         |
| [`@trialkit/scorers`](packages/scorers/README.md)             | Exact match, regex, schema validation and other scorers                    | None; `schema` takes your Standard Schema validator          |
| [`@trialkit/judge`](packages/judge/README.md)                 | LLM judges, calibration and drafts of cases for review                     | Optional: `openai` ^4.55 to ^7, or `ai` ^6.0.214 \|\| ^7.0.4 |
| [`@trialkit/replay`](packages/replay/README.md)               | Record HTTP replies and replay offline                                     | None                                                         |
| [`@trialkit/cases`](packages/cases/README.md)                 | Cases from YAML and TOML files; drafts to YAML or JSON Lines               | Optional: `yaml` ^2.8.3 or `smol-toml` ^1.9                  |
| [`trialkit`](packages/cli/README.md)                          | Reports and regression gates                                               | None                                                         |
| [`@trialkit/report-junit`](packages/report-junit/README.md)   | JUnit XML                                                                  | None                                                         |
| [`@trialkit/report-otel`](packages/report-otel/README.md)     | OpenTelemetry                                                              | `@opentelemetry/api` ^1                                      |
| [`@trialkit/report-mlflow`](packages/report-mlflow/README.md) | MLflow and Databricks                                                      | None                                                         |
| [`@trialkit/studio`](packages/studio/README.md)               | Alpha, parked: local page to edit config and cases, run trials and compare | `@trialkit/core`, `trialkit`                                 |

### Python

| Package                                                    | Purpose                                                              | Uses from your project                            |
| ---------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------- |
| [`pytest-trialkit`](python/pytest/README.md)               | pytest plugin                                                        | `pytest` >=9.0.3,<10                              |
| [`trialkit-core`](python/core/README.md)                   | Python core                                                          | None                                              |
| [`trialkit`](python/cli/README.md)                         | Python CLI: init, reports and regression gates                       | None                                              |
| [`trialkit-scorers`](python/scorers/README.md)             | Deterministic scorers                                                | None                                              |
| [`trialkit-cases`](python/cases/README.md)                 | Cases from YAML and TOML files; drafts to YAML or JSON Lines         | TOML: standard library; YAML: extra `ruamel.yaml` |
| [`trialkit-judge`](python/judge/README.md)                 | Judges, calibration, an OpenAI-compatible client and drafts of cases | None (standard library HTTP)                      |
| [`trialkit-report-mlflow`](python/report-mlflow/README.md) | MLflow reporter                                                      | None (standard library HTTP)                      |
| [`trialkit-report-otel`](python/report-otel/README.md)     | OpenTelemetry reporter                                               | `opentelemetry-api` >=1.45.2,<2                   |

## Use something else when

- You want hosted traces, dashboards and team review: LangSmith, Arize Phoenix or Braintrust. LangSmith and Phoenix also run evals in pytest, Vitest and Jest, and record them to their platforms.
- You want prompt × model matrices from config files or red teaming (promptfoo, now part of OpenAI), or a large library of built-in RAG and agent metrics in pytest (DeepEval).
- You benchmark models, not features of your app: Inspect AI.

<!-- comparison:start -->

Documented features and npm footprint, retrieved 2026-11-03 to 2026-11-19. **?** means not established by the source, not absent. npm counts are direct dependencies / packages that a fresh `npm install` adds, including resolved peers; — is a Python distribution. [Versions, methods and evidence](https://lzehrung.github.io/trialkit/comparison/).

| Tool           | Runs in                                  | Repeats              | Error / fail     | Results / service                       | npm deps / installed |
| -------------- | ---------------------------------------- | -------------------- | ---------------- | --------------------------------------- | -------------------- |
| **trialkit**   | **Vitest/Jest/node:test/pytest (TS/Py)** | **trials + verdict** | **Separate**     | **JSONL + HTML; No service**            | **0 / 2**            |
| promptfoo      | Own CLI (TS/YAML)                        | --repeat             | Separate         | Local + viewer; Cloud optional          | 76 / 613             |
| evalite        | Vitest-based CLI (TS)                    | trialCount           | ?                | Memory, SQLite opt-in; No service       | 14 / 129             |
| vitest-evals   | Vitest + harness (TS)                    | ?                    | Errors kept      | JSON + viewer; No service               | 2 / 48               |
| viteval        | Vitest-based CLI (TS)                    | retries on fail      | Errors fail      | Local + dashboard; No service           | 5 / 451              |
| Braintrust     | SDK + CLI (TS/Py + more)                 | trialCount           | Errors + score 0 | Platform history; Local runs too        | 28 / 116             |
| LangSmith      | Vitest/Jest/pytest (TS/Py)               | ?                    | ?                | Platform history; Untracked runs local  | 1 / 5                |
| Arize Phoenix  | Vitest/Jest/pytest (TS/Py)               | repetitions          | ?                | Platform history; Untracked runs local  | 7 / 57               |
| DeepEval       | pytest/Vitest (TS/Py)                    | --repeat (Py)        | Separate         | Local JSON/SQLite; Cloud optional       | 20 / 212             |
| pydantic-evals | Library/CLI (Py)                         | repeat               | Separate         | ?; ?                                    | — / —                |
| Inspect AI     | Own CLI (Py)                             | epochs               | Sample errors    | JSON + viewer; No service               | — / —                |
| Mastra evals   | Mastra/Vitest (TS)                       | ?                    | Separate         | Database + Studio; Local storage option | 4 / 153              |

- [Feature matrix against DeepEval](https://lzehrung.github.io/trialkit/comparison/#feature-matrix-against-deepeval): 20 features with sources. trialkit is ahead on 8 and at parity on 6. It leaves 6 out of scope.
- [DeepEval metric checklist](https://lzehrung.github.io/trialkit/comparison/deepeval-checklist/): 66 metrics with sources. trialkit is ahead on 2 and at parity on 43. It is behind on 16, each with a plan. It leaves 5 out of scope.

<!-- comparison:end -->

[Migrating](docs/migrating.md) · [Design](docs/design.md) · [Contributing](CONTRIBUTING.md)
