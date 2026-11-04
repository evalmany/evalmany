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

Snapshot: 2026-11-03. [Full facts, dates and measurement commands](docs/comparison.md). Unverified means not established by the checked evidence, not absent.

| Tool [1]                          | Runner / languages [2]                                                                | Repeats [3]                                                     | Error / fail [4]                                                                            | History / hosted [5]                                                                                                             | npm footprint [6]                                                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| promptfoo 0.125.1                 | Own CLI/config runner; JavaScript/TypeScript and YAML                                 | --repeat                                                        | ERROR filtering and --retry-errors, separate from assertion failures                        | Local results, viewer and exports; hosted: No; cloud sharing optional                                                            | Vitest peer: Not declared; direct: 76; install: 613                                                                                            |
| evalite 1.0.0-beta.16             | Own CLI/UI, built on Vitest; TypeScript                                               | trialCount (1.0 beta)                                           | Separate infrastructure outcome not established (unverified)                                | Local UI and HTML export (unverified); hosted: No; local execution (unverified)                                                  | Vitest peer: Not declared; direct: 14; install: 129                                                                                            |
| vitest-evals 0.17.0               | Vitest extension with harness/report CLI; TypeScript                                  | Suite repeat option not established (unverified)                | Separate infrastructure outcome not established (unverified)                                | Local JSON reports and viewer; hosted: No; local execution                                                                       | Vitest peer: >=4 &lt;5; direct: 2; install: 48                                                                                                 |
| viteval 0.5.9                     | Own viteval CLI, powered by Vitest; TypeScript                                        | Repeat option not established (unverified)                      | Separate infrastructure outcome not established (unverified)                                | Local datasets/results and dashboard; hosted: No; hosted account not required                                                    | Vitest peer: Not declared; direct: 5; install: 451                                                                                             |
| Braintrust 3.42.0                 | Eval() SDK and bt eval CLI; TypeScript, Python, Go, Ruby, Java and C#                 | trialCount (TS); trial_count (Python)                           | Execution errors; exact quality/error policy not rechecked (unverified)                     | Console locally; experiment history on platform; hosted: No for no-upload runs; platform for experiment history                  | Vitest peer: Not declared; direct: 28; install: 116                                                                                            |
| LangSmith 0.11.8                  | Vitest/Jest and pytest integrations; evaluate() SDK; JavaScript/TypeScript and Python | Repeat option in test integrations not established (unverified) | Assertions logged as pass/fail feedback; portable error policy not established (unverified) | Runner output locally; tracked datasets/experiments on platform; hosted: No for untracked tests; platform for experiment history | Vitest peer: Not declared; direct: 1; install: 5                                                                                               |
| DeepEval 0.9.24                   | pytest/Vitest; deepeval test run advised; TypeScript and Python                       | CLI repeats; exact flag not rechecked (unverified)              | Metric failures and execution errors; exact policy not rechecked (unverified)               | Local runs; durable history format not rechecked (unverified); hosted: No; Confident AI upload optional                          | Vitest peer: >=1.0.0; direct: 20; install: 212                                                                                                 |
| pydantic-evals 2.6.0 (unverified) | Dataset.evaluate() library/CLI; Python                                                | repeat                                                          | Report failures/exceptions apart from aggregated scores                                     | Local report objects; persistence not rechecked (unverified); hosted: No; Logfire optional (unverified)                          | Vitest peer: Not applicable (Python distribution); direct: Not applicable (Python distribution); install: Not applicable (Python distribution) |
| Inspect AI 0.3.287 (unverified)   | Own inspect eval runner and Inspect View; Python                                      | epochs                                                          | Sample errors; fail_on_error, retry_on_error and score_on_error                             | Local eval/JSON logs and Inspect View; hosted: No; local logs by default                                                         | Vitest peer: Not applicable (Python distribution); direct: Not applicable (Python distribution); install: Not applicable (Python distribution) |
| Mastra evals 1.10.11              | Mastra framework scorers and Vitest helpers; TypeScript                               | Repeat option not established (unverified)                      | Separate infrastructure outcome not established (unverified)                                | Scores in configured database; Studio; hosted: No; configured storage can be local                                               | Vitest peer: >=3.0.0 &lt;6.0.0 (optional); direct: 4; install: 153                                                                             |
| trialkit 0.1.0 (unpublished)      | Vitest, Jest, node:test and pytest adapters; standalone core; TypeScript and Python   | trials + verdict; early stop                                    | Typed error apart from fail through trials, cases and sets                                  | Portable TypeScript/Python JSONL; static HTML reports; hosted: No; optional reporters/uploaders                                  | Vitest peer: ^4.0.0 \|\| ^5.0.0; direct: 0; install: Not measured (unpublished) (unverified)                                                   |

**[1] Tool:** Version of the named package, not a ranking; unpublished and prerelease versions are labeled. Retrieved 2026-11-02 to 2026-11-03.

**[2] Runner / languages:** Execution model and languages from the cited documentation, not a compatibility test. Retrieved 2026-11-03.

**[3] Repeats:** Exact documented repeat option; repeats alone do not imply a verdict policy. Retrieved 2026-11-03.

**[4] Error / fail:** Documented execution-error versus quality-failure behavior; contracts differ. Retrieved 2026-11-03.

**[5] History / hosted:** Documented local storage and when a service is needed; provider API costs are separate. Retrieved 2026-11-03.

**[6] npm footprint:** peerDependencies.vitest; dependencies key count; packages added by a dry run in a fresh OS temp directory, with default optional/peer resolution. Python rows are not npm measurements. Retrieved 2026-11-03.

<details>
<summary>Sources and measurement scope</summary>

A documentation snapshot, not a head-to-head benchmark. Unverified means the cited source did not establish the claim or it was not rechecked; it does not mean the feature is absent.

npm counts describe only the named JavaScript package, not Python distributions or all optional integrations. Install counts include the target package, default optional packages and automatically resolved non-optional peers; they vary with platform, registry state and npm version.

Evalite features and install counts use the 1.0 beta, while npm latest remains 0.19.0. Viteval advertises an rc on its site while npm latest remains 0.5.9; do not treat the website badge as registry availability.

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
- **trialkit:** [source 1](https://github.com/lzehrung/trialkit/blob/main/packages/core/package.json), [source 2](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/package.json), [source 3](https://github.com/lzehrung/trialkit/blob/main/README.md), [source 4](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md).

</details>

<!-- comparison:end -->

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
| [`trialkit-scorers`](python/scorers/README.md)                | Python deterministic scorers                            |
| [`@trialkit/judge`](packages/judge/README.md)                 | LLM judges and calibration; OpenAI and AI SDK clients   |
| [`trialkit-judge`](python/judge/README.md)                    | Python judges, calibration and OpenAI-compatible client |
| [`@trialkit/replay`](packages/replay/README.md)               | Record HTTP replies and replay offline                  |
| [`trialkit`](packages/cli/README.md)                          | Reports and regression gates                            |
| [`@trialkit/report-junit`](packages/report-junit/README.md)   | JUnit XML                                               |
| [`@trialkit/report-otel`](packages/report-otel/README.md)     | OpenTelemetry                                           |
| [`@trialkit/report-mlflow`](packages/report-mlflow/README.md) | MLflow and Databricks                                   |
| [`trialkit-report-mlflow`](python/report-mlflow/README.md)    | Python MLflow reporter                                  |

[Migrating](docs/migrating.md) · [Design](docs/design.md) · [Contributing](CONTRIBUTING.md)
