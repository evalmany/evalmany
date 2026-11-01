# Neutral eval library: design and plan

- Status: draft, 2026-11-01.
- Name: `trialkit`. npm packages `@trialkit/*`; PyPI distributions `trialkit-*`, imported as `trialkit.*`. (`evalkit` is taken on npm and PyPI, and someone else published `@evalkit/core`.)

## 1. Problem

To test an LLM feature in TypeScript, a team either writes a judge and a retry loop by hand, or adopts a tool that bundles a runner, a dataset store and a UI. The bundle causes the pain:

- **A second runner** next to the test framework (the promptfoo CLI, the evalite CLI). Its loader often cannot import the app's code (for example TypeScript decorators), so each component eval needs a special entry module.
- **Large dependency trees.** promptfoo 0.125.0 adds 321 packages to a workspace and changes 31 hoisted root packages.
- **Pins on the test framework.** vitest-evals 0.17.0 needs `vitest >=4 <5`. evalite 0.19.0 and allure-vitest 3.x import `@vitest/runner`, which Vitest 5 merged into `vitest`.
- **Results that live on one platform** (Braintrust, LangSmith, MLflow, Confident AI).
- **Python-only evaluation** (MLflow GenAI, DeepEval, Ragas, Inspect).

What is missing is a small set of parts: grading functions, a repeat-and-rate policy, and ports for models, test runners and result backends.

## 2. Prior art

| Tool                              | Idea to keep                                                                                               | Coupling to avoid                                                                                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| promptfoo                         | The llm-rubric prompt and verdict rules; a provider matrix; rerun only the failed cases                    | Its own runner and YAML; a large dependency tree                                                                                                                                        |
| autoevals (Braintrust)            | Scorers as plain functions; a classifier built from a prompt template                                      | Fixed prompts per scorer; an OpenAI-style client                                                                                                                                        |
| Braintrust `Eval()`               | The data, task and scores triple                                                                           | Results go to Braintrust                                                                                                                                                                |
| LangSmith `evaluate()`            | Dataset, target and evaluators                                                                             | Datasets and results in LangSmith                                                                                                                                                       |
| vitest-evals                      | Evals as Vitest tests                                                                                      | `vitest <5`; the Vercel `ai` SDK as a peer                                                                                                                                              |
| evalite                           | Vitest-based; a local results UI                                                                           | Its own CLI, web server and SQLite; `@vitest/runner` 4                                                                                                                                  |
| MLflow `genai.evaluate`           | Scorers; results linked to traces                                                                          | Python only; the TypeScript SDK has tracing only                                                                                                                                        |
| DeepEval                          | pytest-native `assert_test`                                                                                | Python; a hosted platform                                                                                                                                                               |
| Inspect                           | Task = dataset + solver + scorer; a model abstraction; logs as data                                        | Python                                                                                                                                                                                  |
| Ragas                             | RAG metrics (faithfulness, context precision)                                                              | Python; a reference-free metric cannot see a wrong total that the context supports                                                                                                      |
| DeepEval for TypeScript (beta)    | A Vitest matcher (`toPass()`); judge prompts in one language-neutral bundle that the Python package shares | 20 dependencies (OpenTelemetry SDK and exporters, `posthog-node`, `axios`, `openai`); peer `@langchain/core` pinned exactly; its own CLI with a metric cache                            |
| Arize `@arizeai/phoenix-evals`    | Standalone TypeScript judges and classifiers                                                               | `ai` and `@opentelemetry/api` are dependencies, not peers                                                                                                                               |
| viteval                           | Vitest-based; deterministic scorers                                                                        | One Vitest major per release line: 0.5.x has `vitest ^4` and `@vitest/runner ^4` as dependencies; 1.0.0-rc.5 needs Vitest 5 and depends on `ai ^7`; its own CLI and UI (`ink`, `react`) |
| openevals, agentevals (LangChain) | Prebuilt judges in TypeScript and Python                                                                   | `langchain`, `langsmith` and `@langchain/openai` are dependencies                                                                                                                       |
| pydantic-evals                    | Python: dataset, case, evaluator; an LLM judge; reports                                                    | Its own `evaluate()` runner, not pytest; `pydantic-ai-slim`, `logfire-api` and `rich` are dependencies                                                                                  |
| Mastra, VoltAgent, Genkit evals   | Scorers                                                                                                    | Tied to their agent frameworks; `@mastra/evals` needs `vitest <5`                                                                                                                       |

### What goes wrong: dependencies

Direct dependencies on npm, 2026-10-30. A direct count understates the tree: promptfoo 0.125.0 added 321 packages to one workspace.

| Package                        | Version    | Dependencies                | Optional | Peers                                                    |
| ------------------------------ | ---------- | --------------------------- | -------- | -------------------------------------------------------- |
| promptfoo                      | 0.125.1    | 76                          | 24       | 13                                                       |
| braintrust                     | 3.42.0     | 28                          | 7        | 2                                                        |
| evalite                        | 0.19.0     | 13                          | 0        | 0                                                        |
| @mlflow/core                   | 0.4.0      | 9                           | 1        | 0                                                        |
| autoevals                      | 0.4.1      | 8                           | 0        | 1                                                        |
| vitest-evals                   | 0.17.0     | 2                           | 0        | 4                                                        |
| langsmith                      | 0.11.5     | 1                           | 0        | 5, all optional                                          |
| deepeval (TypeScript)          | 0.9.24     | 20                          | 2        | 11, all optional                                         |
| @arizeai/phoenix-evals         | 2.7.1      | 7                           | 0        | 0                                                        |
| openevals                      | 0.2.3      | 4                           | 0        | 3 (1 optional)                                           |
| viteval                        | 0.5.9      | 5 (`@viteval/core` adds 15) | 0        | 0                                                        |
| viteval (rc)                   | 1.0.0-rc.5 | 3 (`@viteval/core` adds 12) | 0        | 0 (`@viteval/core` and `@viteval/cli`: peer `vitest ^5`) |
| `@trialkit/core` (this design) | -          | 0                           | 0        | 0                                                        |

Each kind of conflict, with a case seen:

| Conflict                                  | What happens                                                                                                                                          | Seen in                                                                                                                                                                                                                                                                                  |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A second copy of a shared SDK             | `instanceof` checks and TypeScript types stop matching across the copies. Code that needs one module identity breaks.                                 | promptfoo needs `openai ^7.20.0` and pins `@anthropic-ai/sdk` 0.133.0 exactly. autoevals needs `openai ^6.7.0`. A workspace on `openai` 6.5.0 gets a second copy from either. In one monorepo, adding promptfoo broke another package's build because two axios copies stopped deduping. |
| Hoisting churn                            | The new tree moves the app's own production dependencies to other versions, with no change to the app                                                 | promptfoo 0.125.0 as a workspace devDependency changed 31 hoisted root packages, 30 of them non-dev (for example `@aws-sdk/client-s3` 3.996 to 3.1156)                                                                                                                                   |
| A pinned test framework                   | The eval cannot run in the app's runner version, or it installs a second runner runtime                                                               | vitest-evals: peer `vitest >=4 <5`. evalite: `@vitest/runner ^4` and `@vitest/utils ^4`, which Vitest 5 merged into `vitest`.                                                                                                                                                            |
| Global singletons                         | The OpenTelemetry API keeps one global tracer provider. A second SDK copy cannot register its own, so spans go to the provider that registered first. | @mlflow/core: `@opentelemetry/sdk-node ^0.205.0` (a caret on 0.x matches 0.205.x only). promptfoo: `@opentelemetry/core` 2.12.0 exactly, with its own trace SDK and exporter.                                                                                                            |
| Native and per-platform binaries          | An install needs a build toolchain or a prebuilt binary, and CI caches grow                                                                           | evalite: `better-sqlite3`. braintrust: `esbuild` 0.28.1 exactly and 7 optional `@braintrust/bt-*` binaries. promptfoo: optional `sharp`.                                                                                                                                                 |
| Servers and bundlers in a test dependency | More packages to audit, and more advisories in the app's security scan                                                                                | braintrust: `express`, `cors`, `esbuild`, `unplugin`. evalite: `fastify` with static files and websockets. promptfoo: `express`, `hono`.                                                                                                                                                 |
| A vendor SDK inside the eval tool         | The platform's client comes along whether or not the app uses the platform                                                                            | @mlflow/core: `@databricks/sdk-experimental` 0.15.0 exactly, and optional `@kubernetes/client-node`                                                                                                                                                                                      |
| A high Node.js floor                      | With `engine-strict` the install fails on an older LTS; without it, it warns                                                                          | promptfoo: `node >=22.22.0`                                                                                                                                                                                                                                                              |
| Peers the app does not use                | The app installs a framework only to satisfy the eval tool                                                                                            | vitest-evals: peer `ai` (the Vercel AI SDK)                                                                                                                                                                                                                                              |

langsmith shows that a platform SDK can be light: one dependency (`p-queue`), with `openai` and OpenTelemetry as optional peers. Its coupling is the platform, not the tree.

### What goes wrong: design

| Problem                                                                                                                                                           | Seen in                                                                                                                                            | This design                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Its own runner and loader: an eval cannot import some app code (decorators, path aliases), cannot reuse the test setup, and cannot be selected by changed imports | The promptfoo CLI (its loader cannot import `sequelize-typescript` decorators); the evalite CLI (`jiti`); `braintrust eval` (bundles with esbuild) | Evals run in the app's own test runner (section 10)                                                     |
| Results on one platform only                                                                                                                                      | Braintrust, LangSmith, MLflow, Confident AI                                                                                                        | A JSON Lines record, with reporters and uploaders (section 11)                                          |
| A judge response cache that is on by default, so repeated attempts reuse a verdict                                                                                | promptfoo assertions: 31 of 141 verdicts came from the cache in one run                                                                            | No cache by default (section 8)                                                                         |
| Lenient judge parsing: a YAML-style or truncated reply parses, and a reply with no `pass` field can pass                                                          | promptfoo 0.121.11 llm-rubric                                                                                                                      | A strict schema or strict JSON; an unreadable reply is an `error` (section 8)                           |
| An infrastructure error counts as a quality failure                                                                                                               | A judge 5xx failed cases in a promptfoo-graded run                                                                                                 | The `error` outcome (section 7)                                                                         |
| A default pass-rate threshold of 100% for a nondeterministic subject, so a red exit code means little                                                             | The promptfoo CLI                                                                                                                                  | An explicit policy, and set checks with intervals (section 7)                                           |
| A fixed prompt per named scorer, so verdicts do not stay comparable after a switch                                                                                | autoevals                                                                                                                                          | Judge prompts are versioned data (section 8)                                                            |
| Python only: a TypeScript app can be reached only through its public interface, so every eval is black-box                                                        | MLflow GenAI, DeepEval, Ragas, Inspect                                                                                                             | A TypeScript core and a Python core with one shared event schema and shared judge templates (section 5) |
| Reference-free metrics only: they cannot see a wrong total that the context supports                                                                              | Ragas faithfulness and context metrics; MLflow RetrievalGroundedness                                                                               | Expected values per case and reference-based scorers; judges are optional                               |
| Reporting from hooks: a message sent from `beforeAll` or `afterAll` is copied to every test of the file                                                           | allure-vitest 3.x (a reporter, not an eval tool)                                                                                                   | Set checks run as a last test, and reporters read events (sections 7 and 10)                            |

npm metadata for promptfoo, braintrust, langsmith, @mlflow/core, autoevals, vitest-evals, evalite, deepeval, @arizeai/phoenix-evals, viteval and openevals, and PyPI metadata for pydantic-evals, deepeval, inspect-ai, ragas and openevals, was checked on 2026-10-30. The measured trees, cache counts and parsing behavior come from use in one TypeScript monorepo. The Python tools come from public docs.

## 3. Goals and non-goals

**Goals**

- A core with no runtime dependencies. It uses only standard JavaScript: promises, async iterables, `AbortSignal`, `performance.now`.
- Any model provider, through one small port.
- Any test framework, through thin adapters. The core also runs without a test framework.
- Any results backend, through reporters that read one event stream.
- Any app framework: the subject under test is a plain async function, so it can wrap a raw SDK call, LangChain, LlamaIndex or an HTTP request.
- Explicit nondeterminism: trials, pass rates, intervals, early stop, and outcomes that keep infrastructure errors apart from quality failures.
- Easy component evals: an eval imports the production code and runs in the app's own test runner.
- Comparable results: each result records the dataset hash, the judge model, the judge prompt version and the library version.

**Non-goals**

- A web UI or a hosted store. Reporters write to tools that already have one.
- A dataset editor or an annotation tool.
- Prompt management.
- Red-team input generators (a possible plugin later).
- Choosing which evals to run for a change. The runner does that (see section 10).

## 4. Concepts

| Term        | Meaning                                                                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Case        | One input, an optional expected value, an id, tags and metadata                                                                              |
| Dataset     | An ordered list of cases, with an id and a content hash                                                                                      |
| Subject     | The thing under test: a function `(input, ctx)` that returns the output or a promise of it                                                   |
| Trial       | One call of the subject for one case, with its scores                                                                                        |
| Scorer      | A function from a case and an output to a score                                                                                              |
| Score       | A scorer name and version, a value from 0 to 1, a pass flag, a reason and optional data                                                      |
| Judge       | A scorer that calls a model                                                                                                                  |
| ModelClient | The port to a model provider, used by judges                                                                                                 |
| TrialPolicy | How many trials a case gets, and how they become one verdict                                                                                 |
| Outcome     | `pass`, `fail`, `error`, `skip`, `xfail` or `xpass`                                                                                          |
| SetCheck    | A check over many cases, for example a pass rate in one slice                                                                                |
| Event       | A typed record of one step of a run                                                                                                          |
| Reporter    | A consumer of events                                                                                                                         |
| RunResult   | What a run returns: the run id, the dataset id and hash, the case results, the check results, a summary, and the errors that reporters threw |

## 5. Architecture

```
TypeScript (packages/); every package except core has @trialkit/core as a peer, and the list names the other peers
@trialkit/core             (built)                  no dependencies: types, runEval, startRun, policies, outcomes, stats, set checks, events, the model port, fromStream; subpaths /node (jsonlFile, runFileOpener, readRuns), /util (shared helpers) and /adapter (createSuite, the shared code of runner adapters)
@trialkit/scorers          (built)                  exact, regex, includes, numeric tolerance, set match, edit distance, a schema check that takes the app's validator (any Standard Schema v1 library)
@trialkit/judge            (built)                  rubric and classifier judges, versioned templates, calibration
@trialkit/model-openai     (built)                  peer openai ^6.0.0 || ^7.0.0: OpenAI, Databricks Unity Gateway, OpenRouter, vLLM and any other OpenAI-compatible server
@trialkit/model-anthropic  (planned, no milestone)  peer @anthropic-ai/sdk
@trialkit/model-ai-sdk     (built)                  peer ai ^6.0.0 || ^7.0.0 (every provider that the Vercel AI SDK supports)
@trialkit/vitest           (built)                  peer vitest ^4.0.0 || ^5.0.0
@trialkit/jest             (built)                  peer jest ^29.0.0 || ^30.0.0
@trialkit/node-test        (built)                  no other peer (node:test is part of Node.js)
@trialkit/report-junit     (built)                  no other peer (JUnit XML, one file per run)
@trialkit/report-allure    (later)                  peer allure-js-commons
@trialkit/report-otel      (built)                  peer @opentelemetry/api ^1.0.0 (spans through the app's tracer provider)
@trialkit/report-datadog   (later)                  no other peer (HTTP API)
@trialkit/report-mlflow    (built)                  no other peer (MLflow REST API over fetch: open-source MLflow and Databricks)
@trialkit/cli              (built)                  `trialkit report` (history trends) and `trialkit compare` (two runs)

Python (python/, a uv workspace; PEP 420 namespace `trialkit`)
trialkit-core              (built)                  no dependencies: the types, `run_eval` and `start_run`, policies, outcomes, stats, set checks, events, the console and JSON Lines reporters, canonical JSON, the dataset hash and `read_runs`; `trialkit.core.util` (shared helpers) and `trialkit.core.adapter` (`create_suite`, the shared code of runner adapters)
trialkit-scorers           (planned, no milestone)  core
trialkit-judge             (planned, no milestone)  core
trialkit-pytest            (built)                  dependencies trialkit-core and pytest>=8,<10: the adapter `trialkit.pytest` (`eval_suite`) and its plugin, the top-level package `pytest_trialkit` (entry point of the group `pytest11`)
trialkit-model-openai      (planned, no milestone)  dependency openai: Chat Completions, also for Databricks Unity Gateway
trialkit-model-*           (planned, no milestone)  one per other provider SDK
trialkit-report-mlflow     (built)                  dependency trialkit-core only (MLflow REST API over the standard library's HTTP client)
trialkit-report-*          (planned, no milestone)  one per other backend

Shared (spec/)
the event JSON Schema (the JSON Lines record), judge templates as data, and fixtures that both languages test against
```

- One integration package per technology (a model SDK, a runner, a backend), so an app installs only the peers it uses. One package covers every supported major version of its technology; there is no package per major.
- The two languages share contracts, not code. A contract changes in `spec/` first, and both implementations change in the same commit. DeepEval uses the same approach for its judge prompts.
- Each language follows its own conventions: camelCase options objects in TypeScript, snake_case keyword arguments in Python. Event field names come from `spec/` and are the same in both.
- Order: the TypeScript core and the Vitest adapter came first (section 14). The Python track followed: `trialkit-core`, `trialkit-pytest` and `trialkit-report-mlflow` are built (M5) and tested against the shared files in `spec/`: the event schema, the scenarios that pin the runner, the dataset hash and the MLflow request fixtures (section 13). Python scorers, judges and model adapters have no milestone yet, so a Python eval writes its scorers as functions.

**Package format and runtimes.**

- Each TypeScript package that a CommonJS runner can load ships an ESM build and a CommonJS build, with a conditional `exports` map (`import` and `require`, each with its own types). Jest's ESM support is still experimental in Jest 30.5, and a CommonJS Jest project cannot load an ESM-only package (jestjs/jest#16266). `@trialkit/vitest` and `@trialkit/cli` are ESM only (Vitest always loads test files as ESM). `scripts/build-package.mjs` builds ESM (`dist/esm`) for every package and CommonJS (`dist/cjs`) for each package that has a `tsconfig.cjs.json`.
- Both builds can load in one process (the dual-package hazard). The library is safe with this: it has no module-level state, and it never uses `instanceof` across a package boundary. An error that the library must recognize carries an enumerable brand property, which `isInfrastructureError(value)` checks (section 6).
- `core`, `scorers`, `judge`, the model adapters, `report-mlflow` and `report-otel` use only ECMAScript and the web APIs that Node.js, Bun, Deno, browsers and edge workers share: `AbortSignal`, `performance.now`, `TextEncoder`, `crypto.subtle` (for the dataset hash and the judge's prompt hash), `crypto.randomUUID`, and `fetch` (the MLflow reporter). Code that needs Node.js (the file system) is in a `/node` subpath export: `@trialkit/core/node` and `@trialkit/report-mlflow/node` (the uploader). The `/util` and `/adapter` subpaths of core are runtime-neutral too. The runner adapters, `report-junit` and `@trialkit/cli` are not in this group: they need their runner or the file system. Biome enforces the rule for the runtime-neutral packages (`noNodejsModules` and denied globals such as `process` and `Buffer` outside `src/node`), and `pnpm smoke` loads the built `@trialkit/core`, `@trialkit/core/node`, `@trialkit/core/util` and `@trialkit/core/adapter` in Node.js, Bun and Deno.
- An adapter's public types are trialkit types only. Its declarations do not reference the peer's types, so a type change between two peer majors cannot break the adapter's public API.
- A peer range lists each tested major (`^4.0.0 || ^5.0.0`), never an open range such as `>=4`. A new peer major gets support in a minor release of the adapter, after the adapter's tests (for a runner adapter, the contract suite) pass on it. An SDK adapter's range starts at the first major that has the APIs it uses and that its tests cover (today `openai ^6.0.0 || ^7.0.0` and `ai ^6.0.0 || ^7.0.0`).

**Dependency policy.** Each rule blocks a release:

- No package has runtime dependencies. An adapter declares `@trialkit/core` and its own technology as peers, so the app holds one copy of each.
- Anything the app may also install is a peer: model SDKs, test frameworks, `@opentelemetry/api`, `allure-js-commons`, schema validators. Peer ranges cover every supported major version.
- No exact version pins in a published package.
- No native modules, no per-platform binaries, no `postinstall` scripts.
- No HTTP server, no bundler, no TypeScript loader.
- No global state. The library never registers a tracer provider, patches `fetch` or reads environment variables. The app passes settings in options, and the OpenTelemetry adapter uses the app's own provider.
- An adapter does not import another adapter and does not re-export its peer.
- The Node.js floor is the oldest maintained LTS line: Node.js 22 (Node.js 20 reached end of life on 2026-04-30; Node.js 22 ends on 2027-04-30). Each package sets `engines.node` to `>=22.12`, which is the floor of Vitest 5, and CI tests that lowest version. `verify-packages` checks that `engines.node` exists, not its value.
- **CI gate** (`pnpm check`, `.github/workflows/check.yml`, on Linux and Windows, at the lowest (Node.js 22.12, Python 3.11) and the current (Node.js 26, Python 3.15) versions):
  - `pnpm check` runs, in order: `lint` (Biome, ruff), `typecheck` (tsc, mypy), `build`, `test` (Vitest, the example's tests, pytest), `verify:packages`, `smoke`, `test:contract`, `check:docs` and `check:changed`.
  - `scripts/verify-packages.mjs`: no `dependencies`, `optionalDependencies` or bundled dependencies (so a package adds no packages beyond itself, and cannot bring a second copy of a peer), no exact pins, no open-ended peer ranges, no install scripts, `engines.node`, and no peer types in the emitted declarations. Then publint, and `@arethetypeswrong/cli` on the `pnpm pack` tarball (profile `node16`, or `esm-only` for a package without a `require` condition).
  - `scripts/smoke.mjs`: in Node.js, Bun and Deno, loads `@trialkit/core`, `@trialkit/core/node`, `@trialkit/core/util` and `@trialkit/core/adapter` through `import` and `require`, writes a JSON Lines file with `jsonlFile` and reads it back with `readRuns`, calls the util functions, calls `createSuite` on a one-case definition and runs its tests and `close()` with no runner, and checks that a hung subject ends in `error` with a `TimeoutError` in a plain process (no test runner keeps it alive).
  - The CI job stops after 20 minutes, and each runner call of the contract suite after 120 s.
  - `scripts/contract.mjs`: the runner contract suite (section 10) in six fixture workspaces: Vitest 4.0.0, 5.0.0 and the latest 5.x; Jest 29 and 30 (each at its latest release); and node:test (on the Node.js of the job). Each workspace runs all tests, a name filter for one case, a name filter for `set checks`, two shards, and the extra runs of its runner: shuffled, runner retries, no globals, abort, and Vitest with `--pool=vmThreads`. The fixtures install the packages as copies (pnpm `injected`), so each package resolves its peers from the fixture, as in an app.
  - `scripts/check-docs.mjs`: the docs name every package, spec file, event type, top-level directory and check step. It cannot check prose: `AGENTS.md` has the table of docs to update for each kind of change.
  - `scripts/changed-check.mjs` (`check:changed`): copies `examples/support-triage` into a temporary Git repository, edits one file at a time, and asserts which test files `vitest run --changed` selects: every test file for a prompt change, the evals and tests that read the dataset for a dataset change, one file for a unit test change, the black-box eval but not the component eval for a service change, and none for a README or a recording. A selection that is too narrow lets a regression through unrun, and one that is too wide reruns evals for nothing (section 10). The script needs no Git history, and it leaves the working tree alone.
- Python: `trialkit-core`, `trialkit-scorers` and `trialkit-judge` have no runtime dependencies. `trialkit-pytest` depends on `trialkit-core` and `pytest>=8,<10`, and `trialkit-report-mlflow` on `trialkit-core` only. Python has no peer dependencies, so an adapter declares its SDK as a dependency with a range that covers every supported major version, never an exact pin. The Python floor is the oldest Python version that is not end-of-life: 3.11 (Python 3.10 reached end of life on 2026-10-01). `pnpm check` runs ruff, `mypy --strict` and pytest on the Python packages, on the lowest and the current Python of the CI matrix. No script checks the dependency rules of the Python packages yet (`verify-packages` reads the npm packages); review enforces these rules. A test of `trialkit-pytest` checks the file list of its distribution against the rule that pytest uses to find the modules of a plugin (section 10).

## 6. Core API

The source of truth is `packages/core/src/types.ts`, `run.ts`, `model.ts`, `stream.ts`, `util.ts` and `adapter.ts`. The Python twin, `trialkit.core` in `python/core/`, behaves in the same way, with `snake_case` names and keyword options, and `spec/fixtures/scenarios/` pins both (section 13). In short:

```ts
export interface EvalCase<I, E = unknown> {
  id: string;
  input: I;
  expected?: E;
  tags?: readonly string[];
  metadata?: Record<string, string | number | boolean>;
  skip?: string; // do not run; the outcome is `skip` with this reason
  xfail?: string; // known to fail: a fail becomes `xfail`, a pass becomes `xpass`
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface TrialContext {
  readonly caseId: string;
  readonly attempt: number; // 1-based
  readonly signal: AbortSignal; // aborts at a run abort, a trial timeout and the end of the trial
  traceId?: string; // set it to link the trial to a trace; a value that is not a string throws a `TypeError`
  attach(name: string, value: unknown): void; // becomes an Attachment event; use JSON values
  addUsage(usage: TokenUsage): void; // counts must be finite and >= 0, and are rounded; judges call it too
  metric(name: string, value: number): void; // a finite number on the trial, for example a latency; the last value of a name wins
  skip(reason: string): never; // ends the case with `skip` (for example, setup failed)
}

export type Subject<I, O> = (input: I, ctx: TrialContext) => O | Promise<O>; // may be synchronous

export interface Scorer<I, O, E = unknown> {
  name: string;
  version: string; // change it when the logic changes
  score(args: {
    evalCase: EvalCase<I, E>;
    output: O;
    ctx: TrialContext;
  }): ScoreValue | Promise<ScoreValue>;
}
export interface ScoreValue {
  value: number;
  pass: boolean;
  reason?: string;
  data?: unknown;
} // value 0..1
export interface Score extends ScoreValue {
  name: string;
  version: string;
} // as recorded on a trial

export interface EvalDefinition<I, O, E = unknown> {
  name: string;
  dataset: { id: string; cases: readonly EvalCase<I, E>[] };
  subject: Subject<I, O>;
  scorers: readonly Scorer<NoInfer<I>, NoInfer<O>, NoInfer<E>>[]; // at least one, with unique names
  policy?: TrialPolicy; // each field that is missing or `undefined` takes its default: { attempts: 1, verdict: 'all', earlyStop: true, errorRetries: 0 }
  checks?: readonly SetCheck[]; // with unique names
}

export interface StartRunOptions {
  trialTimeoutMs?: number; // 1..2147483647, default 120000; the trial ends in `error`, even if the subject ignores the signal
  reporters?: readonly Reporter[];
  filter?: CasePredicate; // cases that do not match get `skip`
  signal?: AbortSignal; // running trials end in `error`; cases that did not start get `skip`; `stoppedBy` is `signal`
  labels?: Record<string, string>;
  partialChecks?: 'skip' | 'fail'; // default 'skip'
  tokenBudget?: number; // a positive integer: stop the run when its trials have used this many tokens
}

export interface RunOptions extends StartRunOptions {
  concurrency?: number; // default 1: cases at the same time, an integer >= 1 or Infinity; trials of one case run in sequence
}

export function defineEval<I, O, E>(definition: EvalDefinition<I, O, E>): EvalDefinition<I, O, E>;
export function runEval<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options?: RunOptions,
): Promise<RunResult>;

// What a runner adapter uses: one run per eval, `runCase` once per test, `finish` once at the end.
export function startRun<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options?: StartRunOptions,
): Promise<Run<I, E>>;
export interface Run<I, E> {
  readonly id: string;
  runCase(evalCase: EvalCase<I, E>, options?: { signal?: AbortSignal }): Promise<CaseResult>; // the signal aborts this case only
  finish(): Promise<RunResult>; // set checks, RunCompleted, close reporters; safe to call twice
}
```

`runEval` and `finish()` return a `RunResult`:

```ts
export interface RunResult {
  runId: string;
  evalName: string;
  datasetId: string;
  datasetHash: string;
  cases: CaseResult[];
  checks: CheckResult[];
  summary: RunSummary;
  reporterErrors: ErrorInfo[]; // errors that reporters threw; they never change an outcome
}

export interface RunSummary {
  cases: Record<CaseOutcome, number>;
  checks: Record<CheckOutcome, number>;
  ok: boolean; // false when a case or a check ended in `fail` or `error`, or the run stopped early (`stoppedBy`)
  durationMs: number;
  usage: Required<TokenUsage>; // tokens of all trials
  stoppedBy?: 'tokenBudget' | 'signal' | 'error'; // set when the run stopped early; the first cause wins
}

export interface CaseResult {
  caseId: string;
  tags: readonly string[];
  outcome: CaseOutcome; // 'pass' | 'fail' | 'error' | 'skip' | 'xfail' | 'xpass'
  reason?: string;
  trials: TrialResult[];
  passes: number;
  failures: number;
  errors: number; // trials that ended in `error`
}

export interface TrialResult {
  attempt: number;
  outcome: 'pass' | 'fail' | 'error';
  scores: Score[];
  durationMs: number;
  usage?: TokenUsage;
  metrics?: Record<string, number>; // from ctx.metric
  error?: ErrorInfo; // name, message, stack, cause
  traceId?: string;
  attachments: Attachment[]; // name and value
}

export interface CheckResult {
  name: string;
  outcome: CheckOutcome; // 'pass' | 'fail' | 'error' | 'skip'
  value?: number;
  reason?: string;
  data?: unknown;
}
```

- A scorer returns a `ScoreValue`; core records it under the scorer's own name and version (a scorer cannot override them). A value outside 0..1, a missing or non-boolean `pass`, or a `reason` that is not a string is a scorer bug, so the trial ends in `error`. Scorers and set checks go through one validator (`parseScore` in `score.ts`), so no result reaches an event that the schema refuses. A set check's `value` may be any finite number, not only 0..1; a bad check result ends the check in `error`.
- The scorers of one trial start together, after the subject returned, and they run at the same time. `ctx.signal` also aborts when the trial ends, whatever its outcome. When one scorer throws, the trial ends in `error` at once: the model call of a sibling scorer that passes `ctx.signal` stops, and the later `ctx.attach`, `ctx.addUsage` and `ctx.metric` calls of a sibling that ignores the signal do nothing.
- Any value that the subject or a scorer throws ends the trial in `error`. It is never a quality result. The trial records the error's name, message, stack and `cause` chain (up to three levels), so `fetch failed` keeps the network error behind it.
- The types infer. The dataset and the subject decide `I`, `O` and `E`, and a subject may return its output or a promise of it. `scorers` uses `NoInfer`, so a scorer from a factory whose type parameters default to `unknown` cannot widen them, and nobody writes generic arguments in the common case. `NoInfer` needs TypeScript 5.4 or later. A test without generic arguments guards this (`packages/core/test/infer.test.ts`).
- `startRun` validates the definition and the options before it starts the run, and the error names the option and the value: a non-empty `name` for the eval; at least one scorer; a non-empty `name` and `version` on each scorer, and a non-empty `name` on each set check; unique scorer names and unique check names (reports key scores and checks by name, so equal names would merge); a non-empty dataset id; at least one case (a run that ran nothing must not pass); a non-empty id and `tags` that are an array of strings on each case; unique case ids; a valid policy; a valid `trialTimeoutMs`, `tokenBudget` and `partialChecks`; and `labels` that are an object of strings. `runEval` also validates `concurrency`.
- Options that you leave out or set to `undefined` take their default. The policy resolves each field with `?? default`, never with a spread of the defaults: a spread would let `earlyStop: undefined` beat the default and switch early stop off. Only `attempts`, `verdict`, `earlyStop` and `errorRetries` reach `RunStarted`. A `verdict` that is not `'all'`, `'majority'` or `{ atLeast: n }` throws a `RangeError`. So does an `atLeast` that is not an integer of at least 1 (`policy.verdict.atLeast must be an integer >= 1, got 1.5`) and a verdict that needs more passes than there are attempts (`policy.verdict needs 4 passes, but there are 3 attempts`). An `earlyStop` that is not a boolean throws a `TypeError`: the `RunStarted` event needs a boolean. `rate()` throws a `RangeError` when you call it with an `over` other than `'cases'` or `'trials'`.
- `startRun` also hashes the dataset: `sha256:` plus the SHA-256 of the canonical JSON (RFC 8785 style) of each case's `id`, `input`, `expected`, `tags`, `metadata`, `skip` and `xfail`. A field that has no value is left out, so an absent field and an empty one hash alike: an `expected` that is `null` or `undefined`, and `tags` or `metadata` that are `[]` or `{}`. Any other value counts, for example `expected: 0`, `false` or `[]`, and an `input` that is `null`. Python leaves out the same fields (`None` and empty values), so a dataset has one hash in both languages (`spec/fixtures/dataset-hash.json`). The dataset id is not part of the hash; a changed `skip` or `xfail` mark changes it. `input`, `expected` and `metadata` must be JSON values. A `Date` works through `toJSON`. A `bigint`, `NaN`, `Map` or class instance makes `startRun` throw a `TypeError`, and `evalSuite` then fails every test with it.
- `runEval` always finishes the run: when `filter` throws, the workers stop taking cases, the run emits `RunCompleted` and closes its reporters, and then `runEval` rethrows. The run is not `ok`, and `summary.stoppedBy` is `'error'`. `run.runCase` does the same for the case whose `filter` threw: it records no event for that case, sets `stoppedBy`, and throws the error, so a runner adapter gets it too. A call that `runCase` refuses (the run is finished, or the case id already started) does not mark the run. A set check whose `where` or `evaluate` throws ends in `error` (`the check threw: <message>`); `runEval` does not rethrow.
- After a trial ended (for example, it timed out), the subject's later `ctx.attach`, `ctx.addUsage` and `ctx.metric` calls and `ctx.traceId` assignments do nothing, and events after `finish()` are dropped. No trial starts after `finish()`: nobody would record it, and its model calls would still cost money.
- A value that `JSON.stringify` rejects (a `bigint`, a circular object) in an attachment makes the JSON Lines reporter throw. The error is recorded in `RunResult.reporterErrors`, and that reporter gets no more events from that run.
- The default `trialTimeoutMs` is 120000 (2 minutes). The runner adapters turn off the timeouts of their runners (section 10), so core keeps a finite limit of its own: a hung provider must not hang a run.
- `signal` aborts the run: running trials end in `error`, and a case that did not start gets `skip` (`run aborted`). When the signal kept a case or a trial from starting, `summary.stoppedBy` is `'signal'` and `summary.ok` is `false`: a run that did not run everything is not a pass. Nothing changes when the signal aborts after every case has its verdict.
- `run.runCase(evalCase, { signal })` aborts one case only: its running trial ends in `error`, and no new trial of the case starts. The signal of the run applies as well. A runner adapter passes the abort signal of its test (section 10). A case whose own signal is already aborted when it starts gets `skip` with the reason `case aborted`. The signal of one case is not a `stoppedBy` cause: it stops that case only.
- `runCase` takes the case id when the call starts. A second call for an id that already started in this run throws (`case "<id>" already started in run <id>`), also while the first case still runs, so two overlapping calls cannot both run one case. `startRun` already rejects duplicate ids in the dataset.
- `tokenBudget` stops a run when its trials have used that many tokens (input plus output, counted from `ctx.addUsage`; judges report theirs too). Running trials finish, and no new trial starts. A case without a verdict ends in `skip` (`token budget of <n> reached`, or `token budget of <n> reached before the verdict` for a case that had started), `summary.stoppedBy` is `'tokenBudget'`, and `summary.ok` is `false`. A run that completes every case is not stopped, even when its last trial used the budget up exactly. When the budget and the run signal both keep something from starting, the first cause is `stoppedBy`.
- The tokens of a trial whose subject calls `ctx.addUsage` and then `ctx.skip` count toward `summary.usage` and toward the budget. No event records them, because such a trial has no `TrialCompleted`.
- `summary.ok` is `false` when a case or a check ended in `fail` or `error`, or when the run stopped early (`summary.stoppedBy`: the token budget, the run signal, or an error of `filter`). `skip`, `xfail` and `xpass` do not make it `false`.
- Later (no milestone): the trial does not record transport retries (section 7).

**Errors.** An infrastructure error carries an enumerable brand property, `trialkit: 'infrastructure'`. A symbol or a class would not survive a second copy of the package (ESM and CommonJS builds), JSON, or the error serialization of runner workers; a plain property survives all three. Core ends a trial in `error` for any thrown value and never reads this brand: it tells reporters and adapters which errors are about infrastructure (the runner adapters throw one for an `error` case, and a judge throws one for an unreadable reply). `ctx.skip()` throws an error with the brand `trialkit: 'skip'`, which core turns into the outcome `skip`:

```ts
export function infrastructureError(message: string, options?: { cause?: unknown }): Error;
export function isInfrastructureError(value: unknown): boolean; // checks the brand, never instanceof
```

**Streams.** A streaming subject becomes a promise subject:

```ts
export function fromStream<I, C, O>(
  stream: (input: I, ctx: TrialContext) => AsyncIterable<C>,
  collect: (chunks: C[]) => O,
): Subject<I, O>;
```

- It records the time to the first chunk as the trial metric `firstChunkMs` (`ctx.metric`; it is in `TrialCompleted.metrics`). The total latency is the trial's `durationMs`.
- It stops reading when the signal aborts, also while the source waits for its next chunk: the trial ends in `error`, and the source gets `return()`, so it can close its connection. It does not wait for the answer of `return()`: a stuck source may never give one.
- An SDK stream, a parsed server-sent-event stream or an event emitter wrapped as an async iterable all fit. The function must return an async iterable: a sync iterable throws a `TypeError`.

**Utilities.** The subpath `@trialkit/core/util` exports five small functions that core and the other trialkit packages use, so that no package keeps its own copy (a copy drifts): `canonicalJson(value)` (the canonical JSON of RFC 8785, which the dataset hash uses), `sha256Hex(text)`, `describeValue(value)` (the JSON text of any value, clipped to 200 characters, for an error message; it never throws, whatever the value is), `errorMessage(value)` (the `message` of a thrown value, else `describeValue(value)`; it never throws) and `isPlainObject(value)`. `errorMessage` and `isPlainObject` check structure, not classes: `instanceof Error` and prototype identity fail for values of another realm (a `vm` context, Jest, Vitest `vmThreads`), where `fetch().json()` is not a plain object of the test's realm. Your own scorers can use them. The root entry does not export them. Python has the same functions in `trialkit.core.util` (`canonical_json`, `sha256_hex`, `describe_value`, `error_message` and `is_plain_object`), and `js_number`, which prints a number as ECMAScript does, so that a message has the same text in both languages.

## 7. Trials, outcomes and statistics

**Outcomes**

- `pass` and `fail`: the scorers decided.
- `error`: the subject or a judge threw (a timeout, or a 5xx after the transport retries). This is not a quality result.
- `skip`: the case did not run, with a reason: the case has a `skip` mark (its text is the reason); `filter` dropped it (`filtered out`); the run was aborted (`run aborted`), or the signal of the case was (`case aborted`); the token budget was reached (`token budget of <n> reached`); or the subject called `ctx.skip(reason)`.
- `xfail` and `xpass`: the case is marked as known-failing. It failed as expected, or it now passes. An `xpass` tells you to remove the mark.

**Policy**

```ts
export type Verdict = 'all' | 'majority' | { atLeast: number };

export interface TrialPolicy {
  attempts: number; // most trials per case that count toward the verdict
  verdict: Verdict;
  earlyStop?: boolean; // default true: stop when the remaining attempts cannot change the verdict
  errorRetries?: number; // default 0: extra trials for `error`; they do not count as attempts
}
```

- Transport retries (429, 5xx, a reset connection) belong in the model client or the subject. The trial does not record them yet (a later addition with no milestone, section 14); they are not attempts.
- An `error` trial never counts as a pass or a fail. The case ends in `error` when its `error` trials stop it (more than `errorRetries` of them, or an aborted run) before the counted trials decide the verdict. If they already decided it, the verdict stands: with `verdict: 'all'`, `attempts: 3` and `earlyStop: false`, a `fail` followed by an `error` is a `fail`.
- `earlyStop: false` gives a fixed number of trials per case, unless errors end the case first (with the default `errorRetries: 0`, one `error` trial ends it). Use it to measure pass rates and to compare two versions, with `errorRetries` set for flaky infrastructure.
- `{ atLeast: n }` needs `n` passes. `n` is an integer from 1 to `attempts`; section 6 lists the errors.
- A case that ends in `skip` after some of its trials ran (the token budget stopped it before its verdict, or the subject called `ctx.skip` in a later trial) keeps the counts of those trials: `passes`, `failures` and `errors` can be more than 0. The trial that ended in `ctx.skip` has no result, so no count has it.

**What a majority verdict tells you**

| True pass rate of a case | Passes, majority of 3 | Passes, majority of 5 |
| ------------------------ | --------------------- | --------------------- |
| 50%                      | 50%                   | 50%                   |
| 60%                      | 65%                   | 68%                   |
| 70%                      | 78%                   | 84%                   |
| 80%                      | 90%                   | 94%                   |
| 90%                      | 97%                   | 99%                   |

A majority verdict per case is a smoke signal, not a measurement. To compare two versions, run a fixed number of trials and compare the rates with intervals.

**Stats in core**

- `wilson(passes, n)`: the 95% interval of a pass rate, as `{ low, high }`. Example: 19 of 20 gives 76% to 99%. With `n = 0` it is `[0, 1]`.
- `rateDifference(a, b)`: the difference of two rates `{ passes, n }`, as `{ difference, low, high }`, with an interval (Newcombe).
- Both throw a `RangeError` for counts that are not valid; `rateDifference` also throws for a rate with `n = 0`.
- `passRates(results)`: the pass counts of the cases that ran to a verdict, as `{ cases, trials }`, each a `{ passes, n }` rate. `cases` counts the `pass` cases out of the `pass` and `fail` cases. `trials` counts the passing trials out of the counted trials (pass and fail) of those cases. A case that ended in `error`, `skip`, `xfail` or `xpass` is in neither count, and neither are its trials. `rate()`, `trialkit report`, `trialkit compare` and the MLflow reporter all count this way, so a set check and a report give the same numbers.
- Set a threshold from the low bound of a baseline, not from the rate of one run.

**Set checks**

```ts
checks: [
  rate({ name: 'no false blocks', where: tag('regression') }).atLeast(1),
  rate({ name: 'blocks general tasks', where: tag('general-task') }).atLeast(0.95),
];
```

`rate({ name, where?, over? }).atLeast(threshold)` builds a `SetCheck`. The threshold is from 0 to 1. You can write your own check:

```ts
export interface SetCheck {
  name: string;
  where?: CasePredicate; // default: all cases; cases with a `skip` mark are never covered
  evaluate(results: readonly CaseResult[]): ScoreValue; // { value, pass, reason?, data? }
}
```

`evaluate` gets the covered cases that ended in `pass` or `fail`, after core applied the rules below.

- A set check runs after all cases of its eval. By default it works over the case outcomes (`over: 'cases'`: the rate of passing cases). With `over: 'trials'` it works over all counted trials; use it with a fixed number of trials per case (`earlyStop: false`). Core decides these outcomes before the check computes a rate:
  - A covered case did not run in this process (missing, filtered out, or `ctx.skip`): `skip`, with the reason `partial: <k> of <n> cases ran` (see below). Cases with `skip` in the dataset are never covered: they are left out by design.
  - A covered case ended in `error`: the check ends in `error`. Its quality is unknown.
  - No case matches `where`, or every matching case has a `skip` mark in the dataset: `error` (`no cases match`; a misconfigured check, not a quality result).
  - `xfail` and `xpass` cases do not count in the rate: their status is known and reported per case. When every covered case ended `xfail` or `xpass`, the check is `skip`.
  - A `where` or `evaluate` that throws ends the check in `error` (`the check threw: <message>`).
- In a runner adapter, each eval's set checks are one test, declared after the case tests. They are never a hook: some reporters copy hook output to every test of the file.
- The adapter makes the eval's tests run in sequence, and Vitest also turns off shuffling for them. A check does not rely on that order for its verdict: it uses the case results that the adapter recorded in the same process, so a check that runs too early is `skip` (partial), never a pass or a fail over a subset. Jest and node:test cannot keep one suite in order under random order. There, a case that runs after `set checks` fails with a message that says so (section 10).
- When some cases of the eval did not run in the process (a name filter such as `-t <case id>`, a shard, a skip by the runner, or, in Jest and node:test, random order that put the check first), the check's outcome is `skip` with the reason `partial: <k> of <n> cases ran`. A check never passes or fails over a subset. The option `partialChecks: 'fail'` makes a partial check fail instead, for a CI job that requires every check.

## 8. Judges

Status: built (`@trialkit/judge`). The source of truth is `packages/judge/src/` and `spec/judge-templates/`.

- A judge is a scorer that calls a `ModelClient` (section 9). `rubricJudge` decides whether an output meets a rubric, and gives a pass flag and a reason. `classifierJudge` picks one label from a fixed list; each label has a score from 0 to 1.
- The prompt is versioned data, not code. A template is a JSON file in `spec/judge-templates/`, named `<id>.v<version>.json` (`rubric.v1.json`, `classifier.v1.json`). `@trialkit/judge` ships a copy as code (`rubricV1`, `classifierV1`), because an installed package cannot read `spec/`; a test fails when the copy differs from the files. A released version never changes: a new text is a new version. `loadTemplate(data)` checks a template of your own (a parsed JSON file) and returns it.

```ts
export interface JudgeTemplate {
  readonly id: string; // 'rubric'
  readonly version: string; // '1'
  readonly description: string;
  readonly system: string; // holds the rubric and the labels, so the prompt hash covers them
  readonly user: string; // holds the case input, the output and the reference answer
  readonly output: 'verdict' | 'choice'; // the reply is { reason, pass } or { reason, label }
  readonly schema: Readonly<Record<string, unknown>>; // the JSON Schema of the reply
}
export function loadTemplate(data: unknown): JudgeTemplate; // a TypeError for a bad field or an unknown placeholder
```

- `system` and `user` have the placeholders `{{input}}`, `{{output}}`, `{{expected}}` and `{{rubric}}`, and in a `choice` template `{{choices}}`. Rendering is one pass of text replacement, with no logic. `spec/judge-templates/README.md` is the contract that every implementation follows.

```ts
export interface JudgeOptions<I, O, E> {
  name?: string; // default 'rubric' or 'classifier'
  model: ModelClient;
  rubric: string; // the criteria; it goes into the system prompt
  template?: JudgeTemplate; // default rubricV1 or classifierV1
  input?: (input: I) => string; // picks the input that the judge sees; default: the case input; a non-string becomes JSON
  output?: (output: O) => string; // default: the output; a non-string becomes JSON
  expected?: (expected: E) => string | undefined; // picks the reference answer; not called for a case without `expected`; default: the expected value when it is a string, else none
  temperature?: number | null; // from 0 to 2, default 0; null leaves the field out of the request
}
export interface ClassifierJudgeOptions<I, O, E> extends JudgeOptions<I, O, E> {
  choices: Readonly<Record<string, number>>; // label -> score from 0 to 1
  pass?: (label: string) => boolean; // default: the score of the label is at least 0.5
}
export function rubricJudge<I = unknown, O = unknown, E = unknown>(
  options: JudgeOptions<I, O, E>,
): Scorer<I, O, E>;
export function classifierJudge<I = unknown, O = unknown, E = unknown>(
  options: ClassifierJudgeOptions<I, O, E>,
): Scorer<I, O, E>;
```

- **Pickers.** A picker takes a value, not the case: `input` gets the case input, `expected` gets the expected value of the case, and `output` gets the output. `@trialkit/scorers` uses the same words: its `output` picks a field of the output, and its `expected` is a value, or a function of the expected value of the case. The `expected` picker is not called for a case that has no `expected`. The type parameters of the factories default to `unknown`, and `defineEval` does not infer from them (section 6), so you write no generic arguments.
- **What the judge sends.** The judge sends only what you name, because it calls a paid model. The default `expected` sends the expected value of the case when it is a string. A value that is not a string (a number, an object, a list) is not sent: the prompt shows `(none)`. To send one, give an `expected` picker that returns text.
- **Temperature.** A number from 0 to 2, or `null`; the default is 0. Anything else (`NaN`, `Infinity`, a number out of range) throws a `RangeError` when you create the judge. Some models reject 0: the OpenAI gpt-5 models answer `temperature: 0` with HTTP 400. For these, set `temperature: null`; the judge then leaves the field out of the request. Verdicts vary more between trials at the model's own temperature, so calibrate and compare with the same setting.
- **Strict reply.** The judge reads `reply.json` when it is an object. Otherwise it parses `reply.text` as JSON, after it removes one surrounding ` ```json ` fence. The object must have exactly the fields of the template, with the right types: `reason` (a string) and `pass` (a boolean), or `reason` and `label` (one of the `choices`, with the same case). Nothing else is accepted: no prose around the JSON, no other fence, no extra field, no string `"true"`. Anything else throws `infrastructureError('judge reply unreadable: …')`, so the trial ends in `error`, never in `pass` or `fail`; `errorRetries` retries it. Lenient parsing must not turn an unreadable reply into a pass.
- **The score.** `name` is the `name` option. `version` is `<template id>@<template version>`, for example `rubric@1`. `value` is 1 for a pass and 0 for a fail (a classifier: the score of the label). `pass` and `reason` come from the reply. `data` is `{ judge: { model, replyModel, template, promptHash }, label? }`: `model` is the `id` of the `ModelClient`, `replyModel` is the model that answered, `template` is `<id>@<version>`, and `promptHash` is `sha256:` plus the SHA-256 of the rendered system prompt. When one of them changes, verdicts do not compare, and `trialkit compare` warns about it (section 11).
- Each call adds the token usage of the reply to the trial (`ctx.addUsage`), also when the reply is unreadable, so `usage` and `tokenBudget` count it.
- There is no response cache: each attempt calls the model again, so repeated trials also measure the variance of the judge. A cache hides variance. One for scorer development would have to be an explicit option; none exists.
- `calibrate(judge, labeled, { concurrency?, signal?, trialTimeoutMs? })` runs the judge on outputs that people labeled. Each item is `{ evalCase, output, label }`. The `label` is the human decision: a boolean for a rubric judge (does the output pass?) or a string for a classifier. (`expected` is the reference value of a case; the human decision has its own word.) `calibrate` runs on `runEval`, so the cases must be JSON values with unique ids, there must be at least one, and each judge call has a trial timeout (default 120 s). `concurrency` is the number of judge calls at the same time (default 4). The report has `n` (the cases that were scored), `agreement`, Cohen's `kappa`, `confusion[human][judge]`, `disagreements`, `errors` and `usage`. A case where the judge threw, timed out or called `ctx.skip` is in `errors`, with its `caseId` and a message, and not in `n`. Kappa is `NaN` when judge and human used one label for every case. When `signal` aborts, `calibrate` rejects with the reason of the signal, because a report over the cases that the abort cut short would mislead. Treat a judge with no calibration result as advisory.
- Not built: a template that matches promptfoo's llm-rubric prompt and verdict rules, so that a team that leaves promptfoo keeps comparable verdicts. It waits for the license question (section 15). A template that copies another tool's prompt keeps the source's license notice.
- Use a judge for free text only. For a class, extracted fields or numbers, use deterministic scorers.

## 9. Model port

Status: built (`ModelClient` and `fromFunction` in `@trialkit/core`, `@trialkit/model-openai`, `@trialkit/model-ai-sdk`).

```ts
export interface ModelClient {
  readonly id: string; // '<provider>:<model>', for example 'openai:gpt-5-mini'; judge scores record it
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelReply>;
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ModelRequest {
  messages: readonly ModelMessage[];
  jsonSchema?: { name: string; schema: Record<string, unknown> }; // ask for JSON that matches, when the provider supports it
  temperature?: number;
  maxOutputTokens?: number;
}

export interface ModelReply {
  text: string;
  json?: unknown; // the parsed JSON, when the provider returned structured output
  model: string; // the model that answered, as the provider reports it
  usage?: TokenUsage;
}

export function fromFunction(id: string, generate: ModelClient['generate']): ModelClient;
```

- `@trialkit/model-openai`: `openaiModel({ client, model, id?, maxOutputTokensParam? })` calls Chat Completions through the app's `openai` client (v6 or v7). The `baseURL` of the client selects the server: OpenAI, Databricks Unity Gateway, OpenRouter, vLLM, Ollama or another OpenAI-compatible server. The default id is `openai:<model>`; name another server in its own id.
- `@trialkit/model-ai-sdk`: `aiSdkModel({ model, id? })` calls `generateText` of the Vercel AI SDK (`ai` 6 or 7). `model` is an AI SDK language model, or a model id string that the default provider of the AI SDK, the AI Gateway, serves. The id is optional. The default is `<provider>:<model id>`, where the provider is the part of the `provider` of the model before the first dot (`anthropic('claude-haiku-5.5')` gets `anthropic:claude-haiku-5.5`), and `gateway:<model>` for a string. Set `id` to name another route, for example `bedrock:<model>`. The adapter reaches every provider that the AI SDK supports, Anthropic and Amazon Bedrock included.
- Both adapters throw a `TypeError` when you create them with a `model` or an `id` that is empty or not a string.
- `fromFunction(id, generate)` wraps any other client, and makes a fake model in a test.
- Later (no milestone): the OpenAI Responses API in `model-openai`, and `@trialkit/model-anthropic`.
- Both adapters take the app's own SDK as a peer and describe it with a small local type (`OpenAIChatClient`, `AiSdkLanguageModel`). They add no retries and no streaming: the SDK owns transport retries. An SDK error (a timeout, a 429 or 5xx after the SDK's retries, an abort) is thrown, so the trial ends in `error`.
- With a `jsonSchema`, an adapter asks the provider for structured output and sets `json` when the reply text parses. When the text is not JSON, `json` stays unset and `text` keeps the raw reply: the judge decides what an unreadable reply means.
- Only judges and model-based scorers use the port. The subject calls the app's own client, so the eval tests the app's real call path.
- A reply's `usage` goes to the trial: a judge calls `ctx.addUsage`, so a reporter can add up the cost, and the token budget (`tokenBudget`, section 6) can stop a run.

**Databricks Unity Gateway.** A judge can call a governed model service, so judge calls get the gateway's permissions, rate limits, guardrails and usage tracking. The gateway speaks the OpenAI-compatible Chat Completions API. `@trialkit/model-openai` reaches it with an `openai` client whose `baseURL` is the gateway:

```ts
const client = new OpenAI({ apiKey: token, baseURL: `${host}/ai-gateway/mlflow/v1` });
const judgeModel = openaiModel({
  client,
  model: 'system.ai.claude-sonnet-4-5',
  id: 'databricks:system.ai.claude-sonnet-4-5',
  maxOutputTokensParam: 'max_tokens',
});
```

- There is no Databricks package: `@trialkit/model-databricks` and `trialkit-model-databricks` are dropped, because the gateway is OpenAI-compatible. The Python `trialkit-model-openai` (planned, no milestone) will cover it with a `base_url` client.
- The client id is `databricks:<model service>`, for example `databricks:system.ai.claude-sonnet-4-5`. A judge score records this id, so a change of the model service behind a judge shows in `compare`.
- Authentication comes from the app, which gives the token to the `openai` client. The adapter does not read `DATABRICKS_TOKEN` or a Databricks config file.
- Databricks documents `max_tokens` for this API, so the example sets `maxOutputTokensParam: 'max_tokens'`.
- The gateway's usage records (`system.ai_gateway.usage`) and the trial usage events are separate. A reporter can join them on the request time and the model service.
- CI runs this path against a fake `fetch` only. A call to a live workspace is a manual check (section 14).

## 10. Runner adapters

There is one adapter package for each runner (section 5): `@trialkit/vitest`, `@trialkit/jest` and `@trialkit/node-test`. `trialkit-pytest` is the Python twin (see Python and pytest below). An adapter does four things:

- It makes one test per case, named by the case id, so the runner's name filter and reports work. Turn the runner's own retries off: the policy owns the trials.
- It starts the run when the first test runs. Each test calls `run.runCase`, with the abort signal of the test where the runner has one, and maps the outcome:
  - `pass`: the test passes.
  - `fail`: the test throws, with the case reason and each trial's failing scores.
  - `error`: the test throws an infrastructure error with the reason, the subject's original stack and its `Caused by:` chain, so the code frame of the runner points at the subject's `throw`. An `error` case always fails its test: an infrastructure problem must not look like a pass or a skip.
  - `skip`: the test skips with the reason; `xfail`: it skips with `xfail: <reason>`.
  - `xpass`: the test passes, with a warning (the annotation of Vitest shows in its GitHub Actions reporter as `::warning`).
- It adds one last test per eval, `set checks`, when the eval has checks. The test fails when a check fails or errors, and skips when every check skipped. When it passes but some checks skipped, it adds a warning that lists them.
- It sends events to the configured reporters, not through runner hooks. One hook closes the run (`finish()`) and prints nothing. When a reporter threw, or when the run stopped early (`summary.stoppedBy` is set: the token budget kept a case from starting, so the cases that did not run were skipped, and no skipped test fails; or `filter` threw, and the test of that case failed), that hook fails, so the suite fails and CI notices the missing record or the missing cases; the tests keep their outcomes.

**Shared code.** `@trialkit/core/adapter` has `createSuite(definition, options)`, the part of an adapter that does not depend on the runner, so that each adapter only maps skip and warning to the calls of its runner. It validates when `evalSuite` is called, so a wrong option fails the test file at once, not the first test: the suite name, the options (`SuiteOptions`, the options of `startRun` except `signal`, and `name`), a dataset with no case, which has no test that could report the problem, and the case ids. A case id must be a non-empty string, it must be unique, and it must not be `set checks` when the eval has set checks, because the test names are the case ids and a runner renames or merges equal names. It starts the run when the first test runs and runs each case once, so a runner retry gets the first result. A case that runs after `set checks` fails with the message that says not to randomize the tests. It tells what each test does: `pass` with an optional warning, `skip` with a message, or a rejection (an `Error` for a failed case or set check, an infrastructure error for an `error` case), with the text that the adapters share: the failing scores, the stack, the `Caused by:` chain and the list of skipped checks. `close()` ends the run and fails the suite when a reporter threw or when the run stopped early (`summary.stoppedBy`: `tokenBudget`, `signal` or `error`); it does nothing when no test ran. An adapter for another runner calls `createSuite` and does not copy this. `create_suite` in `trialkit.core.adapter` is the Python twin, with the same validation.

**Options.** `evalSuite(definition, options?)` takes `SuiteOptions` from `@trialkit/core/adapter`, the one options type of all three adapters: the options of `StartRunOptions` that apply to a suite (`reporters`, `trialTimeoutMs`, `labels`, `partialChecks`, `tokenBudget`, `filter`) and `name`, the suite name (set it when one file runs the same eval once per model). There is no `signal`, because each test passes its own. There is no `concurrency`: the cases of a suite run one after another, and so do the suites of one file. For a wide model comparison, run the definition with `runEval` and `concurrency` instead (`examples/support-triage/scripts/run-evals.ts`), and gate CI on the production model in the runner. There are no runner options: the adapter turns the runner's timeouts off and, where the runner allows it, keeps the tests in order. A runner runs test files in separate workers or processes, so results files are per eval and per run, never shared (section 11).

```ts
// gate.eval.test.ts
import { evalSuite } from '@trialkit/vitest';
import { jsonlFile } from '@trialkit/core/node';
import { gateEval } from './gate.eval';

evalSuite(gateEval, { reporters: [jsonlFile({ dir: 'eval-results' })] });
```

**The runners compared.** The three adapters map the outcomes in the same way. The runners differ in these points:

| Topic                          | Vitest                                   | Jest                                                                         | node:test                                                                |
| ------------------------------ | ---------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Skip a test that runs          | `ctx.skip(note)`                         | Not possible: the test passes, and `console.info` prints the note            | `t.skip(note)`                                                           |
| Warning on a passing test      | `ctx.annotate(text, 'warning')`          | `console.warn` prints it                                                     | `t.diagnostic('warning: <text>')`                                        |
| Abort signal for `runCase`     | `ctx.signal`                             | None: a Jest test has no signal                                              | `t.signal`                                                               |
| Runner timeout of the tests    | `timeout: 0`                             | 2147483647 ms                                                                | 2147483647 ms                                                            |
| Order of the tests             | `concurrent: false` and `shuffle: false` | File order. Random order (`--randomize`) is not supported                    | `concurrency: false`. Random order (`--test-randomize`) is not supported |
| Runner retries                 | `retry: 0`                               | `jest.retryTimes` stays on: a retry of an eval test reports the first result | None                                                                     |
| Tests that a name filter drops | Reported as skipped                      | Reported as skipped                                                          | Not in the output                                                        |
| Error in the closing hook      | Fails the suite                          | Fails the test file                                                          | Fails the suite                                                          |

- **Random order is not supported in Jest and node:test.** `jest --randomize` and `node --test-randomize` shuffle the tests inside a suite, and neither runner can keep one suite in order. `set checks` ends the run, so it must run after the cases. When it runs first, each case that runs later fails with `<suite> > <case id> ran after "set checks"`, and the message tells you not to randomize the tests. Run eval files without random order. Vitest is safe: the adapter pins the order of the tests (`shuffle: false`).
- **Cancel.** Vitest and node:test give each test an abort signal, and the adapter passes it to `runCase`. When the runner cancels the test (Ctrl+C in Vitest, or the signal of a parent suite in node:test), the running trial ends in `error`, the `ctx.signal` of the subject aborts, and a model call that got it stops. The run still ends: the closing hook finishes it, and the reporters get a complete record. A Jest test has no signal. There, `trialTimeoutMs` is the one limit on a case. Fake timers stop it, so do not use them in an eval file.
- **Timeouts.** No runner timeout applies to the tests of an eval or to its closing hook. A case runs up to `attempts + errorRetries` trials, and a reporter may upload when it closes, so a default such as the 5 s `testTimeout` of Vitest or Jest would cut model calls. Vitest takes `timeout: 0`. Jest and node:test take 2147483647 ms, the longest timer that they accept: in Jest, `0` means the default, and in node:test, `--test-timeout` would apply. Core ends each trial after `trialTimeoutMs` (default 120 s), so what the adapter removes has a finite replacement. On Node.js 22.12, `--test-timeout` also ends a whole test file, which the adapter cannot change: for an eval file, set a large value or none.

**Contract suite.** One set of evals (`fixtures/contract/definitions.ts`) defines the suites that every adapter declares, and `fixtures/contract/expected.mjs` defines the outcomes that every adapter must report. The evals cover pass, fail, flaky, error (a failure with the stack and the cause), xfail, xpass, a case `skip`, `ctx.skip`, a trial timeout, passing, failing and partial set checks, `filter`, `partialChecks: 'fail'`, `labels`, a reporter that throws, a reporter that closes slowly, a case that outlasts the test timeout of the runner, and an invalid definition. They also cover three edges: an eval with no case (declaring its suite throws), a token budget that stops the run (the second case skips, and the suite fails when it closes), and a dataset, an output and a scorer result made of objects of another realm (`vm.runInNewContext`), which must count as plain JSON. Every JSON Lines line is validated against the event schema.

- Each runner has a harness (`fixtures/contract/<runner>/harness.mjs`): the command, the arguments of a name filter and of a shard, the extra runs of the runner, and a reporter that records what each test did. `scripts/contract.mjs` is the driver, and `node scripts/contract.mjs <runner or workspace>` runs a part of it. A new adapter adds a harness and a fixture workspace.
- There are six workspaces: Vitest 4.0.0, 5.0.0 and the latest 5.x; Jest 29 and Jest 30, each at its latest release (a pin to `jest@29.0.0` would pin only the thin `jest` package, and `@jest/core` and `jest-circus` would still resolve to 29.7.0); and node:test, on the Node.js that runs the script (CI: 22.12 and 26). The fixtures install the packages as copies (section 5).
- Each workspace runs the suite in these ways: all tests; a name filter for one case; a name filter for `set checks` (no case runs, so every check is partial); two shards, which together must report what one run reports; and the extra runs of its runner. Vitest runs shuffled, with concurrency and with runner retries on, and with `--pool=vmThreads`, where every object that comes from `fetch().json()` is of another realm. Jest runs with `jest.retryTimes(2)` and with `injectGlobals: false`. Vitest and node:test also have an abort run: the runner cancels a test whose subject waits, and the contract checks that the signal of the subject aborted with the test, not at the trial timeout, and that the run still ended with a valid record.
- `expected.mjs` has a capability table for the points where the runners differ, so that every other result stays shared. `runtimeSkip`: a running test can skip itself (Jest cannot, so a test that the tables show as skipped with a note passes there, and the note is a console line). `filteredTests`: a name filter reports the tests that it drops as skipped, or leaves them out (node:test). `suiteErrors`: the runner reports an error of the closing hook for the suite, or for the test file (Jest). `testOptions`: the harness can read the options that the adapter sets on each test (Vitest). `abort`: the runner gives each test an abort signal that the harness can make abort (Vitest and node:test).
- The configs of the runners set the test and hook timeouts to 100 ms, below the slow cases, so an adapter that leaves a runner timeout on fails. On Node.js 22.12, `--test-timeout` also ends a whole test file, so the contract passes that flag to node:test on Node.js 24 and later only.
- Random order is not a run: Jest and node:test do not support it, and the unit tests of the adapters cover the guard against it.

**Vitest 4 and 5.** Vitest 5 is the main target. Vitest 4 stays supported while the app ecosystem moves.

- One package, `@trialkit/vitest`, ESM only, with the peer ranges `vitest ^4.0.0 || ^5.0.0` and `@trialkit/core`. Vitest 6 gets support after the contract suite passes on it (section 5).
- The suite's options are `{ concurrent: false, shuffle: false, retry: 0, repeats: 0, timeout: 0 }`. Both majors accept them on `describe`, and the tests inherit them. Vitest 5 has no `sequential` option, but `concurrent: false` keeps the order in both, also under `--sequence.concurrent`. The closing hook has the timeout 0 too.
- Each test passes `ctx.signal` to `runCase`. Both majors have it, and the abort run of the contract suite checks at run time that it aborts when Vitest cancels the run. Vitest decides what it reports for the cancelled test.
- Import only from the `vitest` entry (`describe`, `test`, `afterAll`, and the test context's `skip`, `annotate` and `signal`, which have the same signatures in both majors). Do not import `@vitest/runner` (deprecated in Vitest 5), `@vitest/expect` (it no longer shares state with Vitest 5's `expect`), or `vitest/suite`, `vitest/runners` and `vitest/reporters` (removed in Vitest 5).
- Test names are `<suite name> > <case id>`. The suite name is the eval name unless you set `name`. `-t <case id>` selects a case in both majors. A pattern that spans the two segments differs: Vitest 4 joins them with a space, Vitest 5 with `' > '`. The docs show the single-segment form.
- Vitest 5 needs Node.js >= 22.12 and `vite` as a peer. The adapter adds neither: they are the app's runner setup. Vitest 4's floor is Node.js 20, but every trialkit package needs Node.js 22.12.
- When an API differs between the majors, detect the feature at runtime. Do not compare version strings, and do not fork the package. (None differed in behavior so far; only the option names above.)
- The package's declarations do not reference Vitest types; `verify-packages` checks it.
- CI: the contract suite runs in fixture workspaces at Vitest 4.0.0, 5.0.0 and the latest 5.x. Vitest 4.0.0 needs Vite below 7.2, and on Windows its forks pool sometimes failed to collect a file when files ran in parallel, so the contract config runs one file at a time.

**Python and pytest.** `trialkit-pytest` (section 5) is the adapter for pytest 8 and 9 (`pytest>=8,<10`). It does the four things above on top of `create_suite`, the Python twin of `createSuite`, which imports no test runner. The tests are in `python/pytest/tests`, and its README has a table of the differences from the other adapters.

- **Declare a suite.** `test_x = eval_suite(definition, reporters=[...], ...)` at the top level of a test module. `eval_suite` returns the test function, so that pytest collects it: one test for each case, in dataset order, with the case id as the test id (`test_x[refund-1]`), and a last test, `set checks`, when the eval has set checks. The options are keyword arguments with the names and the defaults of `SuiteOptions` in `snake_case` (`trial_timeout_ms`, `partial_checks`, `token_budget`). A wrong option, a dataset with no case and a bad case id raise when pytest collects the module, and the session then stops.
- **Outcomes.** `pass` passes. `fail` raises an `AssertionError`, and `error` an `InfrastructureError` with the Python traceback of the last trial error and its causes. `skip` calls `pytest.skip` with the case reason, and `xfail` skips with `xfail: <reason>` (it is not a pytest `xfail`: the mark is in the dataset, not on the test). `xpass` passes with a `pytest.PytestWarning`, which `-W error` turns into a failure. A test has no abort signal. Ctrl+C cancels the task of the running case, and the run then ends with `stoppedBy: 'signal'`.
- **Order: a collection hook.** `set checks` ends the run, so it must run after the cases. Other plugins reorder the tests: `--ff`, `--lf` and the plugins for a random order. The plugin of the package, `pytest_trialkit`, wraps `pytest_collection_modifyitems`: when the other implementations of the hook are done, it moves each `set checks` test to just after the last case of its suite. It moves no other test. It registers its wrapper in a `trylast` `pytest_configure`, so that the wrapper is the outer one: the `--ff` and `--lf` reorder of pytest runs in the part of a wrapper that follows every plain implementation, and a plain `trylast` hook would run before it. When cases are deselected, `set checks` still runs after the cases that remain. pytest is the one runner where the adapter can keep the order, so the guard against a case that runs after `set checks` stays only as a last defense.
- **A name filter.** `pytest -k <case id>` runs one case. A set check that covers a case which did not run is `skip` with the reason `partial: <k> of <n> cases ran` (or `fail` with `partial_checks="fail"`). A filter that drops every test of a suite starts no run.
- **Closing: a session hook.** `pytest_sessionfinish` ends each run that started, also after `-x`, `-k` or Ctrl+C, and also when no test ran its `set checks`: it runs the checks that no test ran, emits `RunCompleted` and closes the reporters. It has no timeout, because a reporter may upload when it closes. When a reporter raised, the run stopped early (`summary.stopped_by` is set) or a run could not close, it prints the lines in a `trialkit` section of the terminal summary and sets the exit status to 1 when it was 0. No test fails, and Ctrl+C keeps exit status 2.
- **The event loop.** An eval is asynchronous and a pytest test is not. Each suite has one `asyncio` loop (`asyncio.Runner`, Python 3.11 or later), and each test runs its coroutine on it. The loop closes in the session hook. The test function needs no `asyncio` plugin.
- **Retries.** A plugin that runs a test again (`pytest-rerunfailures`) gets the first result, so a retry never turns a failed case into a pass. The trial policy owns the repeats.
- **pytest-xdist.** Each worker is a session with its own run, and `jsonl_file(dir=...)` gives each run its own file. The `set checks` test of a worker sees only its cases, so its checks are partial: use `--dist loadfile` to keep one module in one worker. A worker cannot fail the session of the controller, so it passes its closing lines through `config.workeroutput`, and the controller prints them (`[gw0] <suite name>: reporter error: ...`) and fails.
- **The plugin is a top-level package.** pytest finds the modules of a plugin for assertion rewriting from the file list of its distribution. For a namespace package such as `trialkit/pytest/`, it strips the first path component and reads the name `pytest`, which is already imported, so a non-editable install warned on every run (`PytestAssertRewriteWarning: Module already imported so cannot be rewritten; pytest`). The distribution therefore has two modules, `trialkit.pytest` (the API) and `pytest_trialkit` (the plugin, entry point `trialkit` of the group `pytest11`; `module-name` in the `pyproject.toml` lists both). A test applies the rule of pytest to the file list of the distribution.
- **Tests.** pytester runs small test modules for each point above, and a test runs the README example and compares its output. Four tests need `pytest-xdist`, `pytest-rerunfailures` or `pytest-random-order`. The workspace dev group installs them, so `pnpm check` runs them.

**Run only what a change affects.** The runner selects. Component evals that import the production code make the selection work:

| Runner           | Selection by change                                                            |
| ---------------- | ------------------------------------------------------------------------------ |
| Vitest           | `vitest run --changed <base>`: files whose import graph reaches a changed file |
| Jest             | `jest --changedSince <base>` or `--findRelatedTests <files>`                   |
| Nx, Turborepo    | `nx affected`, `turbo run --filter=...[<base>]`: per project                   |
| node:test, Mocha | none built in; use the monorepo tool per project                               |

## 11. Events, results and backends

Each event has a run id, a timestamp and a schema version.

| Event          | Main fields                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| RunStarted     | eval name; dataset id, hash and size; library name and version; policy (all four fields); run labels |
| CaseStarted    | case id, tags                                                                                        |
| TrialStarted   | case id, attempt                                                                                     |
| TrialCompleted | outcome, scores, duration, usage, metrics, error (name, message, stack, cause), trace id             |
| Attachment     | case id, attempt, name, value (`null` for `undefined`)                                               |
| CaseCompleted  | outcome, reason, passes, failures, errors                                                            |
| CheckCompleted | check name, outcome, value, reason, data                                                             |
| RunCompleted   | summary: case and check counts, `ok`, duration, token `usage`, `stoppedBy`                           |

Order within a run: `RunStarted` is first and `RunCompleted` is last. A case that runs has `CaseStarted`, then for each trial `TrialStarted`, any `Attachment` events and `TrialCompleted`, then `CaseCompleted`. `CheckCompleted` events follow the last `CaseCompleted`. A trial whose subject calls `ctx.skip` has no `TrialCompleted`; the tokens that it used count in `RunCompleted.summary.usage`. A case that is skipped before it runs (a `skip` mark, `filter`, an aborted run or case, the token budget) has only `CaseCompleted`. A case whose `filter` threw has no event. Events of different cases interleave when `concurrency > 1`. The values that the subject records with `ctx.metric` are in `TrialCompleted.metrics`. `RunCompleted.summary.stoppedBy` is `tokenBudget`, `signal` or `error` when the token budget, the run signal or a callback that threw (`filter`) kept a case or a trial from starting. The first cause wins.

- A reporter has `onEvent(event)` and an optional `close()`, which each run calls once after its last event (a reporter that several runs share gets one call per run). Each reporter gets events in order, but the run does not wait for a slow reporter. A reporter that throws is recorded once in `RunResult.reporterErrors`, gets no more events from that run, and is still closed. Its error never changes an outcome.
- Built in: a console summary and JSON Lines (the canonical record). The console reporter and `jsonlFile` keep state per run, so one reporter can serve several runs. `jsonl(sink)` sends all events to one sink and calls `sink.close()` once per run: give each run its own `jsonl(sink)`, or a sink whose `close()` is safe to call twice. JUnit XML, OpenTelemetry and MLflow have their own packages (below).
- `jsonl(sink)` in core writes to any sink with `write(line)` and an optional `close()`, so it works in every runtime. `jsonlFile` in `@trialkit/core/node` writes files:
  - `jsonlFile({ dir })`, the default form, creates the directory and writes `<dir>/<slug>.<run id>.jsonl`. The slug is the eval name, with each run of characters other than letters and digits (of any script), `_`, `.` and `-` replaced by `-`. The run id is unique, so two evals, two workers or two runs never write one file.
  - `jsonlFile({ path })` opens the file for exclusive creation. If the file exists, the reporter fails at the start, and the message tells you to delete the file or use `dir`. Lines from two writers never interleave.
  - File reporters share `RunFileOptions` (`{ dir }` or `{ path }`) from `@trialkit/core/node`. The same subpath has `runFileOpener(options, reporter, extension)`. It validates the options once, when the reporter is created, and returns the function that makes the directory and the file name for one run and refuses an existing file, so `jsonlFile` and `junitFile` follow one set of rules. A key whose value is `undefined` counts as not given, so `{ dir, path: undefined }` is `{ dir }`.
  - The Python twin, `jsonl_file(dir=...)` and `jsonl_file(path=...)` in `trialkit.core`, uses the same file names, the same slug rule and the same refusal of an existing file, so pytest-xdist workers also write separate files. `console_reporter()` is the console twin.
- `readRuns(paths, { check? })` in `@trialkit/core/node` is the one reader of JSON Lines files. `paths` are files and directories (a directory gives its `.jsonl` files, at any depth). The reader yields one `{ file, runs, problems }` for each file, in path order, and it reads one file at a time, so a long history does not sit in memory. A run is `{ runId, events, complete }`, and `complete` says that the run has its `RunCompleted` event. The reader leaves out `Attachment` events, because they can be large. It also leaves out, with the reason and the line in `problems`: a line that is not valid JSON (the last line of a file gets the hint that the writer may have stopped there), a line that is not an event of this schema version, an event that lacks a field that the schema requires (`RunStarted has no policy, labels`; it checks the top-level fields and `time`, not their values), an event after `RunCompleted` (a file that holds its run twice), a run that does not start with `RunStarted`, and a run that an earlier file already has. `check(event)` lets a consumer reject an event for its own reasons. A path that does not exist makes the iteration throw. A consumer decides what a problem means: `trialkit report` and `trialkit compare` warn and go on, and `uploadJsonl` skips the whole file.
- `read_runs(paths)` in `trialkit.core` is the Python twin of `readRuns`: for one file, it gives the same runs and the same problems, with the same reasons. It is a plain iterator and has no `check` option, because no Python package needs one. `trialkit-report-mlflow` uses it. A run that `jsonl_file` wrote is read by `readRuns`, `trialkit report` and `trialkit compare` (`spec/fixtures/python-run.jsonl`, section 13), so one history can hold runs from both languages.
- Reporters in their own packages (built): JUnit XML, OpenTelemetry and MLflow (below). Datadog takes OpenTelemetry traces, and JUnit XML feeds CI test reports, so a Datadog and an Allure reporter are later, if users ask for them. Uploaders for Braintrust and LangSmith that read a finished JSON Lines file are planned with no milestone.
- JUnit XML: `junitFile(options)` in `@trialkit/report-junit` takes the `RunFileOptions` of `jsonlFile`. It writes one file per run when the run completes: one `<testsuite>` per run, and one `<testcase>` for each case (class name: the eval name; name: the case id) and for each set check (`set checks > <check name>`). `pass` has no child element. `fail` has `<failure>` and `error` has `<error>`, each with the reason, and the text lists each failing score and each error of the trials that did not pass. `skip` has `<skipped>`, and `xfail` has `<skipped message="known failure: …">`. `xpass` passes, with a `<system-out>` note that says to remove the mark. `<properties>` holds the dataset hash and the labels. A set check has no time, because its events have no duration. Characters that XML 1.0 forbids are removed.
- OpenTelemetry: `otelReporter({ tracer? })` in `@trialkit/report-otel` (peer `@opentelemetry/api`) writes one span per run, per case and per trial, with the times of the events. It uses the tracer of the app's own provider (default: `trace.getTracer('@trialkit/report-otel')`) and never registers a provider. A trial span has the outcome, the value and the pass flag of each score, the token counts, and `trialkit.subject_trace_id`, the `ctx.traceId` of the subject, so a backend trace links to its result. A trial or a case that ended in `error` has the span status ERROR. The run span has `trialkit.stopped_by` (`tokenBudget`, `signal` or `error`) when the run stopped early. Each set check is an event on the run span.
- `trialkit compare <base> <head>` (`@trialkit/cli`) takes two JSON Lines files or two directories of them, read with `readRuns`.
  - It pairs the runs by eval name and by the values of the labels in `--by` (default `model`; a run without the label has the value `-`). The runs of one eval with the same values are a series. A matrix eval (one run per model) therefore never compares a run of one model with a run of another. `--by=` pairs by eval name only. For each series that both sides have, it takes the latest completed run of each side (by start time).
  - A series that cannot be compared is listed under not compared, with the reason: a side has no run of it, a side has no completed run of it, or the two runs have no case in common (for example after a rename of the cases). It does not make the command fail by itself. When nothing was compared, the command exits with 1, so a rename of an eval or a change of its model does not pass unseen.
  - It compares the cases that both runs have, and it lists the cases that only one run has, so a new case does not change the rates. It shows the cases that changed outcome: a `regression` (`pass` to `fail` or `error`), an `improvement` (`fail` or `error` to `pass`), or another `change`.
  - The case pass rate and the trial pass rate of both runs, over all cases and per tag, count only the cases that passed or failed in both runs (`passRates`, section 7), so base and head count the same cases and a case that errored or was skipped in one run does not change a rate. The output lists the cases that the rates leave out. It shows the change (head minus base) and its 95% interval (`rateDifference`, Newcombe's method).
  - It lists what differs between the two runs: the dataset hash, the trial policy, the version of each scorer, the template, the prompt hash and the model of each judge (`data.judge`, section 8), and the labels. Each difference except a label gets a warning that the runs may not compare. The command still computes the comparison.
  - An eval regressed when a case went from `pass` to `fail` or `error`, when the whole 95% interval of the change of its trial pass rate is below 0, or when the head run stopped early (`stoppedBy` in its `RunCompleted`: the cases that did not run cannot show a regression, and a run that did not run everything is not a pass). A base run that stopped early is not a regression. A tag, an improvement or a series that one side lacks is never a regression.
  - Output: text, markdown (for a pull request comment) or JSON. Exit codes: 0 when the comparison is written. 1 for a regression with `--fail-on-regression`; when nothing was compared; when a side has no completed run; or on an error. 2 for invalid arguments. The command writes its output before it exits with 1 for a regression or for nothing compared, so a later CI step can still post it. In code, `compareRuns(base, head, { by })` and `renderComparison(comparison, 'text' | 'markdown')` do the same, and `renderReport(summary, 'html' | 'markdown')` renders a report.
- A backend owns history (Allure history, Datadog series). The JSON Lines file can rebuild any of them.

**History without a backend.** The JSON Lines files are the history; keeping them is enough.

- Each run writes one file (`jsonlFile({ dir })`). Keep the files in a Git branch, a bucket or CI artifacts. `.github/workflows/evals.yml` (manual only, because it calls real models) uses an `eval-history` branch: run the eval, commit the new files, build the report from the whole branch.
- Label each run so the report can group it. Convention: `model` (`<provider>:<model>`), `prompt` (`<id>@<version>+<hash of the text>`, so an edit without a version bump still shows), `commit`, `branch`, `env`. Labels are free-form; the report groups by any of them.
- `trialkit report <paths...> --by model,prompt` (`@trialkit/cli`) builds one self-contained HTML file per history, or markdown for a job summary or PR comment, or JSON. Per eval and series it shows the trial pass rate of each run over time with 95% intervals (the trials of the cases that passed or failed, as in `passRates`), a histogram of per-case pass rates (consistency), a histogram of score values per scorer, the latest run, flips since the previous run, and incomplete runs. Runs whose dataset hash or trial policy differ from the previous run are marked as not comparable. `--mark prompt` (the default when `prompt` is not a series key) marks where a label changes inside a series: `--by model` then shows how each model does as the prompt changes.
- Compare runs with the same `attempts` and `earlyStop: false`; otherwise the trial counts differ by case and the rates do not compare. `trialkit report` marks a run whose trial policy differs from the previous run, and `trialkit compare` warns about it.

**MLflow (open-source and Databricks).** `@trialkit/report-mlflow` is a reporter (`mlflowReporter`) and also an uploader for finished JSON Lines files (`uploadJsonl`, in the `@trialkit/report-mlflow/node` subpath). Both use one mapping, so a run from a file gives the same MLflow run as a live run.

- It uses the MLflow REST API over fetch (TypeScript) or the standard library (Python). It does not depend on `@mlflow/core` or `mlflow`, because those bring OpenTelemetry SDKs, `@databricks/sdk-experimental` pinned exactly, and a global tracer provider (section 2).
- The same code works with an open-source tracking server and with Databricks-managed MLflow. The app gives the host, the authentication (a token, or a function that returns one, for a token that expires) and the experiment (an id, or a name: the reporter creates the experiment when none has the name). Each request has a time limit, `requestTimeoutMs` (default 30000), because the closing hook of a runner has no time limit and a silent server would hang the end of every run; the limit covers the reply body too. The `fetch` option adds retries or a proxy, and it gets the signal that the time limit aborts. The reporter checks its options when you create it.
- Mapping, as built:
  - Run: one MLflow run for each run (`POST /api/2.0/mlflow/runs/create`, then `runs/update` with `FINISHED`). Tags: eval name, run id, dataset hash, each label (`trialkit.label.<key>`), and, when the run ends, `trialkit.ok` and `trialkit.stopped_by` (only when the run stopped early). Params: dataset id, the policy, the library name and version, and for each judge its template, prompt hash and model (from `data.judge`).
  - Metrics (`POST /api/2.0/mlflow/runs/log-batch`, when the run completes): the counts of cases and of set checks per outcome, the tokens, and the pass rate of the cases and of the trials with their Wilson low and high bounds, over all cases and per case tag. A rate counts as `rate()` does: `error`, `skip`, `xfail` and `xpass` cases are left out, and a rate over nothing is not logged. The reporter splits a batch to stay inside the limits of MLflow.
  - Keys: MLflow rejects some characters in the key of a metric, a param or a tag, refuses a key of more than 250 characters, and the real server refuses a batch that has one param key twice. One bad key fails a whole batch. In each part of a key that comes from you (a label, a tag, a scorer name), any character other than a letter, a digit, `_`, `-`, `.` or a space becomes `_`, and the part is shortened when the key would be longer than 250 characters. When two names give the same safe key (two scorers `helpful/v1` and `helpful:v1`), the first keeps it, and the others get `_` and 8 hexadecimal digits of a hash of the original name, so the same name gives the same key in every run. The fake server enforces these rules.
  - Assessments go last, after the run is `FINISHED`. When the subject is traced with MLflow tracing and puts the trace id on the trial context (`ctx.traceId`), each score of the trial becomes a feedback assessment on that trace (`POST /api/3.0/mlflow/traces/{trace_id}/assessments`). Source type `CODE` for a deterministic scorer, and `LLM_JUDGE` for a judge (a score whose `data.judge` is an object); the source id is `<scorer name>@<version>`. The value is the score value, and the rationale is the reason. A trial in `error` has no scores: it gets one assessment, `trialkit_error`, that holds the error and no value. The assessment name is the scorer name as it is: MLflow has no rule against a dot (its client and its server check only that a name is there), so the reporter has no such rule either.
  - The run is complete without its assessments, and tracing exporters work in the background, so the traces of the app have the whole run to arrive. An assessment that fails (for example, for a trace that the server does not know) leaves the run `FINISHED` with all its metrics. The reporter sends the other assessments anyway, and at the end it throws one reporter error: `N of M assessments were not sent`, with an `AggregateError` as its `cause`. When there is no answer at all (the server is not reachable, or the request timed out), it stops after the first such failure, so a dead server cannot cost the time limit for each assessment, and the error counts the assessments that it did not try as not sent. The app flushes its tracing before the subject returns, or uploads the JSON Lines file after the run.
  - A trial without a trace id still counts in the run metrics; it gets no assessment. Any other error before the run is complete marks the MLflow run `FAILED`.
- The reporter never starts traces and never registers a tracer provider. The app's MLflow tracing setup creates the traces, and the subject puts the trace id on the trial context.
- The Python reporter, `mlflow_reporter(host=..., experiment_name=...)` and `upload_jsonl(paths, ...)` in `trialkit-report-mlflow`, sends the same requests. Nine files in `spec/fixtures/mlflow/` pin this: each has the events of one run and the requests that the reporter must send, in order (`method`, `path`, the decoded `query` and the JSON `body`), with `{{mlflowRunId}}` and `{{experimentId}}` for the ids that the fake server hands out. They cover passing, traced, error, budget-stopped, mixed-outcome and sparse runs, odd and long names, many labels, and a created experiment. The TypeScript test (`packages/report-mlflow/test/parity.test.ts`) and the Python test (`python/report-mlflow/tests/test_fixtures.py`) give the events to their reporter, with a fake server that refuses what MLflow refuses, and compare the requests (a metric value to 1e-12). The Python package has no dependency except `trialkit-core`. It sends each request from a worker thread, so a slow server never blocks the event loop, and it takes a `transport` function where the TypeScript package takes `fetch`: the hook for retries, a proxy or a client certificate. Two small differences: a cut of a key or of a stack never splits a character outside the basic plane, and the `cause` of the error for assessments that were not sent is an `ExceptionGroup`.
- `uploadJsonl(paths, options)` reads the files with `readRuns` and sends the complete runs. It returns the runs that it sent, and the files and runs that it skipped, each with the reason. It skips a whole file that has a line that the reader cannot use, because a run could miss that line, and a run that has no `RunCompleted` event. A path that does not exist, a wrong option and a failed request reject.
- Not built (later, with no milestone, section 14): the JSON Lines file as a run artifact (the artifact APIs differ between backends, and the file stays the canonical record); the expected value of a case as an expectation assessment (the events do not carry `expected`); assessments on traces that Databricks stores in a Unity Catalog schema (their ids start with `trace:/`, and MLflow uses another endpoint for them). The reporter does not retry: the `fetch` option is the hook.
- Open: a file that you upload twice makes two MLflow runs (section 15).
- CI tests the reporters and the uploaders against in-memory fakes of the REST API that refuse what the real server refuses. The tests of the default Python transport also send real HTTP requests to a fake server in the same process. The TypeScript reporter and uploader ran once, by hand, against an open-source MLflow 3.17.2 server with real traces, during development. Nobody has run the TypeScript ones against Databricks, and nobody has run the Python ones against any real server (section 14). A person has not yet repeated the open-source check as a release step.

## 12. Guidance: unit tests, component evals and black-box evals

The practical guide, with code, is [guide.md](guide.md). Migration notes from promptfoo and from a hand-written judge are in [migrating.md](migrating.md). This section keeps the rules that shape the design.

**Three levels.** Each level answers one question, and each has its own cost and model use.

- **Unit test:** does the code around a model call handle each reply correctly? The model is mocked. It runs on every PR.
- **Component eval:** does this prompt and model give the right output for these inputs? It calls one step of the production code, with a real model, in the app's own test runner.
- **Black-box eval:** do users get correct results, end to end? It calls the public interface of the product in a test environment.

**Rules that stay design-level**

- The runner selects what to run (section 10). Evals import the production code, so the runner's change selection finds them. A test-only route, or a debug field in a production response, to reach a step is wrong: import the step.
- A subject throws only for infrastructure problems. A wrong answer is a return value that a scorer fails. An infrastructure error is `error`, never a quality failure (section 7).
- Deterministic scorers first. A judge is for free text only, and a judge with no calibration result is advisory (section 8). The judge has no response cache, so repeated trials also measure its variance.
- One trial per case is not a gate for a nondeterministic subject. A majority verdict per case is a smoke signal, not a measurement. To compare two versions, run a fixed number of trials and compare the rates with intervals (section 7).
- Set a threshold from the low bound of a baseline, not from the rate of one run (section 7).
- Label the provenance of each case (held-out, or quoted in the prompt as an example) and report the held-out rate on its own.
- Compare only runs that have the same dataset, trial policy, scorer versions and judge (template, prompt hash and model). `trialkit compare` warns when they differ (section 11).
- Set checks and reporting are not hooks (sections 7 and 10).
- When a setup step of a black-box eval fails (ingest, upload, login), skip its cases with the reason and fail the run. Do not report a page of quality failures.
- Black-box evals do not change state that other users share. A case that must change it restores it in a teardown that also runs when the run is cancelled.

**CI**

- Unit tests: every PR, required.
- Component evals: PRs that change their import graph. Start them as an optional check, and make them required when their rates are stable over several runs (use the baseline's low bound as the threshold).
- Black-box evals: on a schedule and on demand. Post the report link. Do not gate PRs on a shared environment.
- Give the model key only to the jobs that run evals. Set a budget per run (`tokenBudget`, section 6).
- Required CI calls no model and no other paid API. Mock at the HTTP boundary (a fake `fetch` given to the app's real SDK client), so the app's request builder, SDK and parser still run. To run the whole eval in CI, record the real HTTP replies once and replay them (`examples/support-triage/evals/cassette.ts`); label replayed runs (`model=replay:<model>`) so they never mix with real runs. Real-model runs happen only on demand or in a separate, opt-in job.

## 13. Testing the library

- Core: unit tests with fake subjects and fake model clients.
- Types: core, scorers and judge have a test (`test/infer.test.ts`) that uses the API inside `defineEval` without generic arguments. `tsc` checks the tests, so a change that breaks inference fails the build.
- Exhaustive tests, which enumerate every case instead of drawing random inputs:
  - With early stop, the verdict is always the same as with all attempts (every pass and fail sequence up to 5 attempts, for each verdict rule).
  - The Wilson interval always contains the observed rate, and it narrows as n grows (every n up to 200).
  - An `error` trial never turns into a `fail`: removing the `error` steps from a script changes the case outcome only to or from `error`.
- Judges: tests use fake model clients, and they include unreadable replies. A test fails when the templates in `@trialkit/judge` differ from the files in `spec/judge-templates/`.
- Model adapters: tests run the real SDK, and they never use the network. `model-openai` runs the real `openai` 6 and 7 clients on a fake `fetch`. `model-ai-sdk` runs `ai` 6 and 7 with the AI SDK's mock language models.
- Runner adapters: the contract suite (section 10), in six fixture workspaces: Vitest 4.0.0, 5.0.0 and the latest 5.x, Jest 29 and 30, and node:test. Each workspace runs all tests, a case-id filter, a filter that selects only `set checks`, two shards, and the extra runs of its runner (shuffled, runner retries, no globals, abort, Vitest `vmThreads`). The contract fails if a set check passes or fails over a subset of cases, if an adapter leaves a runner timeout on, if an eval with no case does not throw when its suite is declared, if a run that the token budget stopped does not fail its suite, and if an object of another realm does not count as plain JSON. Each adapter also has unit tests against a fake runner, for what the contract cannot drive.
- Shared code: `@trialkit/core/adapter` has unit tests of its own (`createSuite`: the validation, the one run of each test, the guard against random order, and the failure of `close()` for a reporter error and for `stoppedBy`). The tests of `readRuns` write files with `jsonlFile` and damage them (a cut-off last line, a byte order mark, Windows line ends, a run in two files, an unknown schema version, an unreadable file, an event without a required field), and check each problem. A test compares the table of required fields with the event schema. Tests of core and the CLI run values of another realm (`vm.runInNewContext`) through `isPlainObject`, `errorMessage`, the run labels and the error path of the CLI.
- Python parity: the contract is in `spec/`, and the tests of both languages read it.
  - `spec/fixtures/scenarios/` has 15 scripted runs. A case in a scenario carries a `script`, one step for each trial (`pass`, `fail`, `error` or `skip`, with optional token usage). A file also has a policy, options, set checks and the expected result: the outcome, reason and counts of each case, the result of each check, the summary (with `stoppedBy` and `usage`), the dataset hash and the order of the events. `packages/core/test/scenarios.test.ts` and `python/core/tests/test_scenarios.py` run every file, so a behavior that one core has and the other lacks fails a test. The expected values came from the TypeScript runner, once, and were checked by hand. A behavior that the harness cannot script, such as a throwing `filter`, has a test in each language.
  - The dataset hash, canonical JSON, the numbers, the Wilson interval and the rate difference have their own fixtures (`dataset-hash.json` has six cases, three of them for the rules that leave out an absent field).
  - Every event of every Python test is validated against `spec/schemas/events.schema.json`, with a small validator for the part of JSON Schema that the schema uses; the validator raises on a keyword that it does not know. `spec/fixtures/python-run.jsonl` is a run that `jsonl_file` wrote. The TypeScript test reads it with `readRuns` and checks each line against the schema, and a Python test reads it with `read_runs`, writes it again and compares, apart from the run id, the times, the durations and the stack traces.
  - `python/core/tests/test_adapter.py` mirrors the tests of `createSuite`, and `test_read.py` mirrors those of `readRuns` (plus cases made from real runs).
  - `trialkit-pytest` has pytester tests (section 10). `trialkit-report-mlflow` has the nine request fixtures (section 11), tests ported from the TypeScript ones, and tests of its default transport against an HTTP server in the same process.
  - A behavior that only one language's core has is a bug of the other: a pitfall in `AGENTS.md` records it. Pin the behavior in a scenario, or in a test in both languages.
- Packaging: the root entry of core and its `/node`, `/util` and `/adapter` subpaths load and pass a smoke test through `import` and through `require`, and in Node.js, Bun and Deno.
- Reporters: tests run a scripted eval into the reporter and check what it writes: the JSON Lines file, the JUnit XML, and the OpenTelemetry spans (through an in-memory exporter). Every JSON Lines line is validated against the event schema. The MLflow reporter and uploader run against an in-memory fake of the MLflow REST API. The fake refuses what the real server refuses (the limits of `log-batch`, the characters and the length of a key, a param that changes, a param key twice in one batch, a trace that does not exist), so a request that the real server would refuse fails in a test. A person checks a real server by hand (section 14).
- Dogfood: `examples/support-triage` has unit tests, a component eval with deterministic scorers and a rubric judge, a calibration of that judge against human labels, and a black-box eval that calls the example's HTTP service. CI runs all of them with a fake backend and recorded replies: the service runs in the test process, and its model calls replay the recordings of the component eval. `scripts/changed-check.mjs` asserts which test files `vitest run --changed` selects there (section 5). `docs/guide.md` shows each level with code that type-checks against the example.
- No library or CI test calls a model or another paid API.

## 14. Plan

Status: M1 and M2 are done. M3 is done except two real-model checks that need credentials we do not have: the rubric judge on the labeled summaries of `examples/support-triage` through OpenAI directly and through Databricks Unity Gateway. The same check ran through OpenRouter with `anthropic/claude-haiku-5.5` as the judge: agreement 13 of 14 (0.929), kappa 0.857; CI replays that recording. CI checks the rest of M3 on fake backends and recorded replies. M4 is done except the person-run check of the MLflow reporter and the uploader against an open-source MLflow server and against Databricks. CI tests them against an in-memory fake of the REST API that refuses what the real server refuses. During development, they ran once by hand against an open-source MLflow 3.17.2 server, with real traces: the server took the run, its tags, params and metrics, and the assessments. That check was not the planned person-run check. Nobody has run them against Databricks: that needs a workspace and a token. M5 is done except the same person-run check for the Python reporter and uploader. `trialkit-core`, `trialkit-pytest` and `trialkit-report-mlflow` pass the shared files in `spec/` (15 scenarios, the dataset hash, a sample run that `jsonl_file` wrote, and nine MLflow request fixtures that both languages replay against a fake server), and `trialkit compare` reads a Python run. Nobody has run the Python reporter against a real MLflow server or Databricks: CI uses an in-memory fake, and the tests of its default transport send real HTTP requests to a fake server in the same process. M6 is done except the real-model runs of the example, which a person starts. Its unit, component and black-box levels run in CI on recorded replies, `docs/guide.md` and `docs/migrating.md` are written, and `pnpm check:changed` asserts which files `vitest run --changed` selects there. The black-box eval ran once, by hand, against a local service that replayed a recording (`TRIAGE_URL`). Nobody has run it against a real environment or on real models. What remains for a person, then: the OpenAI and Unity Gateway checks of the judge (M3), the real MLflow server and Databricks checks for both reporters (M4 and M5), and the example on real models (M6).

| Milestone                                      | State                                                                                                       | Deliverables                                                                                                                                                                                                                                                                                                                                                                  | Done when                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1 Core                                        | Done                                                                                                        | Types, `runEval`, `startRun`, policies, outcomes, early stop, set checks with partial-run handling, branded infrastructure errors, Wilson interval and `rateDifference`, canonical JSON and the dataset hash, console and `jsonl(sink)` reporters, `jsonlFile` in `@trialkit/core/node`; ESM and CommonJS builds; the event JSON Schema in `spec/`; the dependency gate in CI | A component eval with deterministic scorers runs without a test framework through `import` and through `require`, the policy and statistics tests pass, and the dependency gate passes                                                                                                                                                                                  |
| M2 Vitest adapter                              | Done                                                                                                        | `@trialkit/vitest` for Vitest 4 and 5; the contract suite with filtered, sharded and shuffled runs; fixture workspaces per Vitest major                                                                                                                                                                                                                                       | The contract suite passes on the lowest 4.x, the lowest 5.x and the latest 5.x                                                                                                                                                                                                                                                                                          |
| M3 Scorers and judges                          | Done, except the OpenAI and Unity Gateway checks (see the status line)                                      | Deterministic scorers; the model port and `fromFunction`; the OpenAI adapter (also for Databricks Unity Gateway, through a `baseURL` client) and the AI SDK adapter; rubric and classifier judges with versioned templates in `spec/judge-templates/`; strict parsing; `calibrate`; `fromStream` with the `firstChunkMs` metric; the token budget                             | A rubric judge with a known template agrees with human labels on a labeled set, measured with `calibrate`. CI checks this on recorded replies behind a fake HTTP backend; a person checks it once through OpenAI and once through Unity Gateway.                                                                                                                        |
| M4 MLflow, more runners and reporters, compare | Done, except the person-run checks of a real MLflow server (see the status line)                            | The MLflow reporter and uploader (open-source and Databricks); Jest and node:test adapters; JUnit and OpenTelemetry reporters; `trialkit compare`. Also: `@trialkit/core/adapter` (the runner-independent part of an adapter) and `readRuns` (one reader of JSON Lines files)                                                                                                 | A scripted eval run creates an MLflow run with metrics and an assessment on each traced trial, against a fake MLflow REST API in the tests (a person checks an open-source server and Databricks); the contract suite passes under each adapter; two runs give a compare report with the flips and the rate intervals                                                   |
| M5 Python core, pytest and MLflow              | Done, except the person-run check of the Python MLflow reporter against a real server (see the status line) | `trialkit-core` (the types, runner, events, reporters, `read_runs` and the shared adapter code, on top of the hashing and statistics), `trialkit-pytest` (with its plugin `pytest_trialkit`) and `trialkit-report-mlflow`, against the shared `spec/`                                                                                                                         | The Python implementation passes the shared fixtures (the scenarios, the dataset hash, the sample run and the MLflow request fixtures), its JSON Lines output is accepted by `trialkit compare`, and the MLflow mapping writes the same requests as the TypeScript one against the same fake MLflow REST API (a person checks an open-source server and Databricks)     |
| M6 Docs                                        | Done, except the real-model runs of the example (see the status line)                                       | `docs/guide.md` (section 12 as a guide); one example per level (`examples/support-triage`: unit tests, a component eval and a black-box eval); migration notes from promptfoo and from a hand-written judge (`docs/migrating.md`); `scripts/changed-check.mjs`                                                                                                                | The example repo runs each level in CI on recorded replies or a fake backend, as the guide says; real-model runs are manual or scheduled jobs outside required CI. A CI check asserts which files `vitest run --changed` selects there for a prompt change, a dataset change and a test-only change (it also asserts a service change, a recording and a config change) |

**Later (no milestone)**

- Transport retries recorded on `TrialCompleted` (sections 6 and 7).
- `@trialkit/model-anthropic`, and the OpenAI Responses API in `@trialkit/model-openai` (section 9).
- Python `trialkit-scorers`, `trialkit-judge`, `trialkit-model-openai`, other `trialkit-model-*` and other `trialkit-report-*` (section 5).
- Uploaders for Braintrust and LangSmith (section 11).
- A judge template that matches promptfoo's llm-rubric (sections 8 and 15).
- `@trialkit/report-allure` and `@trialkit/report-datadog`, if users ask: JUnit XML and OpenTelemetry cover CI reports and Datadog traces (section 11).
- MLflow: the JSON Lines file as a run artifact, an expectation assessment for the expected value of a case (it needs `expected` on an event), and assessments on traces that Databricks stores in a Unity Catalog schema (section 11).

## 15. Open questions

- The npm scope `@trialkit`: register the org before the first publish.
- Multi-turn conversations and agent tool-call sequences: a case type and scorers in core, or a plugin?
- Datasets from files (JSON Lines, CSV): in core or in a separate package?
- MLflow evaluation datasets (Unity Catalog tables on Databricks) as a case source: in `report-mlflow`, or a separate `dataset-mlflow` package?
- Idempotent upload to MLflow: `uploadJsonl` does not check whether MLflow already has the run, so a file that you send twice makes two MLflow runs, and an upload that stops half way leaves the runs that it sent. Every MLflow run has the tag `trialkit.run_id`, so the uploader could find it with `runs/search` and skip it. That costs one request for each run, and it needs the permission to search runs. Does the uploader do it always, behind an option, or never?
- Python runner adapters after pytest: none, or unittest?
- The license terms for templates that copy another tool's prompt.

**Decided** (each decision is recorded where it applies)

- Set checks work over case outcomes by default (`over: 'cases'`); `over: 'trials'` opts in (section 7).
- Databricks Unity Gateway is OpenAI-compatible, so `@trialkit/model-openai` with a `baseURL` client covers it. There is no `@trialkit/model-databricks` and no `trialkit-model-databricks` (sections 5 and 9).
- Transport retries on `TrialCompleted` are not in M3. They are later work with no milestone (sections 6, 7 and 14).
- "Done when" rows follow the rule that required CI calls no paid API: CI checks on recorded replies or a fake backend, and a person runs the real-model check (sections 12 and 14).
- `@trialkit/report-allure` and `@trialkit/report-datadog` are later, if users ask. JUnit XML and OpenTelemetry cover CI reports and Datadog traces (sections 11 and 14).
- Random test order is not supported in Jest and node:test. `set checks` ends the run, so it runs last, and a case that runs after it fails with a message that says so. Vitest pins the order with `shuffle: false` (section 10).
- The MLflow reporter is tested in CI against a fake of the REST API that enforces the limits of the real server, and a person checks a real server (sections 11 and 14).
- `stoppedBy` has a third value, `error`: a callback (`filter`) threw, so a case did not run. It is an additive enum value, so `SCHEMA_VERSION` stays 1 (sections 6 and 11).
- The pytest plugin is a top-level package, `pytest_trialkit`, and not a module of the namespace package `trialkit.pytest`: pytest would read the name `pytest` for that layout and warn on every run of a non-editable install (section 10).
- Both cores behave in one way, and `spec/fixtures/scenarios/` pins it. A behavior that only one core has is a bug (sections 6 and 13).
- The Python adapter closes the runs with a hook at the end of the session, and it reports a problem as a section of the terminal summary and exit status 1. No test fails for it (section 10).
