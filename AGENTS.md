# AGENTS.md

Instructions for coding agents and contributors in this repository. Design and plan: [docs/design.md](docs/design.md).

## Repository

| Path        | Contents                                                                         |
| ----------- | -------------------------------------------------------------------------------- |
| `packages/` | TypeScript packages, published as `@trialkit/*` (pnpm workspace)                 |
| `python/`   | Python distributions `trialkit-*`, imported as `trialkit.*` (uv workspace)       |
| `spec/`     | Language-neutral contracts: event JSON Schema, judge templates, shared fixtures  |
| `fixtures/` | Private workspaces that run the runner-adapter contract suite per runner version |
| `examples/` | Example apps that use trialkit as an app would                                   |
| `scripts/`  | Build, package verification, smoke, contract and docs checks                     |
| `docs/`     | Design, plan and guides                                                          |

## Commands

```sh
pnpm install && uv sync
pnpm check     # the gate: lint, typecheck, build, test, verify:packages, smoke, test:contract, check:docs, check:changed
pnpm format    # Biome (TypeScript, JSON, Markdown, YAML) and ruff fixes
node scripts/contract.mjs jest   # the contract suite for one runner (vitest, jest, node-test) or one fixture workspace (jest-30); run pnpm build first
node scripts/changed-check.mjs   # which test files `vitest run --changed` selects in the example for a prompt, dataset, unit test or service change; run it after you add a test file or an import to the example
```

Run `pnpm check` before you commit. CI (`.github/workflows/check.yml`) runs the same command on Linux and Windows.

## Rules

- **No paid calls in tests or CI.** Never call a model or another paid API from a test, a script that `pnpm check` runs, or a CI job that runs without a person starting it. Mock at the HTTP boundary: give the app's real SDK client a fake `fetch` (`examples/support-triage/test/fake-openai.ts`). To run a whole eval in CI, record the HTTP replies once and replay them (`examples/support-triage/evals/cassette.ts`).
- **No runtime dependencies.** Packages declare `@trialkit/core` and the technology they integrate as peers. `scripts/verify-packages.mjs` enforces this, plus no exact pins, no open-ended peer ranges, no install scripts, and no peer types in published declarations.
- **Runtime-neutral packages.** `core`, `scorers`, `judge`, the model adapters, `report-mlflow` and `report-otel` use only ECMAScript and web APIs; Node.js code goes in a `src/node/` subpath. Biome enforces it (`biome.json`).
- **No global state.** Never read environment variables, patch globals or register providers in a package. The app passes settings in options.
- **Errors are not failures.** Infrastructure problems (timeouts, 5xx, unreadable judge replies) throw, so the trial ends in `error`. Never let them become a pass or a fail.
- **Version what you compare.** Change a scorer's or judge template's `version` when its logic or text changes.
- **Contracts first.** A change to an event shape, a fixture or a judge template starts in `spec/`; update both implementations in the same change.
- **Tests:** deterministic and isolated; no wall-clock sleeps unless the test is about a real timer (say why in a comment). Test behavior a user can see; do not pin incidental text.
- **Writing:** docs and comments in plain technical English (ASD-STE100 style): short sentences, active voice, the same term for the same thing. Biome formats Markdown; run `pnpm format` after doc edits.

## Quality bar

The goal is a small set of libraries that are easy to use correctly and hard to use wrongly. Before you add or change an API, check it against these rules; reviewers check every change against them.

- **Earn each option.** Add an option only for a real caller. Prefer one way to do a thing. Do not export internals; a symbol that only tests use stays internal (import it from its module in tests).
- **Same words for the same thing across packages.** `name` and `version` on scorers and judges; `output`/`expected` pickers; `<provider>:<model>` ids; `reporters`, `labels`, `trialTimeoutMs`, `tokenBudget` mean the same everywhere. Adapters reuse core's option names and types instead of copying them.
- **Types infer.** A user should not write generic arguments in the common case. Prove it with a test that uses the API inside `defineEval` without explicit generics.
- **Fail early and loudly.** Validate options when the object is created; reject `NaN`, `Infinity`, empty strings and out-of-range numbers with a message that names the option and the value.
- **State a flag only when it changed behavior.** For example, `stoppedBy: 'tokenBudget'` only when the budget kept a trial from starting.
- **Docs are part of the change.** Every exported function and option appears in the package README with its default. `pnpm check:docs` checks only names (packages, spec files, events, directories, check steps); reviewers check options.
- **Gates fail when little ran.** A check, an adapter or `compare` that ran nothing, compared nothing, or stopped early must not pass.
- **Validate every user result the same way.** Scorer results, set-check results and option values go through one validator; a bad result is `error`, never a pass.

## Known pitfalls

Mistakes made in this repository so far. Check new code for them.

| Pitfall                                                                                                                                                                                             | Do this instead                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AbortSignal.timeout` does not keep a plain Node.js or Bun process alive, so a hung trial never timed out outside a test runner                                                                     | A ref'd `setTimeout` with an `AbortController`; clear it in `finally`                                                                                             |
| Number formatting that depends on ambient state (Python `Decimal.normalize()` follows the decimal context)                                                                                          | Exact algorithms; test under a non-default context or locale                                                                                                      |
| Reporter state shared across runs (one `consoleReporter` or `jsonlFile` given to two runs mixed their output)                                                                                       | Keep state per `runId`; test two runs that share one reporter, also concurrently                                                                                  |
| An error handler that can throw (`String(value)` on `Object.create(null)`)                                                                                                                          | Total functions: describe any thrown value without throwing                                                                                                       |
| Callbacks or events after the work ended (a timed-out subject calling `ctx.attach`; events after `RunCompleted`)                                                                                    | Guard with an `ended`/`closed` flag; late calls do nothing                                                                                                        |
| A default that breaks some providers (`temperature: 0` is rejected by reasoning models)                                                                                                             | Make provider-specific request fields omittable (`null` leaves them out)                                                                                          |
| Picker callbacks typed so that a normal `undefined` result does not type-check                                                                                                                      | Accept `T \| undefined` and throw a clear error at run time                                                                                                       |
| Tests that pin runtime text (`DOMException` messages, stack frames)                                                                                                                                 | Assert on our own text, or match a prefix such as `/^AbortError/`                                                                                                 |
| `npm pack` on Windows fails on hard links that pnpm `injected` creates                                                                                                                              | `pnpm pack`                                                                                                                                                       |
| A worker's docs name files that a sibling worker then renamed                                                                                                                                       | After parallel work, grep the docs for removed paths; run `pnpm check:docs`                                                                                       |
| A failing real-model recording "fixed" by marking cases `xfail`                                                                                                                                     | Fix the cause (the prompt), re-record, and say so in the change                                                                                                   |
| A factory typed `<I = unknown, O = unknown, …>` joins `defineEval`'s inference and turns the subject's input into `unknown`; README examples with explicit generics hid it                          | `NoInfer` where definitions take helpers (`EvalDefinition.scorers`); a type test without generics (`test/infer.test.ts`); no explicit generics in README examples |
| Work that outlives its trial or run (a throwing scorer left a judge call running; `finish()` left a case starting trials)                                                                           | Abort the trial signal in `finally`; check `finished` before each trial; test with a call counter                                                                 |
| Success flags that are true when nothing ran (empty dataset; run aborted before it started)                                                                                                         | Reject empty input; set `stoppedBy` when something kept work from starting                                                                                        |
| A default that sends data nobody chose to a paid model (the judge put structured `expected` values in its prompt)                                                                                   | Send only what the user named; default to nothing for non-text                                                                                                    |
| No time limit after removing the runner's own (`timeout: 0`, no `trialTimeoutMs`)                                                                                                                   | A finite default wherever a runner limit is removed (`trialTimeoutMs` 120 s)                                                                                      |
| Lookup of a user-supplied key in a plain object (`PROVIDERS['constructor']`)                                                                                                                        | `Map`, or `Object.hasOwn` first                                                                                                                                   |
| A helper copied between packages drifts (`show()` was total in judge, not in scorers)                                                                                                               | One copy in `@trialkit/core/util`                                                                                                                                 |
| One word with several meanings (`expected` as a value, a picker, a literal and a human label)                                                                                                       | One meaning per word; rename the odd one (`label`)                                                                                                                |
| Names that merge silently (two scorers named `exact` become one series)                                                                                                                             | Validate uniqueness when the run starts                                                                                                                           |
| `Reporter.close()` read as "the reporter is done" (it is called once per run, and a shared reporter gets several)                                                                                   | End per-run state on `RunCompleted`; do not use `close()` for run state                                                                                           |
| Per-trial state that waits for `TrialCompleted` (a subject that calls `ctx.skip` never sends one)                                                                                                   | Also end it at `CaseCompleted`                                                                                                                                    |
| A name from user data used as a backend key (MLflow rejects `c++` in a metric name, and one bad key fails a whole batch)                                                                            | Sanitize keys to the backend's character set; test with odd characters                                                                                            |
| A fake backend that accepts what the real one refuses                                                                                                                                               | Make fakes enforce the real limits and key rules; check one real run by hand when possible                                                                        |
| Rates compared over different case sets (a new hard case looks like a regression)                                                                                                                   | Compare over the cases both runs have; list the others                                                                                                            |
| Two readers of one file format that disagree (the CLI skipped a bad line, the MLflow uploader skipped the file)                                                                                     | One reader (`readRuns` in `@trialkit/core/node`); each consumer decides what a problem means                                                                      |
| A shared helper swapped in for a local copy that accepted more (`isRecord` took an `Error`, `isPlainObject` does not)                                                                               | Check what the old helper accepted, and test the caller's edge cases after the swap                                                                               |
| `pnpm --filter <fixture> update` drops the other injected copies, so the contract fails with "not the build"                                                                                        | Delete that fixture's `node_modules` (with Node.js, not `rm`) and run `pnpm install`                                                                              |
| `{ ...DEFAULTS, ...options }` lets an explicit `undefined` beat a default (`earlyStop: undefined` turned early stop off and wrote an invalid event); the repo's `exactOptionalPropertyTypes` hid it | Resolve each option with `?? default`; test each optional option with an explicit `undefined` and validate emitted events against the schema                      |
| `instanceof Error` and prototype identity fail across vm realms (Jest, Vitest `vmThreads`): `fetch().json()` was not a plain object, a fetch error printed as `{}`                                  | Structural checks (`errorMessage`, `isPlainObject` in `@trialkit/core/util`); a `vm.runInNewContext` test                                                         |
| A matrix eval (one run per model) compared by eval name only paired different models                                                                                                                | Pair runs by eval name and series labels (`--by model`)                                                                                                           |
| A pytest plugin inside a namespace package (`trialkit/pytest/`): pytest strips `trialkit/` and tries to rewrite the real `pytest` module, so non-editable installs warn on every run | Ship the plugin as a top-level package (`pytest_trialkit`); test the wheel's module list |
| An adapter that imports `_`-prefixed names from core | Export what adapters need from a public module (`@trialkit/core/adapter`, `trialkit.core.adapter`) |
| A behavior added to one language's core only (Python rejected duplicate case ids at declaration, TypeScript did not) | Pin it in a shared `spec/fixtures/scenarios` file or a test in both languages |
| Agent tooling: setting `TMP`/`TEMP` in a persistent shell broke `uv`; `npm install` in a temp folder landed in an unrelated project                                                                 | Never change those variables; install into an explicit `--prefix`                                                                                                 |

## Keep the docs current

Update the docs in the same change as the code. `pnpm check:docs` catches a missing package, spec file, event, directory or check step; it cannot check prose, so use this table.

| When you change                                                                    | Also update                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A package's public API (`packages/<name>/src/index.ts` exports, options, behavior) | `packages/<name>/README.md`; `docs/design.md` (§6 core API, §8 judges, §9 model port, §10 runner adapters, §11 events and reporters); root `README.md` examples if they use it                   |
| Event shapes (`packages/core/src/events.ts`, `types.ts`)                           | `spec/schemas/events.schema.json` (bump `SCHEMA_VERSION` only for a breaking change); `docs/design.md` §11 event table; the Python implementation when it emits events                           |
| A spec fixture or judge template                                                   | `spec/README.md`; the tests of every implementation that reads it                                                                                                                                |
| A new package                                                                      | `docs/design.md` §5 package list and §14 status; root `README.md` if users need it; `packages/<name>/README.md`                                                                                  |
| A milestone deliverable (done, moved, or changed)                                  | `docs/design.md` §14: the status line and the table row                                                                                                                                          |
| An open question that got an answer                                                | `docs/design.md` §15: remove it and record the decision where it applies                                                                                                                         |
| A `pnpm check` step or a script                                                    | root `README.md` check table; `docs/design.md` §5 CI gate; this file                                                                                                                             |
| Runner adapter behavior (`vitest`, `jest`, `node-test`, `core/src/adapter.ts`)     | `fixtures/contract/expected.mjs`, `definitions.ts` and the harness of the runner; `docs/design.md` §10; the README of each adapter; the Runner adapters section of `packages/core/README.md`     |
| The example app (`examples/support-triage`)                                        | its `README.md`; after a change to the prompt, the models, the judge rubric or a judge template, re-record `evals/cassettes/` with `pnpm record` (paid; a person runs it), or replay answers 404 |
| A workflow in `.github/workflows/`                                                 | root `README.md` and `docs/design.md` where they describe it                                                                                                                                     |
