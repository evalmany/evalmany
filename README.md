# trialkit

**Run LLM evals as regression tests in the Vitest or pytest suite you already run. Gate pull requests.**

trialkit runs each eval case as repeated trials with a pass rule in your existing test suite. Use scorers, LLM judges and decision-model judges to check answers, then gate pull requests on regressions. Vitest and pytest are the first-release paths; Jest and `node:test` adapters are also available.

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

Use `vitest run`: watch mode repeats every eval on each save. A run writes `eval-results/`; add that folder to `.gitignore`. [`examples/minimal`](examples/minimal) calls a real model with recorded replies.

## Why trialkit

- **Test and gate.** Keep LLM regression tests in Vitest or pytest. Repeat trials, separate `error` from `fail`, replay recorded model replies in CI, and compare results on pull requests. The gate fails on a regression: for example a tagged case that flips to fail, a former verdict that becomes `error`, a failed set check, a paired case-mean drop whose 95% interval is wholly below zero, or fewer than 80% of baseline verdict cases compared unless the dataset change is accepted. Untagged pass-to-fail flips are listed without failing it. See [the regression rule](packages/cli/README.md#the-regression-rule).
- **Choose how to score.** Use scorers, LLM judges or decision-model judges such as TypeSafe Jev and OpenAI Decisions. Use your own model client, or run core without a test runner.
- **No extra dependencies or platform.** Packages use the tools you already install as peers or Python dependencies. No account, hosted service or telemetry is required. Results are JSON Lines files; reporters are optional. See [Packages](#packages) and [when to use something else](#use-something-else-when).

## Requirements and install

The first-release paths are Vitest and pytest. `pnpm check` installs a packed Vitest app and runs the pytest quickstart.

| You write          | Needs                                                                                                   | Install                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| TypeScript, Vitest | Node.js 22.23.4 or later, TypeScript 5.4 or later, and Vitest 4.1.12+ or 5.0.3+ (upgrade from Vitest 3) | `npm install --save-dev @trialkit/core @trialkit/vitest vitest` |
| Python, pytest     | Python 3.11 or later and pytest >=9.0.3,<10                                                             | `pip install pytest-trialkit`                                   |

Jest, `node:test` and reporters are also available; `pnpm check` also installs packed Jest and `node:test` apps. Install [`@trialkit/jest`](packages/jest/README.md) or [`@trialkit/node-test`](packages/node-test/README.md) for those runners. For reports and the pull-request gate, install `trialkit` and `@trialkit/core` with npm (Node.js 22.23.4 or later), or `trialkit` with pip (Python 3.11 or later). [`pytest-trialkit`](python/pytest/README.md#example) has a pytest example. Python scorers and judges are separate installs: `trialkit-scorers` and `trialkit-judge`. [Packages](#packages) lists the peers.

npm installs into the nearest folder that already has a `package.json`. [Check that folder](packages/cli/README.md#install) before you install. Building from a clone needs pnpm: [Before the first release](#before-the-first-release).

## Before the first release

The registries do not have the packages yet. Build them from a clone and install the files (POSIX shell). Node.js 22.23.4 to 24 includes Corepack (`corepack enable pnpm`). On Node.js 25 or later, install pnpm 12.16.1 (`npm install --global pnpm@12.16.1`). The build also needs [uv](https://docs.astral.sh/uv/).

```sh
git clone https://github.com/lzehrung/trialkit && cd trialkit
pnpm install && pnpm build
TRIALKIT_DIST="$PWD/dist"
pnpm --filter "./packages/*" pack --pack-destination "$TRIALKIT_DIST"
uv build --all-packages --out-dir "$TRIALKIT_DIST"
```

In your project, install the tarballs you use (add `trialkit-0.1.0.tgz` for reports) and the wheels. A folder with no `package.json` needs one first: [Install](packages/cli/README.md#install).

```sh
npm install --save-dev "$TRIALKIT_DIST"/trialkit-core-0.1.0.tgz "$TRIALKIT_DIST"/trialkit-vitest-0.1.0.tgz vitest
pip install --find-links "$TRIALKIT_DIST" pytest-trialkit
```

The [examples](examples) run in the clone, after `pnpm install && pnpm build` for TypeScript or `uv sync` for Python. Each README names its first commands.

## Start here

- First eval without an API key: [Vitest](examples/minimal) or [pytest](examples/quickstart-pytest). The other [examples](examples) cover replay, a pull-request gate, an HTTP service, model comparison, drafted cases, metric calibration, [agent sessions](examples/agent), configs from a database and all three levels ([support-triage](examples/support-triage)).
- [Guide](docs/guide.md): scoring, judges, trial policies, replay and CI.
- Leaving OpenAI Evals, [Evalite](docs/migrating.md#from-evalite), promptfoo or vitest-evals: [migration notes](docs/migrating.md).

## Reports and CI

`npx trialkit init` writes a GitHub workflow that replays the evals on a pull request and on its base, runs `compare`, and posts the result as a comment ([what it writes](packages/cli/README.md#init)).

A run writes `eval-results/`. Add that folder to `.gitignore`. The first report reads that folder:

```sh
npx trialkit report eval-results --out eval-results/report.html
```

Keep the HTML private: it contains case inputs and outputs. To compare runs, first save the baseline JSONL files from `eval-results/` in `eval-history/`. Run the eval again, then compare:

```sh
npx trialkit compare eval-history eval-results --fail-on-regression
```

`compare` pairs runs by the `model` label. See [the regression rule](packages/cli/README.md#the-regression-rule) and [how to gate a pull request](docs/guide.md#gate-a-pull-request).

See [what a reviewer sees on a pull request](docs/guide.md#what-a-reviewer-sees-on-a-pull-request): a quality regression, a provider outage and a replay miss, with the next step for each.

Without Node.js, use `uvx trialkit report eval-results --format markdown` and `uvx trialkit compare eval-history eval-results --fail-on-regression`. The Python CLI writes Markdown and JSON; HTML needs the npm CLI.

## Packages

Most projects need a runner adapter with `@trialkit/core`, and `trialkit` for reports and the gate. The last column lists peers from your project. Optional peers are marked. `@trialkit/judge` optional peers are `@anthropic-ai/sdk` >=0.91.1 <1.0.0 || ^1.0.0, `ai` ^6.0.214 || ^7.0.4 and `@trialkit/cases`. `@trialkit/judge/openai` takes your client and declares no `openai` peer. Each range starts at the oldest release that has the APIs we use and no known security advisory; CI tests that release.

### TypeScript

| Package                                                       | Purpose                                                                    | Uses from your project                                 |
| ------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------ |
| [`@trialkit/vitest`](packages/vitest/README.md)               | Vitest adapter                                                             | `vitest` ^4.1.12 \|\| ^5.0.3                           |
| [`@trialkit/jest`](packages/jest/README.md)                   | Jest adapter                                                               | `jest` ^29 \|\| ^30                                    |
| [`@trialkit/node-test`](packages/node-test/README.md)         | `node:test` adapter                                                        | None (Node.js built-in)                                |
| [`@trialkit/core`](packages/core/README.md)                   | Run evals without a test runner                                            | None                                                   |
| [`@trialkit/scorers`](packages/scorers/README.md)             | Exact match, regex, schema validation and other scorers                    | None; `schema` takes your Standard Schema validator    |
| [`@trialkit/judge`](packages/judge/README.md)                 | LLM judges, calibration and drafts of cases for review                     | Optional: `@anthropic-ai/sdk`, `ai`, `@trialkit/cases` |
| [`@trialkit/replay`](packages/replay/README.md)               | Record HTTP replies and replay offline                                     | None                                                   |
| [`@trialkit/cases`](packages/cases/README.md)                 | Cases from YAML and TOML files; drafts to YAML or JSON Lines               | Optional: `yaml` ^2.8.3 or `smol-toml` ^1.9            |
| [`trialkit`](packages/cli/README.md)                          | Reports and regression gates                                               | Optional: `@trialkit/cases`                            |
| [`@trialkit/report-junit`](packages/report-junit/README.md)   | JUnit XML                                                                  | None                                                   |
| [`@trialkit/report-otel`](packages/report-otel/README.md)     | OpenTelemetry                                                              | `@opentelemetry/api` ^1                                |
| [`@trialkit/report-mlflow`](packages/report-mlflow/README.md) | MLflow and Databricks                                                      | None                                                   |
| [`@trialkit/studio`](packages/studio/README.md)               | Alpha, parked: local page to edit config and cases, run trials and compare | `@trialkit/core`, `trialkit`                           |

### Python

| Package                                                    | Purpose                                                              | Uses from your project                                                   |
| ---------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [`pytest-trialkit`](python/pytest/README.md)               | pytest plugin                                                        | `pytest` >=9.0.3,<10                                                     |
| [`trialkit-core`](python/core/README.md)                   | Python core                                                          | None                                                                     |
| [`trialkit`](python/cli/README.md)                         | Python CLI: init, reports and regression gates                       | None                                                                     |
| [`trialkit-scorers`](python/scorers/README.md)             | Deterministic scorers                                                | None                                                                     |
| [`trialkit-cases`](python/cases/README.md)                 | Cases from YAML and TOML files; drafts to YAML or JSON Lines         | TOML: standard library; YAML: extra `ruamel.yaml`                        |
| [`trialkit-judge`](python/judge/README.md)                 | Judges, calibration, an OpenAI-compatible client and drafts of cases | None (standard library HTTP)                                             |
| [`trialkit-replay`](python/replay/README.md)               | HTTP record and replay; cassettes shared with TypeScript             | Optional `httpx2` >=2.12,<3, `httpx` >=0.28.1,<0.29, or `trialkit-judge` |
| [`trialkit-report-mlflow`](python/report-mlflow/README.md) | MLflow reporter                                                      | None (standard library HTTP)                                             |
| [`trialkit-report-otel`](python/report-otel/README.md)     | OpenTelemetry reporter                                               | `opentelemetry-api` >=1.45.2,<2                                          |

## Use something else when

- You want hosted traces, dashboards and team review: LangSmith, Arize Phoenix or Braintrust. LangSmith and Phoenix also run evals in pytest, Vitest and Jest, and record them to their platforms.
- You want prompt × model matrices from config files or red teaming (promptfoo, now part of OpenAI), or a large library of built-in RAG and agent metrics in pytest (DeepEval).
- You benchmark models, not features of your app: Inspect AI.

<!-- comparison:start -->

Documented features and npm footprint, retrieved 2026-11-03 to 2026-11-23. **?** means not established by the source, not absent. npm counts are direct dependencies / packages that a fresh `npm install` adds, including resolved peers; — is a Python distribution. [Versions, methods and evidence](https://lzehrung.github.io/trialkit/comparison/).

| Tool           | Runs in                                  | Repeats              | Error / fail     | Results / service                       | npm deps / installed |
| -------------- | ---------------------------------------- | -------------------- | ---------------- | --------------------------------------- | -------------------- |
| **trialkit**   | **Vitest/Jest/node:test/pytest (TS/Py)** | **trials + verdict** | **Separate**     | **JSONL + HTML; No service**            | **0 / 37**           |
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
- [DeepEval metric checklist](https://lzehrung.github.io/trialkit/comparison/deepeval-checklist/): 68 metrics with sources. trialkit is ahead on 2 and at parity on 61. It leaves 5 out of scope.

<!-- comparison:end -->

[Migrating](docs/migrating.md) · [Design](docs/design.md) · [Contributing](CONTRIBUTING.md)
