# trialkit

**Primitives for testing LLM code. No extra dependencies. No platform.**

trialkit adds what a test runner lacks for code that answers differently on each run: repeated trials with a pass rule, an `error` outcome for outages, scorers and LLM judges, and results as JSON Lines files. Use it in Vitest, Jest, `node:test` or pytest, with your own model client.

> Pre-release: not published to npm or PyPI yet.

```sh
npm install --save-dev @trialkit/core @trialkit/vitest
```

```ts
// classify.eval.test.ts
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { client } from './openrouter.ts';
import { classify } from './src/classify.ts';

describeEval(
  'classify',
  {
    task: (ticket: string, { signal }) => classify(client, 'z-ai/glm-5.3-flash', ticket, signal),
    trials: 3,
    verdict: 'majority',
  },
  (it) => {
    it('double-charge', async ({ run }) => {
      expect(await run('I was charged twice.')).toMatchObject({ category: 'billing' });
    });
  },
);
```

Run with `vitest run`. The excerpt uses the replay client of [`examples/minimal`](examples/minimal), so it needs no API key:

```text
 ✓ classify.eval.test.ts > classify > double-charge

   ❯ trials
     ↳ 2/2 trials passed
```

Two passes decide the majority, so the case stops early. The run is saved to `eval-results/`.

## Why trialkit

- **No extra dependencies.** A trialkit package depends only on trialkit and, for an integration, the tool it plugs into: your test runner, model client, OpenTelemetry API or YAML/TOML parser. That tool is a peer (npm) or a wide version range (Python), so your installed version is used, never a second copy. See [Packages](#packages).
- **No platform.** No account, hosted service or telemetry. Results are files in your repository; reporters for MLflow, OpenTelemetry and JUnit are optional packages.
- **Primitives, not a framework.** Trials and verdicts, `error` apart from `fail`, scorers, judges, HTTP replay and a pull-request gate that ignores random flips. Use one without the others; core also runs without a test runner.

## Start here

- First eval without an API key: [Vitest](examples/minimal) or [pytest](examples/quickstart-pytest).
- [Guide](docs/guide.md): scoring, judges, trial policies, replay and CI.
- Examples: [replay](examples/replay), [PR gate](examples/history), [HTTP service](examples/blackbox), [model comparison](examples/compare-models), [draft cases](examples/generate-cases), [configs from a database](examples/config-from-db), [all levels together](examples/support-triage).
- Try a prompt or config change before you save it: the [studio](packages/studio/README.md) (alpha, parked) is a local page that runs the eval on your changes and compares them with the saved config ([example](examples/config-from-db)).
- Leaving OpenAI Evals (it shuts down on 2026-11-30), promptfoo or vitest-evals: [migration notes](docs/migrating.md).

## Use something else when

- You want hosted traces, dashboards and team review: LangSmith, Arize Phoenix or Braintrust. LangSmith and Phoenix also run evals in pytest, Vitest and Jest, and record them to their platforms.
- You want prompt × model matrices from config files, or red teaming: promptfoo (now part of OpenAI).
- You want a large library of built-in RAG and agent metrics in pytest: DeepEval.
- You benchmark models, not features of your app: Inspect AI.

trialkit can also send results to MLflow, Databricks and OpenTelemetry backends.

<!-- comparison:start -->

Documented features and npm footprint, retrieved 2026-11-03 to 2026-11-09. **?** means not established by the source, not absent. npm counts are direct dependencies / packages that a fresh `npm install` adds, including resolved peers; — is a Python distribution. [Versions, methods and evidence](docs/comparison.md).

| Tool           | Runs in                                  | Repeats              | Error / fail     | Results / service                       | npm deps / installed |
| -------------- | ---------------------------------------- | -------------------- | ---------------- | --------------------------------------- | -------------------- |
| **trialkit**   | **Vitest/Jest/node:test/pytest (TS/Py)** | **trials + verdict** | **Separate**     | **JSONL + HTML; No service**            | **0 / 2**            |
| promptfoo      | Own CLI (TS/YAML)                        | --repeat             | Separate         | Local + viewer; Cloud optional          | 76 / 613             |
| evalite        | Vitest-based CLI (TS)                    | trialCount (beta)    | ?                | Local SQLite; No service                | 14 / 129             |
| vitest-evals   | Vitest + harness (TS)                    | ?                    | Errors kept      | JSON + viewer; No service               | 2 / 48               |
| viteval        | Vitest-based CLI (TS)                    | retries on fail      | Errors fail      | Local + dashboard; No service           | 5 / 451              |
| Braintrust     | SDK + CLI (TS/Py + more)                 | trialCount           | Errors + score 0 | Platform history; Local runs too        | 28 / 116             |
| LangSmith      | Vitest/Jest/pytest (TS/Py)               | ?                    | ?                | Platform history; Untracked runs local  | 1 / 5                |
| Arize Phoenix  | Vitest/Jest/pytest (TS/Py)               | repetitions          | ?                | Platform history; Untracked runs local  | 7 / 57               |
| DeepEval       | pytest/Vitest (TS/Py)                    | --repeat (Py)        | Separate         | Local JSON/SQLite; Cloud optional       | 20 / 212             |
| pydantic-evals | Library/CLI (Py)                         | repeat               | Separate         | ?; ?                                    | — / —                |
| Inspect AI     | Own CLI (Py)                             | epochs               | Sample errors    | JSON + viewer; No service               | — / —                |
| Mastra evals   | Mastra/Vitest (TS)                       | ?                    | Separate         | Database + Studio; Local storage option | 4 / 153              |

Feature matrix against DeepEval, 85 features with sources. trialkit is ahead on 10 and at parity on 25. It is behind on 39, each with a plan. By group: Judge types and custom metrics (3); RAG and grounding (6); Agents (4); Conversations (11); Safety and text quality (7); MCP (3); Images and voice (1); RAGAS adapters and legacy helpers (1); Classifiers (3). It leaves 11 out of scope. [Rows, sources and plans](docs/comparison.md#feature-matrix-against-deepeval).

<details>
<summary>Sources</summary>

- **trialkit:** [source 1](https://github.com/lzehrung/trialkit/blob/main/packages/core/package.json), [source 2](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/package.json), [source 3](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md).
- **promptfoo:** [source 1](https://registry.npmjs.org/promptfoo/0.125.1), [source 2](https://www.promptfoo.dev/docs/usage/command-line/).
- **evalite:** [source 1](https://registry.npmjs.org/evalite/1.0.0-beta.16), [source 2](https://v1.evalite.dev/guides/configuration), [source 3](https://v1.evalite.dev/api/evalite), [source 4](https://v1.evalite.dev/guides/quickstart/), [source 5](https://v1.evalite.dev/), [source 6](https://registry.npmjs.org/evalite/latest).
- **vitest-evals:** [source 1](https://registry.npmjs.org/vitest-evals/0.17.0), [source 2](https://github.com/getsentry/vitest-evals), [source 3](https://github.com/getsentry/vitest-evals/blob/main/docs/architecture.md).
- **viteval:** [source 1](https://registry.npmjs.org/viteval/0.5.9), [source 2](https://viteval.dev/), [source 3](https://viteval.dev/api/evaluate).
- **Braintrust:** [source 1](https://registry.npmjs.org/braintrust/3.42.0), [source 2](https://docs.braintrust.dev/evaluate/advanced-evaluations), [source 3](https://docs.braintrust.dev/sdks/typescript/versions/3.43.0).
- **LangSmith:** [source 1](https://registry.npmjs.org/langsmith/0.11.8), [source 2](https://docs.langchain.com/langsmith/vitest-jest).
- **Arize Phoenix:** [source 1](https://registry.npmjs.org/@arizeai%2fphoenix-client/7.18.2), [source 2](https://arize.com/docs/phoenix/release-notes/06-2026/06-26-2026-eval-ci-pytest-vitest-jest), [source 3](https://arize.com/docs/phoenix/evaluation/integrations/vitest-jest), [source 4](https://arize.com/docs/phoenix/evaluation/integrations/pytest).
- **DeepEval:** [source 1](https://registry.npmjs.org/deepeval/0.9.25), [source 2](https://deepeval.com/docs/evaluation-unit-testing-in-ci-cd), [source 3](https://deepeval.com/docs/command-line-interface), [source 4](https://deepeval.com/docs/evaluation-local-backend-storage), [source 5](https://pypi.org/pypi/deepeval/4.3.3/json).
- **pydantic-evals:** [source 1](https://pypi.org/project/pydantic-evals/), [source 2](https://pydantic.dev/docs/ai/evals/how-to/multi-run/).
- **Inspect AI:** [source 1](https://pypi.org/project/inspect-ai/), [source 2](https://inspect.aisi.org.uk/reference/inspect_ai.html).
- **Mastra evals:** [source 1](https://registry.npmjs.org/@mastra%2fevals/1.10.11), [source 2](https://mastra.ai/docs/evals/overview), [source 3](https://mastra.ai/reference/evals/run-evals), [source 4](https://mastra.ai/docs/evals/experiments).

</details>

<!-- comparison:end -->

## Reports and CI

Keep past runs in a folder, then:

```sh
pnpm exec trialkit report eval-history --by model
pnpm exec trialkit compare eval-history eval-results --fail-on-regression
```

`report` shows pass rates, scores and trials as Markdown or HTML. `compare` exits 1 when the head run regressed against the base run ([the rule](packages/cli/README.md#the-regression-rule), [example reports](docs/guide.md#history-and-reports)).

## Packages

Each package depends only on trialkit and the tool in its last column, which your project already has; nothing else is installed. Most projects need a runner adapter with `@trialkit/core`, then `trialkit` for reports and the gate. Each range starts at the oldest release with the APIs we use and no known security advisory, and CI tests that release.

### TypeScript

| Package                                                       | Purpose                                                           | Uses from your project                                       |
| ------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------ |
| [`@trialkit/vitest`](packages/vitest/README.md)               | Vitest adapter                                                    | `vitest` ^4.1.12 \|\| ^5.0.3                                 |
| [`@trialkit/jest`](packages/jest/README.md)                   | Jest adapter                                                      | `jest` ^29 \|\| ^30                                          |
| [`@trialkit/node-test`](packages/node-test/README.md)         | `node:test` adapter                                               | None (Node.js built-in)                                      |
| [`@trialkit/core`](packages/core/README.md)                   | Run evals without a test runner                                   | None                                                         |
| [`@trialkit/scorers`](packages/scorers/README.md)             | Exact match, regex, schema validation and other scorers           | None; `schema` takes your Standard Schema validator          |
| [`@trialkit/judge`](packages/judge/README.md)                 | LLM judges, calibration and drafts of cases for review            | Optional: `openai` ^4.55 to ^7, or `ai` ^6.0.214 \|\| ^7.0.4 |
| [`@trialkit/replay`](packages/replay/README.md)               | Record HTTP replies and replay offline                            | None                                                         |
| [`@trialkit/cases`](packages/cases/README.md)                 | Cases from YAML and TOML files; drafts to YAML or JSON Lines      | Optional: `yaml` ^2.8.3 or `smol-toml` ^1.9                  |
| [`trialkit`](packages/cli/README.md)                          | Reports and regression gates                                      | None                                                         |
| [`@trialkit/report-junit`](packages/report-junit/README.md)   | JUnit XML                                                         | None                                                         |
| [`@trialkit/report-otel`](packages/report-otel/README.md)     | OpenTelemetry                                                     | `@opentelemetry/api` ^1                                      |
| [`@trialkit/report-mlflow`](packages/report-mlflow/README.md) | MLflow and Databricks                                             | None                                                         |
| [`@trialkit/studio`](packages/studio/README.md)               | Alpha, parked: local page to edit config and cases and run trials | `@trialkit/core`, `trialkit`                                 |

### Python

| Package                                                    | Purpose                                                              | Uses from your project                            |
| ---------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------- |
| [`pytest-trialkit`](python/pytest/README.md)               | pytest plugin                                                        | `pytest` >=9.0.3,<10                              |
| [`trialkit-core`](python/core/README.md)                   | Python core                                                          | None                                              |
| [`trialkit-scorers`](python/scorers/README.md)             | Deterministic scorers                                                | None                                              |
| [`trialkit-cases`](python/cases/README.md)                 | Cases from YAML and TOML files; drafts to YAML or JSON Lines         | TOML: standard library; YAML: extra `ruamel.yaml` |
| [`trialkit-judge`](python/judge/README.md)                 | Judges, calibration, an OpenAI-compatible client and drafts of cases | None (standard library HTTP)                      |
| [`trialkit-report-mlflow`](python/report-mlflow/README.md) | MLflow reporter                                                      | None (standard library HTTP)                      |

[Migrating](docs/migrating.md) · [Design](docs/design.md) · [Contributing](CONTRIBUTING.md)
