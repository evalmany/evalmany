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

|                                                   | trialkit                                              | vitest-evals    | promptfoo                           | evalite                 | LangSmith tests      | Braintrust                        | DeepEval                    |
| ------------------------------------------------- | ----------------------------------------------------- | --------------- | ----------------------------------- | ----------------------- | -------------------- | --------------------------------- | --------------------------- |
| Runs in your test runner                          | ✓                                                     | ✓               | own CLI; assertions in Jest, Vitest | ✗ own CLI               | ✓                    | ✓                                 | ✓, own CLI advised          |
| Runners and major versions                        | Vitest 4, 5 · Jest 29, 30 · `node:test` · pytest 8, 9 | Vitest 4 only   | own CLI                             | own CLI on Vitest 4     | Vitest, Jest, pytest | Vitest, pytest                    | pytest · Vitest ≥ 1         |
| Repeated trials with a verdict rule               | ✓                                                     | ✗               | `--repeat`, no rule                 | `trialCount`, no rule   | ✗                    | `trialCount` in `Eval()`, no rule | `-r` (Python only), no rule |
| Outages kept apart from wrong answers, judges too | ✓                                                     | ✗               | provider errors only                | ✗                       | ✗                    | `Eval()`: every throw is an error | judge errors, opt-in        |
| Noise-aware pull request gate                     | ✓                                                     | pass-rate floor | pass-rate floor                     | score floor             | ✗                    | PR comment, custom reporter       | manual `flaky` marks        |
| Local history and report, no service              | ✓ JSON Lines, static HTML                             | ✓ local viewer  | ✓ local viewer                      | ✓ local UI, HTML export | ✗                    | ✗                                 | run files only              |
| Runtime dependencies (npm)                        | 0                                                     | 2               | 76                                  | 13                      | 1                    | 28                                | 20                          |
| TypeScript and Python in one record               | ✓                                                     | ✗               | ✓ YAML evals                        | ✗                       | ✓ on LangSmith       | ✓ on Braintrust                   | ✓ on Confident AI           |
| Hosted UI                                         | ✗                                                     | ✗               | ✓                                   | ✗                       | ✓                    | ✓                                 | ✓                           |

<details>
<summary>Sources and alternatives</summary>

Checked on 2026-11-01: npm registry versions vitest-evals 0.17.0, promptfoo 0.125.1, evalite 0.19.0, langsmith 0.11.7, braintrust 3.42.0 and deepeval 0.9.24. Sources: [vitest-evals](https://github.com/getsentry/vitest-evals), promptfoo ([CLI](https://www.promptfoo.dev/docs/usage/command-line/), [graders](https://www.promptfoo.dev/docs/configuration/expected-outputs/model-graded/llm-rubric/)), [evalite](https://www.evalite.dev/guides/cli/), [LangSmith](https://docs.langchain.com/langsmith/vitest-jest), Braintrust ([trials](https://docs.braintrust.dev/evaluate/advanced-evaluations), [errors](https://docs.braintrust.dev/sdks/typescript/versions/3.42.0#defaulterrorscorehandler), [CI](https://docs.braintrust.dev/evaluate/run-in-ci)) and DeepEval ([flags](https://deepeval.com/docs/evaluation-flags-and-configs), [CI](https://deepeval.com/docs/evaluation-unit-testing-in-ci-cd)). Dependencies are npm `dependencies`. ✗ means absent or undocumented. LangSmith and Braintrust specify no runner major versions.

Choose LangSmith or Braintrust for a hosted UI, promptfoo for YAML configs or red teaming, or DeepEval for prebuilt RAG metrics.

</details>

## Start here

- [Minimal example](examples/minimal): assertions and an LLM judge, replayed offline.
- [Guide](docs/guide.md): setup, scoring, trial policies and CI. [Python setup](python/pytest/README.md) uses the same approach with pytest.
- [Examples](examples): [compare models](examples/compare-models), [gate database configs](examples/config-from-db), or [test an HTTP service](examples/support-triage).

## Reports and CI

Results are JSON Lines files. Keep past runs in `eval-history/`, then use the CLI:

```sh
pnpm exec trialkit report eval-history --by model
pnpm exec trialkit compare eval-history eval-results --fail-on-regression
```

Reports show pass rates, scores and individual trials. The comparison command exits nonzero for regressions. See [example reports](docs/guide.md#history-and-reports) and [gate rules](packages/cli/README.md#the-regression-rule).

## Packages

Install only what you use. Each package README has setup and API details.

| Package                                                       | Purpose                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------- |
| [`@trialkit/vitest`](packages/vitest/README.md)               | Vitest 4 and 5                                          |
| [`@trialkit/jest`](packages/jest/README.md)                   | Jest 29 and 30                                          |
| [`@trialkit/node-test`](packages/node-test/README.md)         | `node:test`                                             |
| [`pytest-trialkit`](python/pytest/README.md)                  | pytest 8 and 9                                          |
| [`@trialkit/core`](packages/core/README.md)                   | Run evals without a test runner                         |
| [`trialkit-core`](python/core/README.md)                      | Python core                                             |
| [`@trialkit/scorers`](packages/scorers/README.md)             | Exact match, regex, schema validation and other scorers |
| [`@trialkit/judge`](packages/judge/README.md)                 | LLM judges and calibration; OpenAI and AI SDK clients   |
| [`@trialkit/replay`](packages/replay/README.md)               | Record HTTP replies and replay offline                  |
| [`trialkit`](packages/cli/README.md)                          | Reports and regression gates                            |
| [`@trialkit/report-junit`](packages/report-junit/README.md)   | JUnit XML                                               |
| [`@trialkit/report-otel`](packages/report-otel/README.md)     | OpenTelemetry                                           |
| [`@trialkit/report-mlflow`](packages/report-mlflow/README.md) | MLflow and Databricks                                   |
| [`trialkit-report-mlflow`](python/report-mlflow/README.md)    | Python MLflow reporter                                  |

[Migrating](docs/migrating.md) · [Design](docs/design.md) · [Contributing](CONTRIBUTING.md)
