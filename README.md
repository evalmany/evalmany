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

## Layout

| Path        | Contents                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| `packages/` | TypeScript packages, published as `@trialkit/*` (pnpm workspace)                                      |
| `python/`   | Python distributions, published as `trialkit-*`, imported as `trialkit.*` (uv workspace)              |
| `spec/`     | Language-neutral contracts: the event JSON Schema and fixtures that both implementations test against |
| `fixtures/` | Private workspaces that run the runner-adapter contract suite against each supported runner version   |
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
