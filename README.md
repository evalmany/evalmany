# trialkit

**LLM evals in your test runner.**

Use Vitest, Jest, `node:test` or pytest to test LLM features. Repeat each test, set a pass rule, and save results for reports and CI. No hosted service required.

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

Run with `vitest run`. This excerpt uses the app and replay client from [`examples/minimal`](examples/minimal), so it needs no API key. Output excerpt:

```text
 ✓ classify.eval.test.ts > classify > double-charge

   ❯ trials
     ↳ 2/2 trials passed
```

Two passes decide the majority, so the test stops early. Each run saves to `eval-results/`.

## Why trialkit

- **Check consistency.** Decide a case from repeated trials, not a single answer.
- **Keep failures clear.** Wrong answers fail; SDK timeouts, network and judge errors stay separate. See [Errors and failures](docs/guide.md#errors-and-failures).
- **Use results in CI.** Compare runs and block regressions without failing on every random case flip.

## Compare with other tools

trialkit adds an explicit verdict policy, partial-run-safe set checks, and a portable cross-language JSON Lines record. Other tools also support repeats, local execution or test-runner integrations; the dated comparison below records their documented scope.

<!-- comparison:start -->

Snapshot: 2026-11-03. **?** means unverified, not absent. [Versions, peer ranges and full evidence](docs/comparison.md).

| Tool           | Runner / language                        | Repeats              | Error / fail  | History / service                       | npm direct / install |
| -------------- | ---------------------------------------- | -------------------- | ------------- | --------------------------------------- | -------------------- |
| **trialkit**   | **Vitest/Jest/node:test/pytest (TS/Py)** | **trials + verdict** | **Separate**  | **JSONL + HTML; No service**            | **0 / ?**            |
| promptfoo      | Own CLI (TS/YAML)                        | --repeat             | Separate      | Local + viewer; Cloud optional          | 76 / 613             |
| evalite        | Vitest-based CLI (TS)                    | trialCount (beta)    | ?             | ?; ?                                    | 14 / 129             |
| vitest-evals   | Vitest + harness (TS)                    | ?                    | ?             | JSON + viewer; No service               | 2 / 48               |
| viteval        | Vitest-based CLI (TS)                    | ?                    | ?             | Local + dashboard; No service           | 5 / 451              |
| Braintrust     | SDK + CLI (TS/Py + more)                 | trialCount           | ?             | Platform history; Local runs too        | 28 / 116             |
| LangSmith      | Vitest/Jest/pytest (TS/Py)               | ?                    | ?             | Platform history; Untracked runs local  | 1 / 5                |
| DeepEval       | pytest/Vitest (TS/Py)                    | ?                    | ?             | ?; Cloud optional                       | 20 / 212             |
| pydantic-evals | Library/CLI (Py)                         | repeat               | Separate      | ?; ?                                    | — / —                |
| Inspect AI     | Own CLI (Py)                             | epochs               | Sample errors | JSON + viewer; No service               | — / —                |
| Mastra evals   | Mastra/Vitest (TS)                       | ?                    | ?             | Database + Studio; Local storage option | 4 / 153              |

<details>
<summary>Sources and measurement scope</summary>

**Tool:** Versions and prerelease status are in the full comparison. trialkit is unpublished; Evalite uses the 1.0 beta. Retrieved 2026-11-02 to 2026-11-03.

**Runner / languages:** Execution model and languages from the cited documentation, not a compatibility test. Retrieved 2026-11-03.

**Repeats:** Exact documented repeat option; repeats alone do not imply a verdict policy. Retrieved 2026-11-03.

**Error / fail:** Documented execution-error versus quality-failure behavior; contracts differ. Retrieved 2026-11-03.

**History / hosted:** Documented local storage and when a service is needed; provider API costs are separate. Retrieved 2026-11-03.

**npm footprint:** Direct dependencies / installed packages, with default optional and peer resolution in a fresh temporary directory. — means a Python distribution. Exact Vitest peer ranges and commands are in the full comparison. Retrieved 2026-11-03.

A documentation snapshot, not a head-to-head benchmark. Unverified means the cited source did not establish the claim or it was not rechecked; it does not mean the feature is absent.

npm counts describe only the named JavaScript package, not Python distributions or all optional integrations. Install counts include the target package, default optional packages and automatically resolved non-optional peers; they vary with platform, registry state and npm version.

Evalite features and install counts use the 1.0 beta, while npm latest remains 0.19.0. Viteval advertises an rc on its site while npm latest remains 0.5.9; do not treat the website badge as registry availability.

- **trialkit:** [source 1](https://github.com/lzehrung/trialkit/blob/main/packages/core/package.json), [source 2](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/package.json), [source 3](https://github.com/lzehrung/trialkit/blob/main/README.md), [source 4](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md).
- **promptfoo:** [source 1](https://registry.npmjs.org/promptfoo/0.125.1), [source 2](https://www.promptfoo.dev/docs/usage/command-line/).
- **evalite:** [source 1](https://registry.npmjs.org/evalite/1.0.0-beta.16), [source 2](https://v1.evalite.dev/guides/configuration), [source 3](https://registry.npmjs.org/evalite/latest).
- **vitest-evals:** [source 1](https://registry.npmjs.org/vitest-evals/0.17.0), [source 2](https://github.com/getsentry/vitest-evals).
- **viteval:** [source 1](https://registry.npmjs.org/viteval/0.5.9), [source 2](https://viteval.dev/).
- **Braintrust:** [source 1](https://registry.npmjs.org/braintrust/3.42.0), [source 2](https://docs.braintrust.dev/evaluate/advanced-evaluations).
- **LangSmith:** [source 1](https://registry.npmjs.org/langsmith/0.11.8), [source 2](https://docs.langchain.com/langsmith/vitest-jest).
- **DeepEval:** [source 1](https://registry.npmjs.org/deepeval/0.9.24), [source 2](https://deepeval.com/docs/evaluation-unit-testing-in-ci-cd).
- **pydantic-evals:** [source 1](https://pypi.org/project/pydantic-evals/), [source 2](https://pydantic.dev/docs/ai/evals/how-to/multi-run/).
- **Inspect AI:** [source 1](https://pypi.org/project/inspect-ai/), [source 2](https://inspect.aisi.org.uk/reference/inspect_ai.html).
- **Mastra evals:** [source 1](https://registry.npmjs.org/@mastra%2fevals/1.10.11), [source 2](https://mastra.ai/docs/evals/overview).

</details>

<!-- comparison:end -->

## Start here

- First eval: [Vitest](examples/minimal) or [pytest](examples/quickstart-pytest), without an API key.
- [Guide](docs/guide.md): setup, scoring, trial policies and CI. [Python setup](python/pytest/README.md) uses the same approach with pytest.
- Examples: [replay](examples/replay), [PR gates](examples/history), [HTTP services](examples/blackbox), [model comparisons](examples/compare-models), and [database configs](examples/config-from-db).

## Reports and CI

Results are JSON Lines files. Keep past runs in `eval-history/`, then use the CLI:

```sh
pnpm exec trialkit report eval-history --by model
pnpm exec trialkit compare eval-history eval-results --fail-on-regression
```

Reports show pass rates, scores and individual trials. The comparison command exits nonzero for regressions. See [example reports](docs/guide.md#history-and-reports) and [gate rules](packages/cli/README.md#the-regression-rule).

## Packages

Install only what you use. Each package README has setup and API details.

### TypeScript

| Package                                                       | Purpose                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------- |
| [`@trialkit/vitest`](packages/vitest/README.md)               | Vitest 4 and 5                                          |
| [`@trialkit/jest`](packages/jest/README.md)                   | Jest 29 and 30                                          |
| [`@trialkit/node-test`](packages/node-test/README.md)         | `node:test`                                             |
| [`@trialkit/core`](packages/core/README.md)                   | Run evals without a test runner                         |
| [`@trialkit/scorers`](packages/scorers/README.md)             | Exact match, regex, schema validation and other scorers |
| [`@trialkit/judge`](packages/judge/README.md)                 | LLM judges and calibration; OpenAI and AI SDK clients   |
| [`@trialkit/replay`](packages/replay/README.md)               | Record HTTP replies and replay offline                  |
| [`trialkit`](packages/cli/README.md)                          | Reports and regression gates                            |
| [`@trialkit/report-junit`](packages/report-junit/README.md)   | JUnit XML                                               |
| [`@trialkit/report-otel`](packages/report-otel/README.md)     | OpenTelemetry                                           |
| [`@trialkit/report-mlflow`](packages/report-mlflow/README.md) | MLflow and Databricks                                   |

### Python

| Package                                                    | Purpose                                                 |
| ---------------------------------------------------------- | ------------------------------------------------------- |
| [`pytest-trialkit`](python/pytest/README.md)               | pytest 8 and 9                                          |
| [`trialkit-core`](python/core/README.md)                   | Python core                                             |
| [`trialkit-scorers`](python/scorers/README.md)             | Python deterministic scorers                            |
| [`trialkit-judge`](python/judge/README.md)                 | Python judges, calibration and OpenAI-compatible client |
| [`trialkit-report-mlflow`](python/report-mlflow/README.md) | Python MLflow reporter                                  |

[Migrating](docs/migrating.md) · [Design](docs/design.md) · [Contributing](CONTRIBUTING.md)
