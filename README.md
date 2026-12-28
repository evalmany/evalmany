<p align="center"><img src="site/public/logo.svg" width="160" alt="A robot holding a clipboard of check marks"></p>

# evalmany

**Run LLM evals as regression tests in the Vitest or pytest suite you already run. No extra dependencies.**

evalmany runs repeated trials and records the results in the test runner you already use. Score each answer, then compare runs before you merge a change.

> Pre-release: not published to npm or PyPI yet. Run the recorded example from a clone below, or [install built packages in your app](#before-the-first-release).
> Node.js 22.23.4–24: run `corepack enable pnpm`.
> Node.js 25 or later: run `npm install --global pnpm@12.16.1`.

Try the recorded SDK example from a clone:

```sh
git clone https://github.com/evalmany/evalmany && cd evalmany
pnpm install && pnpm build
cd examples/minimal
node ../../scripts/run-offline.mjs "pnpm test"  # offline: replays recorded replies; no API key
```

In your own app, [install the packages](#requirements-and-install) and add this standalone eval:

```ts
// evals/classify.eval.test.ts
import { describeEval } from '@evalmany/vitest';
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

Run it in run mode, not watch mode. `earlyStop: false` runs all three trials, the `labels` entry names the model so that reports group its runs, and the `regression` tag makes the pull request gate fail if this case turns from pass to fail. Add `eval-results/` to `.gitignore`.

```sh
npx vitest run evals --reporter=verbose
```

`evals` is Vitest's file filter: it matches paths that contain `evals`, such as the folder `evalmany init` creates. Pass your own path if your evals live elsewhere.

```text
 ✓ evals/classify.eval.test.ts > classify > double-charge

   ❯ trials
     ↳ 3/3 trials passed
```


## Why evalmany

- **Test and gate.** Keep evals in Vitest or pytest. Replay replies in CI and compare PRs; the gate separates regressions, errors, coverage, and cost ([regression rule](packages/cli/README.md#the-regression-rule)).
- **Choose how to score.** Use deterministic scorers, LLM judges, or decision-model judges (TypeSafe Jev, OpenAI Decisions). Bring your own client, or run core without a runner.
- **No extra dependencies or platform.** Packages use your installed tools as peers with no account or telemetry. Results are JSON Lines files ([Packages](#packages), [alternatives](#use-something-else-when)).

## Requirements and install

| Runner                                      | Requirements                                                                                                                  | Install                                                                  | Run                                       |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------- |
| [Vitest](packages/vitest/README.md)         | Node.js 22.23.4+, TypeScript 5.4+, Vitest `^4.1.12 \|\| ^5.0.3`                                                               | `npm install --save-dev @evalmany/core @evalmany/vitest vitest evalmany` | `npx vitest run evals --reporter=verbose` |
| [Jest](packages/jest/README.md)             | Node.js 22.23.4+, TypeScript 5.4+, Jest `^29.0.0 \|\| ^30.0.0`, and a [TypeScript transform](packages/jest/README.md#install) | `npm install --save-dev @evalmany/core @evalmany/jest jest evalmany`     | `npx jest evals`                          |
| [`node:test`](packages/node-test/README.md) | Node.js 22.23.4+, TypeScript 5.4+                                                                                             | `npm install --save-dev @evalmany/core @evalmany/node-test evalmany`     | `node --test "evals/**/*.test.ts"`        |
| [pytest](python/pytest/README.md#example)   | Python 3.11+, pytest `>=9.0.3,<10`                                                                                            | `pip install pytest-evalmany evalmany`                                   | `python -m pytest evals -v`               |

- **CLI (`evalmany`):** HTML, Markdown and JSON reports and PR gates. The install commands above include it: `evalmany` from npm (Node.js 22.23.4+) or from pip (Python 3.11+). `--open` needs the npm CLI. Python scorers and judges install separately (`evalmany-scorers`, `evalmany-judge`).
- **Bootstrap with `evalmany init`:** Run `npx evalmany init` (TypeScript) or `evalmany init` (Python) to create starter evals in `evals/` and a GitHub PR gate workflow.
- **`node:test` and plain `node`:** The TypeScript and `.js` examples are ES modules. `npm init -y` can make a CommonJS project, so run `npm pkg set type=module` there first.
- **Install problems:** `npm` installs into the nearest parent folder with a `package.json` ([check that folder first](packages/cli/README.md#install)). Upgrade from Vitest 3 before you install `@evalmany/vitest`. For `EBADENGINE` or a resolver error, see [Fix an install error](docs/guide.md#fix-an-install-error). For an Anthropic `temperature` error, see [Judges](docs/guide.md#judges-for-free-text-with-a-calibration).
- **Your own runner adapter:** See [Runner adapters](packages/core/README.md#runner-adapters).

## Before the first release

[Set up Node.js and pnpm](CONTRIBUTING.md#development) before you build from a clone. Run these commands in a POSIX shell:

```sh
git clone https://github.com/evalmany/evalmany && cd evalmany
pnpm install && pnpm build
EVALMANY_DIST="$(mktemp -d)"
pnpm --filter './packages/*' --filter '!@evalmany/studio' pack --pack-destination "$EVALMANY_DIST"
```

For Python, install [uv](https://docs.astral.sh/uv/) and build the wheels too:

```sh
uv build --all-packages --out-dir "$EVALMANY_DIST"
```

Switch to your app and install the tarballs or wheels. A Node.js project needs a `package.json` first ([Install](packages/cli/README.md#install)). For Vitest and the npm CLI:

```sh
npm install --save-dev "$EVALMANY_DIST"/evalmany-core-[0-9]*.tgz "$EVALMANY_DIST"/evalmany-vitest-[0-9]*.tgz "$EVALMANY_DIST"/evalmany-[0-9]*.tgz vitest
```

For pytest and the Python CLI:

```sh
python -m pip install "$EVALMANY_DIST"/evalmany_core-[0-9]*.whl "$EVALMANY_DIST"/pytest_evalmany-[0-9]*.whl "$EVALMANY_DIST"/evalmany-[0-9]*.whl
```

Use `ls "$EVALMANY_DIST"` to find the other archives. The fresh directory keeps each pattern above to one version.

To run the [examples](examples) inside the clone, run `pnpm install && pnpm build` (TypeScript) or `uv sync` (Python) at its root first.

## Start here

- Run a keyless eval first: [Vitest](examples/minimal) or [pytest](examples/quickstart-pytest). Write your own with the [guide](docs/guide.md).
- [Share trial-policy defaults](docs/guide.md#share-a-policy-across-evals) across eval files without changing runner configuration.
- [Read your first report](#reports-and-ci), then [compare runs](docs/guide.md#history-and-reports).
- [Gate a pull request](docs/guide.md#gate-a-pull-request) with recorded replies. Browse all [examples](examples) or [migration notes](docs/migrating.md).
- Using a coding agent? Point it at [llms.txt](https://evalmany.com/llms.txt), the index of the docs in Markdown.

## Reports and CI

Read `eval-results/` with the CLI installed in your app:

```sh
npx evalmany report eval-results --out eval-results/report.html
# Or, in the Python environment where you installed the wheels:
evalmany report eval-results --format markdown
```

- In a synced Python clone, run `uv run --no-sync evalmany report eval-results --format markdown`.
- Keep HTML reports private: they include case inputs and outputs.
- Save a baseline to [compare runs](docs/guide.md#history-and-reports) for trends or gating.
- Run `npx evalmany init` (TypeScript) or `evalmany init` (Python) to write a GitHub PR workflow. Wait for a published release before running it unchanged ([Gate a pull request](docs/guide.md#gate-a-pull-request)).
- Preview [what a reviewer sees](docs/guide.md#what-a-reviewer-sees-on-a-pull-request) for a regression, an outage, and a replay miss.

## Packages

Most projects need a runner adapter with `@evalmany/core`, plus `evalmany` for reports and gating ([its commands](packages/cli/README.md#commands)). Each peer range starts at the oldest release with the required APIs and no known security advisory. `@evalmany/judge/openai` takes your client structurally and has no `openai` peer.

### TypeScript

| Package                                                       | Purpose                                                                                                                                      | Uses from your project                                                                                      |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [`@evalmany/vitest`](packages/vitest/README.md)               | Vitest adapter                                                                                                                               | `vitest` ^4.1.12 \|\| ^5.0.3                                                                                |
| [`@evalmany/jest`](packages/jest/README.md)                   | Jest adapter                                                                                                                                 | `jest` ^29 \|\| ^30                                                                                         |
| [`@evalmany/node-test`](packages/node-test/README.md)         | `node:test` adapter                                                                                                                          | None (Node.js built-in)                                                                                     |
| [`@evalmany/core`](packages/core/README.md)                   | Run evals without a test runner                                                                                                              | None                                                                                                        |
| [`@evalmany/scorers`](packages/scorers/README.md)             | Deterministic, tool, schema, and local audio scorers                                                                                         | None; `schema` takes your Standard Schema validator                                                         |
| [`@evalmany/judge`](packages/judge/README.md)                 | LLM/decision/vision judges, embeddings, calibration, and case drafts                                                                         | Optional: `@anthropic-ai/sdk` `>=0.91.1 <1.0.0 \|\| ^1.0.0`, `ai` `^6.0.214 \|\| ^7.0.4`, `@evalmany/cases` |
| [`@evalmany/replay`](packages/replay/README.md)               | Record HTTP replies and replay offline                                                                                                       | None                                                                                                        |
| [`@evalmany/cases`](packages/cases/README.md)                 | YAML/TOML case files, drafts, and trace-to-case drafting                                                                                     | Optional: `yaml` ^2.8.3 or `smol-toml` ^1.9                                                                 |
| [`@evalmany/redteam`](packages/redteam/README.md)             | Red-team transforms (encodings, look-alike letters, stories, fake documents), Best-of-N variants, case expansion, canaries and agent attacks | None                                                                                                        |
| [`evalmany`](packages/cli/README.md)                          | Command line: reports, regression gates, setup and case drafts                                                                               | Optional: `@evalmany/cases`, `@evalmany/judge`, `@evalmany/replay`                                          |
| [`@evalmany/report-otel`](packages/report-otel/README.md)     | OpenTelemetry                                                                                                                                | `@opentelemetry/api` ^1                                                                                     |
| [`@evalmany/report-mlflow`](packages/report-mlflow/README.md) | MLflow and Databricks                                                                                                                        | None                                                                                                        |
| [`@evalmany/studio`](packages/studio/README.md)               | Unpublished, in development: local page to edit config and cases, run trials and compare                                                     | `@evalmany/core`, `evalmany`                                                                                |

### Python

| Package                                                    | Purpose                                                                             | Uses from your project                                                   |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [`pytest-evalmany`](python/pytest/README.md)               | pytest plugin                                                                       | `pytest` >=9.0.3,<10                                                     |
| [`evalmany-core`](python/core/README.md)                   | Python core, readers, and reporters (including `junit_file`)                        | None                                                                     |
| [`evalmany`](python/cli/README.md)                         | Python CLI with the same commands                                                   | None                                                                     |
| [`evalmany-scorers`](python/scorers/README.md)             | Deterministic, tool, schema, and local audio scorers                                | None                                                                     |
| [`evalmany-cases`](python/cases/README.md)                 | YAML/TOML case files, drafts, and trace-to-case drafting                            | TOML: standard library; YAML: extra `ruamel.yaml`                        |
| [`evalmany-redteam`](python/redteam/README.md)             | Red-team transforms, Best-of-N variants, case expansion, canaries and agent attacks | None                                                                     |
| [`evalmany-judge`](python/judge/README.md)                 | Judges, calibration, OpenAI/Anthropic/decision clients, and case drafts             | Optional: extra `yaml` (`evalmany-cases[yaml]`); standard library HTTP   |
| [`evalmany-replay`](python/replay/README.md)               | HTTP record and replay; cassettes shared with TypeScript                            | Optional `httpx2` >=2.12,<3, `httpx` >=0.28.1,<0.29, or `evalmany-judge` |
| [`evalmany-report-mlflow`](python/report-mlflow/README.md) | MLflow reporter                                                                     | None (standard library HTTP)                                             |
| [`evalmany-report-otel`](python/report-otel/README.md)     | OpenTelemetry reporter                                                              | `opentelemetry-api` >=1.45.2,<2                                          |

## Use something else when

- You want hosted traces, dashboards, and team review: use LangSmith, Arize Phoenix, or Braintrust. LangSmith and Phoenix also run inside pytest, Vitest, and Jest.
- You want config-driven prompt × model matrices, or turnkey attack generation for red teaming: use promptfoo (now part of OpenAI). evalmany [tests your own attacks](docs/guide.md#red-team-your-app-with-your-own-attacks).
- You want perceptual voice metrics, Synthesizer input evolution, or hosted Confident AI: use DeepEval.
- You benchmark foundation models rather than your own app features: use Inspect AI.

<!-- comparison:start -->

Documented features and package footprint, retrieved 2026-11-03 to 2026-12-17. **?** means not established by the source, not absent. Counts are direct dependencies / packages that a fresh install adds to a project that already has its runner (Vitest for npm, pytest for PyPI). A tool that brings its own runner was measured in an empty project. evalmany shows npm, then PyPI; a Python-only tool shows PyPI. [Versions, methods and evidence](https://evalmany.com/comparison/).

| Tool                                                                   | Runs in                                  | Repeats                          | Error / fail           | Results / service                            | deps / installed  |
| ---------------------------------------------------------------------- | ---------------------------------------- | -------------------------------- | ---------------------- | -------------------------------------------- | ----------------- |
| **evalmany**                                                           | **Vitest/Jest/node:test/pytest (TS/Py)** | **trials + verdict**             | **Separate**           | **JSONL + HTML; No service**                 | **0 / 2 · 0 / 2** |
| promptfoo                                                              | Own CLI (TS/YAML)                        | --repeat                         | Separate               | Local + viewer; Cloud optional               | 76 / 610          |
| evalite ([archived 2026-11-09](https://github.com/mattpocock/evalite)) | Vitest-based CLI (TS)                    | trialCount                       | Errors fail            | Memory, SQLite opt-in (1.0 beta); No service | 14 / 129          |
| vitest-evals                                                           | Vitest + harness (TS)                    | Vitest `repeats` (no own option) | Errors kept            | JSON + viewer; No service                    | 2 / 4             |
| viteval                                                                | Vitest-based CLI (TS)                    | retries on fail                  | Errors fail            | Local + dashboard; No service                | 5 / 449           |
| Braintrust                                                             | SDK + CLI (TS/Py + more)                 | trialCount                       | Errors + score 0       | Platform history; Local runs too             | 28 / 116          |
| LangSmith                                                              | Vitest/Jest/pytest (TS/Py)               | repetitions (TS)                 | Errors fail            | Platform history; Untracked runs local       | 1 / 5             |
| Arize Phoenix                                                          | Vitest/Jest/pytest (TS/Py)               | repetitions                      | Task error marked (TS) | Platform history; Untracked runs local       | 7 / 56            |
| DeepEval                                                               | pytest/Vitest (TS/Py)                    | --repeat (Py)                    | Separate               | Local JSON/SQLite; Cloud optional            | 22 / 230          |
| pydantic-evals                                                         | Library/CLI (Py)                         | repeat                           | Separate               | Report object; Logfire optional              | 7 / 23            |
| Inspect AI                                                             | Own CLI (Py)                             | epochs                           | Sample errors          | JSON + viewer; No service                    | 40 / 80           |
| Mastra evals                                                           | Mastra/Vitest (TS)                       | None (retries on fail)           | Separate               | Database + Studio; Local storage option      | 4 / 151           |

- [DeepEval: features](https://evalmany.com/comparison/#deepeval-features): 20 features with sources. evalmany is ahead on 6 and at parity on 10. It leaves 4 out of scope.
- [DeepEval metric checklist](https://evalmany.com/comparison/deepeval-checklist/): 84 rows covering 135 metrics with sources. evalmany is ahead on 0 and at parity on 74 rows. It is behind on 2 rows (2 metrics), each with a plan. It leaves 8 out of scope.

<!-- comparison:end -->

[Migrating](docs/migrating.md) · [Design](docs/design.md) · [Contributing](CONTRIBUTING.md)
