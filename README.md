# trialkit

Neutral eval building blocks for LLM features: grading functions, a repeat-and-rate policy, and ports for models, test runners and result backends. The core has no runtime dependencies. Evals run in the app's own test runner.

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
- A set check that covers cases which did not run is `skip`, never a pass or fail over a subset.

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
- `fail` fails the test; `error` fails it with an infrastructure error; `skip` and `xfail` skip it with the reason.
- The eval's tests have no Vitest timeout: bound each trial with `trialTimeoutMs`.

### A complete example with real models

[`examples/support-triage`](examples/support-triage) is a small app step (ticket triage) with unit tests, a Vitest component eval run once per model, a no-framework script for model comparisons, and wiring for OpenAI, OpenRouter, Databricks Unity Gateway and any OpenAI-compatible server. Its `history-sample/` holds 18 real runs (3 models × 3 prompt versions).

### Results over time

Each run writes one JSON Lines file. Keep the files (a Git branch, a bucket, CI artifacts), label runs with `model` and `prompt`, and build a trend report:

```sh
pnpm exec trialkit report eval-history --by model,prompt                     # trialkit-report.html
pnpm exec trialkit report eval-history --by model                            # one line per model; prompt changes marked on it
pnpm exec trialkit report eval-history --by model --format markdown --last 10 # job summary
```

The report shows pass rates per run over time with 95% intervals, histograms of per-case pass rates and of score values, the latest run per series, and flips. [`.github/workflows/evals.yml`](.github/workflows/evals.yml) runs the example eval on real models only when started by hand, and keeps the history on an `eval-history` branch.

### No paid calls in CI

CI calls no model and no other paid API. Library tests use fake subjects and fake reporters. The example's eval runs in CI on recorded model replies through a fake OpenAI-compatible backend (`examples/support-triage/evals/replay.ts`); real model runs are on demand.

## Layout

| Path        | Contents                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| `packages/` | TypeScript packages, published as `@trialkit/*` (pnpm workspace)                                      |
| `python/`   | Python distributions, published as `trialkit-*`, imported as `trialkit.*` (uv workspace)              |
| `spec/`     | Language-neutral contracts: the event JSON Schema and fixtures that both implementations test against |
| `fixtures/` | Private workspaces that run the runner-adapter contract suite against each supported runner version   |
| `examples/` | Example apps that use trialkit as an app would, with real model wiring                                |
| `scripts/`  | Build, package verification, smoke and contract scripts                                               |
| `docs/`     | Design and guides                                                                                     |

## Development

Prerequisites: Node.js >= 22.12 with Corepack (`corepack enable pnpm`) and [uv](https://docs.astral.sh/uv/). Bun and Deno are optional; `pnpm smoke` uses them when they are installed.

```sh
pnpm install && uv sync
pnpm check     # everything CI runs: lint, typecheck, build, test, package verification, smoke, contract suite
pnpm format    # Biome and ruff fixes and formatting
```

`pnpm check` runs, in order:

| Step            | Command                | What it checks                                                                   |
| --------------- | ---------------------- | -------------------------------------------------------------------------------- |
| lint            | `pnpm lint`            | Biome (TypeScript, JSON) and ruff (Python), formatting included                  |
| typecheck       | `pnpm typecheck`       | `tsc` per package and `mypy --strict`                                            |
| build           | `pnpm build`           | ESM and CommonJS output per package (`scripts/build-package.mjs`)                |
| test            | `pnpm test`            | Vitest and pytest, including the shared `spec/` fixtures                         |
| verify:packages | `pnpm verify:packages` | The dependency policy (design section 5), publint and attw                       |
| smoke           | `pnpm smoke`           | Loads the built packages through `import` and `require` in Node.js, Bun and Deno |
| test:contract   | `pnpm test:contract`   | The Vitest adapter contract suite on Vitest 4.0, 5.0 and the latest 5            |

The monorepo uses pnpm workspaces and a uv workspace, with no task orchestrator: the root scripts run each step across all packages.
