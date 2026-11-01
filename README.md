# trialkit

Neutral eval building blocks for LLM features: grading functions, a repeat-and-rate policy, and ports for models, test runners and result backends. The core has no runtime dependencies. Evals run in the app's own test runner.

Status: pre-release. Nothing is published yet: every package is `0.0.0`, and the install commands in the package READMEs work after the first release.

Design and plan: [docs/design.md](docs/design.md). How to test an LLM feature with trialkit (unit tests, component evals, black-box evals, judges, trial policies and CI): [docs/guide.md](docs/guide.md). Moving from promptfoo or from a hand-written judge: [docs/migrating.md](docs/migrating.md).

## Example

```ts
// classify.eval.ts: the eval definition; importing it runs nothing
import { defineEval, rate, tag } from '@trialkit/core';
import { classifyTicket } from '../src/classify'; // the production code under test

export const classifyEval = defineEval({
  name: 'classify-ticket',
  dataset: {
    id: 'tickets-v3',
    cases: [
      { id: 'refund-1', input: 'I want my money back', expected: 'billing', tags: ['regression'] },
      { id: 'login-1', input: 'cannot sign in', expected: 'auth' },
    ],
  },
  task: (input, ctx) => classifyTicket(input, { signal: ctx.signal }),
  scorers: [
    {
      name: 'exact',
      version: '1',
      score: ({ output, evalCase }) => {
        const pass = output === evalCase.expected;
        return {
          value: pass ? 1 : 0,
          pass,
          reason: `expected ${evalCase.expected}, got ${output}`,
        };
      },
    },
  ],
  policy: { attempts: 3, verdict: 'majority' },
  checks: [rate({ name: 'no regressions', where: tag('regression') }).atLeast(1)],
});
```

A scorer is an object with a `name`, a `version` that you change when its logic changes, and a `score` function. [`@trialkit/scorers`](packages/scorers/README.md) has the common ones.

Run it without a test framework:

```ts
// run-evals.ts
import { consoleReporter, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { classifyEval } from './classify.eval';

const result = await runEval(classifyEval, {
  reporters: [consoleReporter(), jsonlFile({ dir: 'eval-results' })],
  trialTimeoutMs: 30_000,
});
process.exitCode = result.summary.ok ? 0 : 1;
```

- A trial that throws (a timeout, a 5xx) ends in `error`, never in `fail`.
- `attempts: 3, verdict: 'majority'` stops after two passes or two failures.
- A set check that covers cases which did not run is `skip` (unless `partialChecks: 'fail'`), never a pass or fail over a subset.

### In your test runner

`evalSuite(definition, options)` declares one suite for the eval in a test file. Each runner has its own package:

| Runner        | Package               | Run one case                               |
| ------------- | --------------------- | ------------------------------------------ |
| Vitest 4 or 5 | `@trialkit/vitest`    | `vitest run -t refund-1`                   |
| Jest 29 or 30 | `@trialkit/jest`      | `jest -t refund-1`                         |
| `node:test`   | `@trialkit/node-test` | `node --test --test-name-pattern=refund-1` |

Import `evalSuite` from the package of your runner:

```ts
// classify.eval.test.ts
import { jsonlFile } from '@trialkit/core/node';
import { evalSuite } from '@trialkit/vitest'; // '@trialkit/jest' or '@trialkit/node-test' for the other runners
import { classifyEval } from './classify.eval';

evalSuite(classifyEval, {
  reporters: [jsonlFile({ dir: 'eval-results' })],
  trialTimeoutMs: 30_000,
});
```

- One test per case, named by the case id, and one `set checks` test.
- `fail` fails the test, and `error` fails it with an infrastructure error. `skip` and `xfail` skip it with the reason, and `xpass` passes with a warning. Jest cannot skip a test that is running: there, the test passes, and the adapter prints one line.
- The eval's tests have no runner timeout. Bound each trial with `trialTimeoutMs` (default: 2 minutes).
- In Jest and `node:test`, do not randomize the order of the tests: `set checks` ends the run, so it must run last.
- The hook after the tests closes the run. It fails the suite when a reporter threw, or when the run stopped early (`tokenBudget` stopped it, or `filter` threw): the cases that did not run are skipped, and a skipped test does not fail, so a run that did not run everything must not pass. An eval with no case, a case id that is empty or used twice, or a case id `set checks` (when the eval has set checks), fails when you declare its suite.

### Scorers and judges

`@trialkit/scorers` has deterministic scorers: exact match, regex, substring, numeric tolerance, set match, edit distance and schema validation. `@trialkit/judge` has model-graded scorers. A judge calls a model through the model port: `@trialkit/model-openai` (OpenAI, Databricks Unity Gateway, OpenRouter and other OpenAI-compatible servers) or `@trialkit/model-ai-sdk`.

```ts
// answers.eval.ts
import { defineEval } from '@trialkit/core';
import { rubricJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/model-openai';
import { includes } from '@trialkit/scorers';
import OpenAI from 'openai';
import { answerQuestion } from '../src/answer'; // the production code under test

const judgeModel = openaiModel({ client: new OpenAI(), model: 'gpt-5-mini' });

export const answersEval = defineEval({
  name: 'support-answers',
  dataset: {
    id: 'answers-v1',
    cases: [{ id: 'refund', input: 'Can I get a refund?', expected: '30 days' }],
  },
  task: (question, ctx) => answerQuestion(question, { signal: ctx.signal }),
  scorers: [
    includes({ name: 'names-the-limit' }), // deterministic: the answer contains the expected text
    rubricJudge({
      model: judgeModel,
      rubric:
        'The answer is polite, and it promises nothing that a 30 day refund policy does not allow.',
      temperature: null, // the gpt-5 models reject `temperature: 0`
    }),
  ],
  policy: { attempts: 3, verdict: 'majority', earlyStop: false, errorRetries: 1 },
});
```

- Use a judge for free text only. For a class, a field or a number, use a deterministic scorer.
- A judge reads the reply of the model strictly. An unreadable reply ends the trial in `error`, never in `pass` or `fail`.
- Each judge score records the template, a hash of the prompt and the judge model, so you can tell when verdicts stop being comparable.
- Before you trust a judge, run `calibrate(judge, labeled)` on outputs that people labeled (`{ evalCase, output, label }`). It reports the agreement and Cohen's kappa.

### A minimal example

[`examples/minimal`](examples/minimal) is the smallest eval to read first. It is one model call (`classify`) and one Vitest file in the test form: three cases with exact checks, two cases that a rubric judge grades, and up to three trials for each case. By default it replays a recorded cassette, so it makes no network call and needs no key. With `TRIALKIT_LIVE=1` and `OPENROUTER_API_KEY`, it calls real models through OpenRouter, and `pnpm record` records the cassette again.

### A complete example with real models

[`examples/support-triage`](examples/support-triage) is a small app step (ticket triage) behind a small HTTP service, with unit tests, a Vitest component eval run once per model (deterministic scorers and a rubric judge for the summary), a black-box eval that calls the service over HTTP, a calibration of that judge on human-labeled summaries, a no-framework script for model comparisons, and wiring for OpenAI, OpenRouter, Databricks Unity Gateway and any OpenAI-compatible server. Its `history-sample/` holds 18 real runs: 3 models × 3 prompt versions × 2 runs each.

### Python

The Python packages are twins of the core, a runner adapter and the MLflow reporter. A Python run writes the same JSON Lines events as a TypeScript run, so `trialkit report` and `trialkit compare` read it, and one dataset has one hash in both languages. They need Python 3.11 or later. [`trialkit-pytest`](python/pytest/README.md) declares an eval as tests in pytest 8 or 9:

```sh
pip install trialkit-pytest   # also installs trialkit-core
```

```python
# test_classify.py, next to your app package
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    TrialPolicy,
    jsonl_file,
    rate,
    scorer,
    tag,
)
from trialkit.pytest import eval_suite

from app.classify import classify_ticket  # the production code under test


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    reason = f"expected {case.expected}, got {output}"
    return ScoreValue(1.0 if passed else 0.0, passed, reason=reason)


async def task(text: str, ctx: TrialContext) -> str:
    return await classify_ticket(text)


classify_eval = EvalDefinition(
    name="classify-ticket",
    dataset=Dataset(
        id="tickets-v3",
        cases=[
            EvalCase(
                id="refund-1",
                input="I want my money back",
                expected="billing",
                tags=["regression"],
            ),
            EvalCase(id="login-1", input="cannot sign in", expected="auth"),
        ],
    ),
    task=task,
    scorers=[exact],
    policy=TrialPolicy(attempts=3, verdict="majority"),
    checks=[rate("no regressions", where=tag("regression")).at_least(1)],
)

test_classify = eval_suite(
    classify_eval,
    reporters=[jsonl_file(dir="eval-results")],
    trial_timeout_ms=30_000,
)
```

Run `pytest -v`. Each case is one test, and `set checks` is the last one:

```text
test_classify.py::test_classify[refund-1] PASSED
test_classify.py::test_classify[login-1] PASSED
test_classify.py::test_classify[set checks] PASSED
```

- The options, the outcomes and the policy are the ones of TypeScript, with `snake_case` names (`trial_timeout_ms`, `partial_checks`, `token_budget`). `eval_suite` returns the test function: assign it to a name that starts with `test`.
- `pytest -k login-1` runs one case. A set check that covers a case which did not run is `skip`, never a pass or a fail over a subset (`partial_checks="fail"` makes it fail).
- A plugin that comes with the package keeps `set checks` after the cases, also under `--ff` and the plugins for a random order. It ends each run when the session ends, also after `-x` and Ctrl+C. It fails the session (exit status 1) when a reporter raised or the run stopped early, because a skipped test does not fail. With `pytest-xdist`, each worker has its own run: use `--dist loadfile` so that the tests of one module stay in one worker.
- [`trialkit-report-mlflow`](python/report-mlflow/README.md) has `mlflow_reporter(host=..., experiment_name=...)` and `upload_jsonl`. They send the same requests as the TypeScript package (nine shared fixtures in `spec/fixtures/mlflow` pin it) and use only the standard library.
- Python has no scorers, judges or model adapters yet: write a scorer as a function with `@scorer` (see [`trialkit-core`](python/core/README.md)). A judge from TypeScript cannot run in a Python eval.

### Results over time

Each run writes one JSON Lines file. Keep the files (a Git branch, a bucket, CI artifacts), label runs with `model` and `prompt`, and build a trend report. Install `@trialkit/cli` first (see [packages/cli](packages/cli/README.md)):

```sh
pnpm exec trialkit report eval-history --by model,prompt                     # trialkit-report.html
pnpm exec trialkit report eval-history --by model                            # one line per model; prompt changes marked on it
pnpm exec trialkit report eval-history --by model --format markdown --last 10 # job summary
```

The report shows pass rates per run over time with 95% intervals, histograms of per-case pass rates and of score values, the latest run per series, and flips. [`.github/workflows/evals.yml`](.github/workflows/evals.yml) runs the example eval on real models only when started by hand, and keeps the history on an `eval-history` branch.

### Compare two runs

`trialkit compare <base> <head>` compares two sets of results, for example the results of your main branch and of a pull request. It pairs the runs of an eval by their `model` label (`--by` changes the labels), so an eval that runs once per model never compares one model with another. For each pair, it shows the cases that changed outcome, and the change of the pass rates (over all cases and per tag) with 95% intervals. The rates count the cases that passed or failed in both runs, so a new case or a case that errored does not move them. It warns when the runs may not compare: the dataset, the trial policy, a scorer version, or the template, prompt or model of a judge is not the same.

```sh
pnpm exec trialkit compare eval-history eval-results                                         # text, for the terminal
pnpm exec trialkit compare eval-history eval-results --format markdown --out comparison.md  # a pull request comment
```

This step of a CI job fails on a regression, and it still posts the comparison to the pull request:

```yaml
- run: pnpm exec trialkit compare eval-history eval-results --format markdown --out comparison.md --fail-on-regression
- if: always() && hashFiles('comparison.md') != ''
  run: gh pr comment "$PR_NUMBER" --body-file comparison.md
  env:
    GH_TOKEN: ${{ github.token }}
    PR_NUMBER: ${{ github.event.pull_request.number }}
```

An eval regressed when its trial pass rate fell and the whole 95% interval of the change is below 0, when a case tagged `regression` or a set check went from `pass` to `fail` or `error`, or when the head run stopped early. Other case flips are listed as `flipped, within noise` and do not fail the gate: one flaky case flips often. `--gate-flips all` gates every case flip; `--no-gate-rate` turns the rate rule off. The command writes its output before it exits with code 1. It also exits with code 1 when nothing was compared (no eval has a completed run on both sides, or the runs have no case in common), so a renamed eval or a changed model does not pass unseen.

### Other reporters

The JSON Lines file is the canonical record. These packages send a run to other tools, from the same events. Give any of them to `reporters`:

```ts
// run-evals.ts
import { runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { junitFile } from '@trialkit/report-junit';
import { mlflowReporter } from '@trialkit/report-mlflow';
import { otelReporter } from '@trialkit/report-otel';
import { classifyEval } from './classify.eval';

await runEval(classifyEval, {
  reporters: [
    jsonlFile({ dir: 'eval-results' }),
    junitFile({ dir: 'eval-reports' }), // JUnit XML, for the test reports of your CI
    otelReporter(), // spans for the run, the cases and the trials, through your tracer provider
    mlflowReporter({ host: 'http://localhost:5000', experimentName: 'classify-evals' }),
  ],
});
```

- `@trialkit/report-mlflow` makes one MLflow run for each run, with tags, params and pass rates. When your task makes MLflow traces, it adds each score as an assessment to its trace. It works with open-source MLflow and Databricks. Each request has a time limit (`requestTimeoutMs`, default 30 seconds). `uploadJsonl` in `@trialkit/report-mlflow/node` sends finished JSON Lines files.
- `@trialkit/report-otel` never registers a tracer provider: it uses the one that your app registered.

### No paid calls in CI

CI calls no model and no other paid API. Library tests use fake tasks, fake reporters and fake model backends: the model adapters run the real `openai` and `ai` SDKs on a fake `fetch` or the SDK's mock models, and the MLflow reporters (TypeScript and Python) run against in-memory fakes of the MLflow REST API. The example's evals run in CI on recorded model replies: a fake `fetch` replays the recorded HTTP exchanges to the app's real SDK client (`examples/support-triage/evals/cassette.ts`). That includes its black-box eval, which calls the example's HTTP service in the test process. Real model runs are on demand.

## Packages

| Package                                                       | Contents                                                                                                                                                                                             |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@trialkit/core`](packages/core/README.md)                   | Types, `runEval`, trial policies, outcomes, set checks, statistics, events, reporters and the model port. No dependencies.                                                                           |
| [`@trialkit/scorers`](packages/scorers/README.md)             | Deterministic scorers: exact, regex, substring, numeric tolerance, set match, edit distance and schema validation.                                                                                   |
| [`@trialkit/judge`](packages/judge/README.md)                 | Rubric and classifier judges, versioned prompt templates and `calibrate`.                                                                                                                            |
| [`@trialkit/model-openai`](packages/model-openai/README.md)   | The model port for an `openai` client: OpenAI, Databricks Unity Gateway, OpenRouter, vLLM and other OpenAI-compatible servers.                                                                       |
| [`@trialkit/model-ai-sdk`](packages/model-ai-sdk/README.md)   | The model port for the Vercel AI SDK.                                                                                                                                                                |
| [`@trialkit/vitest`](packages/vitest/README.md)               | The Vitest 4 and 5 adapter.                                                                                                                                                                          |
| [`@trialkit/jest`](packages/jest/README.md)                   | The Jest 29 and 30 adapter.                                                                                                                                                                          |
| [`@trialkit/node-test`](packages/node-test/README.md)         | The `node:test` adapter.                                                                                                                                                                             |
| [`@trialkit/report-junit`](packages/report-junit/README.md)   | A reporter that writes JUnit XML, one file per run, for the test reports of CI.                                                                                                                      |
| [`@trialkit/report-otel`](packages/report-otel/README.md)     | A reporter that writes OpenTelemetry spans for runs, cases and trials, through your tracer provider.                                                                                                 |
| [`@trialkit/report-mlflow`](packages/report-mlflow/README.md) | A reporter and an uploader for MLflow (open-source and Databricks): an MLflow run with pass rates, and assessments on traces.                                                                        |
| [`@trialkit/cli`](packages/cli/README.md)                     | `trialkit report` (trends and histograms) and `trialkit compare` (what changed between two runs), over JSON Lines results.                                                                           |
| [`trialkit-core`](python/core/README.md)                      | Python: the types, `run_eval`, trial policies, outcomes, set checks, statistics, events, the console and JSON Lines reporters, `read_runs` and the code that runner adapters share. No dependencies. |
| [`trialkit-pytest`](python/pytest/README.md)                  | The pytest 8 and 9 adapter, with its plugin (`pytest_trialkit`): one test per case and one for the set checks.                                                                                       |
| [`trialkit-report-mlflow`](python/report-mlflow/README.md)    | The Python twin of `@trialkit/report-mlflow`: a reporter and an uploader for MLflow, over the standard library's HTTP client.                                                                        |

More packages are planned (Python scorers, judges and model adapters, a model adapter for Anthropic, and later reporters); see section 5 of the [design](docs/design.md).

## Layout

| Path        | Contents                                                                                                               |
| ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| `packages/` | TypeScript packages, published as `@trialkit/*` (pnpm workspace)                                                       |
| `python/`   | Python distributions, published as `trialkit-*`, imported as `trialkit.*` (uv workspace)                               |
| `spec/`     | Language-neutral contracts: the event JSON Schema, judge templates and fixtures that both implementations test against |
| `fixtures/` | Private workspaces that run the runner-adapter contract suite against each supported runner version                    |
| `examples/` | Example apps that use trialkit as an app would: `minimal` (start here) and `support-triage` (real model wiring)        |
| `scripts/`  | Build, package verification, smoke, contract, docs and changed-test scripts                                            |
| `docs/`     | Design, plan, the guide and the migration notes                                                                        |
| `.github/`  | CI: `check.yml` (`pnpm check` on Linux and Windows) and `evals.yml` (real models; by hand only)                        |

## Development

Prerequisites: Node.js >= 22.12 with Corepack (`corepack enable pnpm`) and [uv](https://docs.astral.sh/uv/). Bun and Deno are optional; `pnpm smoke` uses them when they are installed. The example's `node scripts/*.ts` commands need Node.js 22.18 or later.

```sh
pnpm install && uv sync
pnpm check     # everything CI runs: lint, typecheck, build, test, package verification, smoke, contract suite, docs check, changed-test check
pnpm format    # Biome and ruff fixes and formatting; run it after you edit a doc
```

`pnpm check` runs, in order:

| Step            | Command                | What it checks                                                                                                                                                                                                                                                                                               |
| --------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| lint            | `pnpm lint`            | Biome (TypeScript, JSON, Markdown, YAML) and ruff (Python), formatting included                                                                                                                                                                                                                              |
| typecheck       | `pnpm typecheck`       | `tsc` per package and for the example app, and `mypy --strict`                                                                                                                                                                                                                                               |
| build           | `pnpm build`           | ESM output per package (`dist/esm`), plus CommonJS (`dist/cjs`) for each package that has a `tsconfig.cjs.json` (`scripts/build-package.mjs`)                                                                                                                                                                |
| test            | `pnpm test`            | Vitest for `packages/*/test`, the example app's tests (unit tests, and the component eval and the black-box eval on recorded replies), and pytest (the Python core, the pytest adapter and the MLflow reporter), including the shared `spec/` scenarios and MLflow request fixtures                          |
| verify:packages | `pnpm verify:packages` | The dependency policy (design section 5), publint and attw for the npm packages; bounded requirements and absolute README links for the Python distributions                                                                                                                                                 |
| smoke           | `pnpm smoke`           | Loads the built `@trialkit/core`, `@trialkit/core/node`, `@trialkit/core/util` and `@trialkit/core/adapter` through `import` and `require` in Node.js, Bun and Deno, reads a JSON Lines file back with `readRuns`, and runs the tests of a `createSuite` suite                                               |
| test:contract   | `pnpm test:contract`   | The runner contract suite on Vitest 4.0, 5.0 and the latest 5, Jest 29 and 30, and `node:test`: all tests, name filters, shards and the extra runs of each runner (`node scripts/contract.mjs jest` runs one runner)                                                                                         |
| check:docs      | `pnpm check:docs`      | The docs name every package, spec file, event, top-level directory and check step (`scripts/check-docs.mjs`; `AGENTS.md` lists what else to update)                                                                                                                                                          |
| check:changed   | `pnpm check:changed`   | `vitest run --changed` selects the expected test files in the example app when the prompt, the dataset, the eval definition, the judge labels, the model code, a unit test or the service changes (`scripts/changed-check.mjs`; it works in a temporary Git repository, so your working tree stays as it is) |

The monorepo uses pnpm workspaces and a uv workspace, with no task orchestrator: the root scripts run each step across all packages.
