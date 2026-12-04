# trialkit

**Run LLM evals as regression tests in the Vitest or pytest suite you already run. Gate pull requests.**

trialkit runs repeated trials and records the results in the test runner you already use. Score each answer, then compare runs before you merge a change.

> Pre-release: not published to npm or PyPI yet. Run the recorded example from a clone below, or [install built packages in your app](#before-the-first-release).
> Node.js 22.23.4–24: run `corepack enable pnpm`.
> Node.js 25 or later: run `npm install --global pnpm@12.16.1`.

Try the recorded SDK example from a clone:

```sh
git clone https://github.com/lzehrung/trialkit && cd trialkit
pnpm install && pnpm build
cd examples/minimal
node ../../scripts/run-offline.mjs "pnpm test"  # offline: replays recorded replies; no API key
```

In your own app, [install the packages](#requirements-and-install) and add this standalone eval:

```ts
// evals/classify.eval.test.ts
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

Run this from your app, not the clone example. Use run mode, not watch mode. `earlyStop: false` runs all three trials. `labels` name the series, and `regression` marks a case that must keep passing. Add `eval-results/` to `.gitignore`.

```sh
npx vitest run evals --reporter=verbose
```

`evals` is Vitest's file filter: it runs the test files whose path contains `evals`, such as the `evals/` folder that `trialkit init` creates. Use the path of your own eval files if they live elsewhere.

```text
 ✓ evals/classify.eval.test.ts > classify > double-charge

   ❯ trials
     ↳ 3/3 trials passed
```


## Why trialkit

- **Test and gate.** Keep LLM evals in Vitest or pytest. Replay model replies in CI and compare each pull request with its base. The gate reports quality regressions, errors, coverage and cost separately. Tag cases that must keep passing. See [the regression rule](packages/cli/README.md#the-regression-rule) for the exact conditions.
- **Choose how to score.** Use scorers, LLM judges or decision-model judges such as TypeSafe Jev and OpenAI Decisions. Use your own model client, or run core without a test runner.
- **No extra dependencies or platform.** Packages use the tools you already install as peers or Python dependencies. No account, hosted service or telemetry is required. Results are JSON Lines files; reporters are optional. See [Packages](#packages) and [when to use something else](#use-something-else-when).

## Requirements and install

The first-release paths are Vitest and pytest. `pnpm check` installs a packed Vitest app and runs the pytest quickstart.

| You write          | Needs                                                                                                   | Install                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| TypeScript, Vitest | Node.js 22.23.4 or later, TypeScript 5.4 or later, and Vitest 4.1.12+ or 5.0.3+ (upgrade from Vitest 3) | `npm install --save-dev @trialkit/core @trialkit/vitest vitest` |
| Python, pytest     | Python 3.11 or later and pytest >=9.0.3,<10                                                             | `pip install pytest-trialkit`                                   |

Jest, `node:test` and reporters are also available; `pnpm check` also installs packed Jest and `node:test` apps. Install [`@trialkit/jest`](packages/jest/README.md) or [`@trialkit/node-test`](packages/node-test/README.md) for those runners. For reports and the pull-request gate, install `trialkit` and `@trialkit/core` with npm (Node.js 22.23.4 or later), or `trialkit` with pip (Python 3.11 or later). [`pytest-trialkit`](python/pytest/README.md#example) has a pytest example. Python scorers and judges are separate installs: `trialkit-scorers` and `trialkit-judge`. [Packages](#packages) lists the peers.

Writing your own adapter? See [Runner adapters](packages/core/README.md#runner-adapters).

npm installs into the nearest folder that already has a `package.json`. [Check that folder](packages/cli/README.md#install) before you install. Building from a clone needs pnpm: [Before the first release](#before-the-first-release).

## Before the first release

[Set up Node.js and pnpm](CONTRIBUTING.md#development) before you build the packages from a clone. The build also needs [uv](https://docs.astral.sh/uv/). Run these commands in a POSIX shell:

```sh
git clone https://github.com/lzehrung/trialkit && cd trialkit
pnpm install && pnpm build
TRIALKIT_DIST="$PWD/dist"
pnpm --filter "./packages/*" pack --pack-destination "$TRIALKIT_DIST"
uv build --all-packages --out-dir "$TRIALKIT_DIST"
```

Switch to your app. Use the tarballs for Vitest or the wheels in your active Python environment. A Node.js project with no `package.json` needs one first: [Install](packages/cli/README.md#install).

```sh
# Vitest and the npm CLI
npm install --save-dev "$TRIALKIT_DIST"/trialkit-core-0.1.0.tgz "$TRIALKIT_DIST"/trialkit-vitest-0.1.0.tgz "$TRIALKIT_DIST"/trialkit-0.1.0.tgz vitest

# pytest and the Python CLI
python -m pip install "$TRIALKIT_DIST"/trialkit_core-0.1.0-py3-none-any.whl "$TRIALKIT_DIST"/pytest_trialkit-0.1.0-py3-none-any.whl "$TRIALKIT_DIST"/trialkit-0.1.0-py3-none-any.whl
```

The [examples](examples) run in the clone, after `pnpm install && pnpm build` for TypeScript or `uv sync` for Python. Each README names its first commands.

## Start here

- First eval without an API key: [Vitest](examples/minimal) or [pytest](examples/quickstart-pytest). Write one in your app with the [guide](docs/guide.md).
- [Share trial-policy defaults](docs/guide.md#share-a-policy-across-evals) across eval files without changing runner configuration.
- [Read the first report](#reports-and-ci), then [compare runs](docs/guide.md#history-and-reports).
- [Gate a pull request](docs/guide.md#gate-a-pull-request) with recorded replies. See the [examples](examples) or [migration notes](docs/migrating.md) for more.

## Reports and CI

After your first eval, read `eval-results/` with the CLI installed in your app:

```sh
npx trialkit report eval-results --out eval-results/report.html
# Or, in the Python environment where you installed the wheels:
trialkit report eval-results --format markdown
```

In a synced Python clone, use `uv run --no-sync trialkit report eval-results --format markdown`. Keep HTML reports private: they include case inputs and outputs.

- Save a baseline and [compare runs](docs/guide.md#history-and-reports) when you need trends or a gate.
- `npx trialkit init` (TypeScript) or `trialkit init` (Python) writes a GitHub workflow. Use a published release before you run it unchanged. See [Gate a pull request](docs/guide.md#gate-a-pull-request).
- See [what a reviewer sees](docs/guide.md#what-a-reviewer-sees-on-a-pull-request) for a quality regression, a provider outage and a replay miss.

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
- You want prompt × model matrices from config files or red teaming (promptfoo, now part of OpenAI), or DeepEval for its perceptual voice metrics, Synthesizer input evolution or hosted Confident AI platform.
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
- [DeepEval metric checklist](https://lzehrung.github.io/trialkit/comparison/deepeval-checklist/): 75 metrics with sources. trialkit is ahead on 2 and at parity on 67. It is behind on 4, each with a plan. It leaves 2 out of scope.

<!-- comparison:end -->

[Migrating](docs/migrating.md) · [Design](docs/design.md) · [Contributing](CONTRIBUTING.md)
