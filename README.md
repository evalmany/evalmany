# trialkit

Neutral eval building blocks for LLM features: grading functions, a repeat-and-rate policy, and ports for models, test runners and result backends. The core has no runtime dependencies. Evals run in the app's own test runner.

Status: pre-release. Nothing is published yet: every package is `0.0.0`, and the install commands in the package READMEs work after the first release.

Design and plan: [docs/design.md](docs/design.md).

## Example

```ts
// classify.eval.ts: the eval definition; importing it runs nothing
import { defineEval, rate, type Scorer, tag } from '@trialkit/core';
import { classifyTicket } from '../src/classify'; // the production code under test

const exact: Scorer<string, string, string> = {
  name: 'exact',
  version: '1',
  score: ({ output, evalCase }) => {
    const pass = output === evalCase.expected;
    return { value: pass ? 1 : 0, pass, reason: `expected ${evalCase.expected}, got ${output}` };
  },
};

export const classifyEval = defineEval({
  name: 'classify-ticket',
  dataset: {
    id: 'tickets-v3',
    cases: [
      { id: 'refund-1', input: 'I want my money back', expected: 'billing', tags: ['regression'] },
      { id: 'login-1', input: 'cannot sign in', expected: 'auth' },
    ],
  },
  subject: (input, ctx) => classifyTicket(input, { signal: ctx.signal }),
  scorers: [exact],
  policy: { attempts: 3, verdict: 'majority' },
  checks: [rate({ name: 'no regressions', where: tag('regression') }).atLeast(1)],
});
```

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

### In Vitest (4 or 5)

```ts
// classify.eval.test.ts
import { jsonlFile } from '@trialkit/core/node';
import { evalSuite } from '@trialkit/vitest';
import { classifyEval } from './classify.eval';

evalSuite(classifyEval, {
  reporters: [jsonlFile({ dir: 'eval-results' })],
  trialTimeoutMs: 30_000,
});
```

- One test per case, named by the case id (`vitest run -t refund-1`), and one `set checks` test.
- `fail` fails the test; `error` fails it with an infrastructure error (or skips it with `errorOutcome: 'skip'`); `skip` and `xfail` skip it with the reason; `xpass` passes with a warning.
- The eval's tests have no Vitest timeout: bound each trial with `trialTimeoutMs`.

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

export const answersEval = defineEval<string, string, string>({
  name: 'support-answers',
  dataset: {
    id: 'answers-v1',
    cases: [{ id: 'refund', input: 'Can I get a refund?', expected: '30 days' }],
  },
  subject: (question, ctx) => answerQuestion(question, { signal: ctx.signal }),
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
- Before you trust a judge, run `calibrate(judge, labeledOutputs)` on outputs that people labeled. It reports the agreement and Cohen's kappa.

### A complete example with real models

[`examples/support-triage`](examples/support-triage) is a small app step (ticket triage) with unit tests, a Vitest component eval run once per model (deterministic scorers and a rubric judge for the summary), a calibration of that judge on human-labeled summaries, a no-framework script for model comparisons, and wiring for OpenAI, OpenRouter, Databricks Unity Gateway and any OpenAI-compatible server. Its `history-sample/` holds 18 real runs: 3 models × 3 prompt versions × 2 runs each.

### Results over time

Each run writes one JSON Lines file. Keep the files (a Git branch, a bucket, CI artifacts), label runs with `model` and `prompt`, and build a trend report. Install `@trialkit/cli` first (see [packages/cli](packages/cli/README.md)):

```sh
pnpm exec trialkit report eval-history --by model,prompt                     # trialkit-report.html
pnpm exec trialkit report eval-history --by model                            # one line per model; prompt changes marked on it
pnpm exec trialkit report eval-history --by model --format markdown --last 10 # job summary
```

The report shows pass rates per run over time with 95% intervals, histograms of per-case pass rates and of score values, the latest run per series, and flips. [`.github/workflows/evals.yml`](.github/workflows/evals.yml) runs the example eval on real models only when started by hand, and keeps the history on an `eval-history` branch.

### No paid calls in CI

CI calls no model and no other paid API. Library tests use fake subjects, fake reporters and fake model backends: the model adapters run the real `openai` and `ai` SDKs on a fake `fetch` or the SDK's mock models. The example's eval runs in CI on recorded model replies: a fake `fetch` replays the recorded HTTP exchanges to the app's real SDK client (`examples/support-triage/evals/cassette.ts`). Real model runs are on demand.

## Packages

| Package                                                     | Contents                                                                                                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [`@trialkit/core`](packages/core/README.md)                 | Types, `runEval`, trial policies, outcomes, set checks, statistics, events, reporters and the model port. No dependencies.     |
| [`@trialkit/scorers`](packages/scorers/README.md)           | Deterministic scorers: exact, regex, substring, numeric tolerance, set match, edit distance and schema validation.             |
| [`@trialkit/judge`](packages/judge/README.md)               | Rubric and classifier judges, versioned prompt templates and `calibrate`.                                                      |
| [`@trialkit/model-openai`](packages/model-openai/README.md) | The model port for an `openai` client: OpenAI, Databricks Unity Gateway, OpenRouter, vLLM and other OpenAI-compatible servers. |
| [`@trialkit/model-ai-sdk`](packages/model-ai-sdk/README.md) | The model port for the Vercel AI SDK.                                                                                          |
| [`@trialkit/vitest`](packages/vitest/README.md)             | The Vitest 4 and 5 adapter.                                                                                                    |
| [`@trialkit/cli`](packages/cli/README.md)                   | `trialkit report`: trend and histogram reports over JSON Lines results.                                                        |
| [`trialkit-core`](python/core/README.md)                    | Python: canonical JSON, the dataset hash, the Wilson interval and the rate difference (partly built).                          |

More packages are planned; see section 5 of the [design](docs/design.md).

## Layout

| Path        | Contents                                                                                                               |
| ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| `packages/` | TypeScript packages, published as `@trialkit/*` (pnpm workspace)                                                       |
| `python/`   | Python distributions, published as `trialkit-*`, imported as `trialkit.*` (uv workspace)                               |
| `spec/`     | Language-neutral contracts: the event JSON Schema, judge templates and fixtures that both implementations test against |
| `fixtures/` | Private workspaces that run the runner-adapter contract suite against each supported runner version                    |
| `examples/` | Example apps that use trialkit as an app would, with real model wiring                                                 |
| `scripts/`  | Build, package verification, smoke, contract and docs scripts                                                          |
| `docs/`     | Design and plan                                                                                                        |
| `.github/`  | CI: `check.yml` (`pnpm check` on Linux and Windows) and `evals.yml` (real models; by hand only)                        |

## Development

Prerequisites: Node.js >= 22.12 with Corepack (`corepack enable pnpm`) and [uv](https://docs.astral.sh/uv/). Bun and Deno are optional; `pnpm smoke` uses them when they are installed. The example's `node scripts/*.ts` commands need Node.js 22.18 or later.

```sh
pnpm install && uv sync
pnpm check     # everything CI runs: lint, typecheck, build, test, package verification, smoke, contract suite, docs check
pnpm format    # Biome and ruff fixes and formatting; run it after you edit a doc
```

`pnpm check` runs, in order:

| Step            | Command                | What it checks                                                                                                                                          |
| --------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lint            | `pnpm lint`            | Biome (TypeScript, JSON, Markdown, YAML) and ruff (Python), formatting included                                                                         |
| typecheck       | `pnpm typecheck`       | `tsc` per package and for the example app, and `mypy --strict`                                                                                          |
| build           | `pnpm build`           | ESM output per package (`dist/esm`), plus CommonJS (`dist/cjs`) for each package that has a `tsconfig.cjs.json` (`scripts/build-package.mjs`)           |
| test            | `pnpm test`            | Vitest for `packages/*/test`, the example app's tests (unit tests, and the eval on recorded replies), and pytest, including the shared `spec/` fixtures |
| verify:packages | `pnpm verify:packages` | The dependency policy (design section 5), publint and attw                                                                                              |
| smoke           | `pnpm smoke`           | Loads the built `@trialkit/core` and `@trialkit/core/node` through `import` and `require` in Node.js, Bun and Deno                                      |
| test:contract   | `pnpm test:contract`   | The Vitest adapter contract suite on Vitest 4.0, 5.0 and the latest 5                                                                                   |
| check:docs      | `pnpm check:docs`      | The docs name every package, spec file, event, top-level directory and check step (`scripts/check-docs.mjs`; `AGENTS.md` lists what else to update)     |

The monorepo uses pnpm workspaces and a uv workspace, with no task orchestrator: the root scripts run each step across all packages.
