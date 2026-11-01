# Neutral eval library: design and plan

- Status: draft, 2026-10-31.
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
| Subject     | The thing under test: `(input, ctx) => Promise<Output>`                                                                                      |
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
TypeScript (packages/)
@trialkit/core             (built)                  no dependencies: types, runEval, startRun, policies, outcomes, stats, set checks, events, the model port, fromStream
@trialkit/scorers          (built)                  peer core: exact, regex, includes, numeric tolerance, set match, edit distance, a schema check that takes the app's validator (any Standard Schema v1 library)
@trialkit/judge            (built)                  peer core: rubric and classifier judges, versioned templates, calibration
@trialkit/model-openai     (built)                  peer openai ^6.0.0 || ^7.0.0: OpenAI, Databricks Unity Gateway, OpenRouter, vLLM and any other OpenAI-compatible server
@trialkit/model-anthropic  (planned, no milestone)  peer @anthropic-ai/sdk
@trialkit/model-ai-sdk     (built)                  peer ai ^6.0.0 || ^7.0.0 (every provider that the Vercel AI SDK supports)
@trialkit/vitest           (built)                  peer vitest ^4.0.0 || ^5.0.0 (first runner adapter)
@trialkit/jest             (planned, M4)            peer jest
@trialkit/node-test        (planned, M4)            no peer (node:test)
@trialkit/report-junit     (planned, M4)            no peer
@trialkit/report-allure    (planned, M4)            peer allure-js-commons
@trialkit/report-otel      (planned, M4)            peer @opentelemetry/api
@trialkit/report-datadog   (planned, M4)            no peer (HTTP API)
@trialkit/report-mlflow    (planned, M4)            no peer (MLflow REST API: open-source MLflow and Databricks)
@trialkit/cli              (partly built)           peer core: `trialkit report` (history trends, built), `trialkit compare` (two runs, planned, M4)

Python (python/, a uv workspace; PEP 420 namespace `trialkit`)
trialkit-core              (partly built)           no dependencies: canonical JSON, the dataset hash, the Wilson interval and the rate difference; M5 adds the types, the runner, the events and the reporters
trialkit-scorers           (planned, no milestone)  core
trialkit-judge             (planned, no milestone)  core
trialkit-pytest            (planned, M5)            pytest adapter
trialkit-model-openai      (planned, no milestone)  dependency openai: Chat Completions, also for Databricks Unity Gateway
trialkit-model-*           (planned, no milestone)  one per other provider SDK
trialkit-report-mlflow     (planned, M5)            no dependencies (MLflow REST API over the standard library's HTTP client)
trialkit-report-*          (planned, no milestone)  one per other backend

Shared (spec/)
the event JSON Schema (the JSON Lines record), judge templates as data, and fixtures that both languages test against
```

- One integration package per technology (a model SDK, a runner, a backend), so an app installs only the peers it uses. One package covers every supported major version of its technology; there is no package per major.
- The two languages share contracts, not code. A contract changes in `spec/` first, and both implementations change in the same commit. DeepEval uses the same approach for its judge prompts.
- Each language follows its own conventions: camelCase options objects in TypeScript, snake_case keyword arguments in Python. Event field names come from `spec/` and are the same in both.
- Order: the TypeScript core and the Vitest adapter come first (section 14). The Python track follows the TypeScript milestones. `trialkit-core` already has canonical JSON, the dataset hash, the Wilson interval and the rate difference, tested against the fixtures in `spec/`.

**Package format and runtimes.**

- Each TypeScript package that a CommonJS runner can load ships an ESM build and a CommonJS build, with a conditional `exports` map (`import` and `require`, each with its own types). Jest's ESM support is still experimental in Jest 30.5, and a CommonJS Jest project cannot load an ESM-only package (jestjs/jest#16266). `@trialkit/vitest` and `@trialkit/cli` are ESM only (Vitest always loads test files as ESM). `scripts/build-package.mjs` builds ESM (`dist/esm`) for every package and CommonJS (`dist/cjs`) for each package that has a `tsconfig.cjs.json`.
- Both builds can load in one process (the dual-package hazard). The library is safe with this: it has no module-level state, and it never uses `instanceof` across a package boundary. An error that the library must recognize carries an enumerable brand property, which `isInfrastructureError(value)` checks (section 6).
- `core`, `scorers` and `judge` use only ECMAScript and the web APIs that Node.js, Bun, Deno, browsers and edge workers share: `AbortSignal`, `performance.now`, `TextEncoder`, `crypto.subtle` (for the dataset hash and the judge's prompt hash), `crypto.randomUUID`. Code that needs Node.js (the file system) is in a `/node` subpath export, for example `@trialkit/core/node`. Biome enforces this (`noNodejsModules` and denied globals such as `process` and `Buffer` outside `src/node`), and `pnpm smoke` loads the built `@trialkit/core` and `@trialkit/core/node` in Node.js, Bun and Deno.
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
  - `pnpm check` runs, in order: `lint` (Biome, ruff), `typecheck` (tsc, mypy), `build`, `test` (Vitest, the example's tests, pytest), `verify:packages`, `smoke`, `test:contract` and `check:docs`.
  - `scripts/verify-packages.mjs`: no `dependencies`, `optionalDependencies` or bundled dependencies (so a package adds no packages beyond itself, and cannot bring a second copy of a peer), no exact pins, no open-ended peer ranges, no install scripts, `engines.node`, and no peer types in the emitted declarations. Then publint, and `@arethetypeswrong/cli` on the `pnpm pack` tarball (profile `node16`, or `esm-only` for a package without a `require` condition).
  - `scripts/smoke.mjs`: in Node.js, Bun and Deno, loads `@trialkit/core` and `@trialkit/core/node` through `import` and `require`, writes a JSON Lines file, and checks that a hung subject ends in `error` with a `TimeoutError` in a plain process (no test runner keeps it alive).
  - The CI job stops after 20 minutes, and each contract Vitest run after 120 s.
  - `scripts/contract.mjs`: the runner contract suite in fixture workspaces at the lowest and the highest supported runner versions. The fixtures install the packages as copies (pnpm `injected`), so each package resolves its peers from the fixture, as in an app.
  - `scripts/check-docs.mjs`: the docs name every package, spec file, event type, top-level directory and check step. It cannot check prose: `AGENTS.md` has the table of docs to update for each kind of change.
- Python: `trialkit-core`, `trialkit-scorers` and `trialkit-judge` have no runtime dependencies. Python has no peer dependencies, so an adapter declares its SDK as a dependency with a range that covers every supported major version, never an exact pin. The Python floor is the oldest Python version that is not end-of-life: 3.11 (Python 3.10 reached end of life on 2026-10-01). No script checks the Python packages yet; review enforces these rules.

## 6. Core API

The source of truth is `packages/core/src/types.ts`, `run.ts`, `model.ts` and `stream.ts`. In short:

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
  readonly signal: AbortSignal; // run abort or trial timeout
  traceId?: string; // set it to link the trial to a trace
  attach(name: string, value: unknown): void; // becomes an Attachment event; use JSON values
  addUsage(usage: TokenUsage): void; // counts must be finite and >= 0, and are rounded; judges call it too
  metric(name: string, value: number): void; // a finite number on the trial, for example a latency; the last value of a name wins
  skip(reason: string): never; // ends the case with `skip` (for example, setup failed)
}

export type Subject<I, O> = (input: I, ctx: TrialContext) => Promise<O>;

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
  scorers: readonly Scorer<I, O, E>[]; // at least one
  policy?: TrialPolicy; // default: { attempts: 1, verdict: 'all', earlyStop: true, errorRetries: 0 }
  checks?: readonly SetCheck[];
}

export interface StartRunOptions {
  trialTimeoutMs?: number; // 1..2147483647; the trial ends in `error`, even if the subject ignores the signal
  reporters?: readonly Reporter[];
  filter?: CasePredicate; // cases that do not match get `skip`
  signal?: AbortSignal; // running trials end in `error`; cases that did not start get `skip`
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
  runCase(evalCase: EvalCase<I, E>): Promise<CaseResult>;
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
  ok: boolean; // false when a case or a check ended in `fail` or `error`, or the token budget stopped the run
  durationMs: number;
  usage: Required<TokenUsage>; // tokens of all trials
  stoppedBy?: 'tokenBudget'; // set when the run stopped early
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

- A scorer returns a `ScoreValue`; core records it under the scorer's own name and version (a scorer cannot override them). A value outside 0..1 or a missing `pass` is a scorer bug, so the trial ends in `error`.
- Any value that the subject or a scorer throws ends the trial in `error`. It is never a quality result. The trial records the error's name, message, stack and `cause` chain (up to three levels), so `fetch failed` keeps the network error behind it.
- `startRun` validates the definition and the options: at least one scorer, unique case ids, a valid policy, a valid `trialTimeoutMs`, a valid `tokenBudget`.
- `startRun` also hashes the dataset: `sha256:` plus the SHA-256 of the canonical JSON (RFC 8785 style) of each case's `id`, `input`, `expected`, `tags`, `metadata`, `skip` and `xfail`. The dataset id is not part of the hash; a changed `skip` or `xfail` mark changes it. `input`, `expected` and `metadata` must be JSON values. A `Date` works through `toJSON`. A `bigint`, `NaN`, `Map` or class instance makes `startRun` throw a `TypeError`, and `evalSuite` then fails every test with it.
- `runEval` always finishes the run: when `filter` throws, the workers stop taking cases, the run emits `RunCompleted` and closes its reporters, and then `runEval` rethrows. A set check whose `where` or `evaluate` throws ends in `error` (`the check threw: <message>`); `runEval` does not rethrow.
- After a trial ended (for example, it timed out), the subject's later `ctx.attach`, `ctx.addUsage` and `ctx.metric` calls do nothing, and events after `finish()` are dropped.
- A value that `JSON.stringify` rejects (a `bigint`, a circular object) in an attachment makes the JSON Lines reporter throw. The error is recorded in `RunResult.reporterErrors`, and that reporter gets no more events from that run.
- `tokenBudget` stops a run when its trials have used that many tokens (input plus output, counted from `ctx.addUsage`; judges report theirs too). Running trials finish, and no new trial starts. A case without a verdict ends in `skip` (`token budget of <n> reached`), `summary.stoppedBy` is `'tokenBudget'`, and `summary.ok` is `false`. A run that completes every case is not stopped, even when its last trial used the budget up exactly.
- `summary.ok` is `false` when a case or a check ended in `fail` or `error`, or when the token budget stopped the run. `skip`, `xfail` and `xpass` do not make it `false`.
- Later (no milestone): the trial does not record transport retries (section 7).

**Errors.** An infrastructure error carries an enumerable brand property, `trialkit: 'infrastructure'`. A symbol or a class would not survive a second copy of the package (ESM and CommonJS builds), JSON, or the error serialization of runner workers; a plain property survives all three. Core ends a trial in `error` for any thrown value and never reads this brand: it tells reporters and adapters which errors are about infrastructure (the Vitest adapter throws one for an `error` case, and a judge throws one for an unreadable reply). `ctx.skip()` throws an error with the brand `trialkit: 'skip'`, which core turns into the outcome `skip`:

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
- It stops reading when the signal aborts: the trial ends in `error`, and the source gets `return()`, so it can close its connection.
- An SDK stream, a parsed server-sent-event stream or an event emitter wrapped as an async iterable all fit.

## 7. Trials, outcomes and statistics

**Outcomes**

- `pass` and `fail`: the scorers decided.
- `error`: the subject or a judge threw (a timeout, or a 5xx after the transport retries). This is not a quality result.
- `skip`: the case did not run, with a reason: the case has a `skip` mark (its text is the reason); `filter` dropped it (`filtered out`); the run was aborted (`run aborted`); the token budget was reached (`token budget of <n> reached`); or the subject called `ctx.skip(reason)`.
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
  evaluate(results: readonly CaseResult[]): CheckValue; // { value, pass, reason?, data? }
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
- The adapter makes the eval's tests run in sequence and turns off shuffling for them where the runner allows it. The check does not depend on that order, though: it uses the case results that the adapter recorded in the same process.
- When some cases of the eval did not run in the process (a name filter such as `-t <case id>`, a shard, a skip by the runner, or a shuffle that put the check first), the check's outcome is `skip` with the reason `partial: <k> of <n> cases ran`. A check never passes or fails over a subset. The option `partialChecks: 'fail'` makes a partial check fail instead, for a CI job that requires every check.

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
  input?: (evalCase: EvalCase<I, E>) => string; // default: the case input; a non-string becomes JSON
  output?: (output: O) => string; // default: the output; a non-string becomes JSON
  expected?: (evalCase: EvalCase<I, E>) => string | undefined; // default: the case's expected value as text, or none
  temperature?: number | null; // default 0; null leaves the field out of the request
}
export interface ClassifierJudgeOptions<I, O, E> extends JudgeOptions<I, O, E> {
  choices: Readonly<Record<string, number>>; // label -> score from 0 to 1
  pass?: (label: string) => boolean; // default: the score of the label is at least 0.5
}
export function rubricJudge<I, O, E>(options: JudgeOptions<I, O, E>): Scorer<I, O, E>;
export function classifierJudge<I, O, E>(options: ClassifierJudgeOptions<I, O, E>): Scorer<I, O, E>;
```

- **Temperature.** The default is 0. Some models reject it: the OpenAI gpt-5 models answer `temperature: 0` with HTTP 400. For these, set `temperature: null`; the judge then leaves the field out of the request. Verdicts vary more between trials at the model's own temperature, so calibrate and compare with the same setting.
- **Strict reply.** The judge reads `reply.json` when it is an object. Otherwise it parses `reply.text` as JSON, after it removes one surrounding ` ```json ` fence. The object must have exactly the fields of the template, with the right types: `reason` (a string) and `pass` (a boolean), or `reason` and `label` (one of the `choices`, with the same case). Nothing else is accepted: no prose around the JSON, no other fence, no extra field, no string `"true"`. Anything else throws `infrastructureError('judge reply unreadable: …')`, so the trial ends in `error`, never in `pass` or `fail`; `errorRetries` retries it. Lenient parsing must not turn an unreadable reply into a pass.
- **The score.** `name` is the `name` option. `version` is `<template id>@<template version>`, for example `rubric@1`. `value` is 1 for a pass and 0 for a fail (a classifier: the score of the label). `pass` and `reason` come from the reply. `data` is `{ judge: { model, replyModel, template, promptHash }, label? }`: `model` is the `id` of the `ModelClient`, `replyModel` is the model that answered, `template` is `<id>@<version>`, and `promptHash` is `sha256:` plus the SHA-256 of the rendered system prompt. When one of them changes, verdicts do not compare, and the compare tool will say so (planned, M4).
- Each call adds the token usage of the reply to the trial (`ctx.addUsage`), also when the reply is unreadable, so `usage` and `tokenBudget` count it.
- There is no response cache: each attempt calls the model again, so repeated trials also measure the variance of the judge. A cache hides variance. One for scorer development would have to be an explicit option; none exists.
- `calibrate(judge, labeled, { concurrency })` runs the judge on outputs that people labeled. Each item is `{ evalCase, output, expected }`, with a boolean `expected` for a rubric judge or a label for a classifier. The report has `n` (the cases that were scored), `agreement`, Cohen's `kappa`, `confusion[human][judge]`, `disagreements`, `errors` (the cases where the judge threw; they are not in `n`) and `usage`. Kappa is `NaN` when judge and human used one label for every case. Treat a judge with no calibration result as advisory.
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
- `@trialkit/model-ai-sdk`: `aiSdkModel({ model, id })` calls `generateText` of the Vercel AI SDK (`ai` 6 or 7). It reaches every provider that the AI SDK supports, Anthropic and Amazon Bedrock included.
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

An adapter does four things:

- It makes one test per case, named by the case id, so the runner's name filter and reports work. Turn the runner's own retries off: the policy owns the trials.
- It starts the run when the first test runs, and each test calls `run.runCase` and maps the outcome:
  - `pass`: the test passes.
  - `fail`: the test throws, with the case reason and each trial's failing scores.
  - `error`: the test throws an infrastructure error with the reason, the subject's original stack and its `Caused by:` chain, so Vitest's code frame points at the subject's `throw`. With `errorOutcome: 'skip'`, the test skips with `error: <reason>`.
  - `skip`: the test skips with the reason; `xfail`: it skips with `xfail: <reason>`.
  - `xpass`: the test passes, with a warning annotation (Vitest's GitHub Actions reporter shows it as `::warning`).
- It adds one last test per eval, `set checks`, when the eval has checks. The test fails when a check fails or errors, and skips when every check skipped. When it passes but some checks skipped, it adds a warning annotation that lists them.
- It sends events to the configured reporters, not through runner hooks. One hook closes the run (`finish()`) and prints nothing. When a reporter threw, that hook fails, so the suite fails and CI notices the missing record; the tests keep their outcomes.

```ts
// gate.eval.test.ts
import { evalSuite } from '@trialkit/vitest';
import { jsonlFile } from '@trialkit/core/node';
import { gateEval } from './gate.eval';

evalSuite(gateEval, { reporters: [jsonlFile({ dir: 'eval-results' })] });
```

**Contract suite.** One set of evals (`fixtures/contract/`) defines the outcomes that every adapter must report (`fixtures/contract/expected.mjs`). Today the Vitest harness runs it (`scripts/contract.mjs`); each new adapter adds a harness. The evals cover pass, fail, flaky, error (as a failure with stack and cause, and as a skip), xfail, xpass, a case `skip`, `ctx.skip`, a trial timeout, passing, failing and partial set checks, `filter`, `partialChecks: 'fail'`, `labels`, a reporter that throws, a reporter that closes slowly, a case that outlasts Vitest's `testTimeout`, and an invalid definition. Every JSON Lines line is validated against the event schema. Each fixture runs the suite five times: all tests, `-t <one case id>`, `-t "set checks"`, shuffled with concurrency and runner retries on, and in two shards.

**Vitest 4 and 5.** Vitest 5 is the main target. Vitest 4 stays supported while the app ecosystem moves.

- One package, `@trialkit/vitest`, ESM only, with the peer ranges `vitest ^4.0.0 || ^5.0.0` and `@trialkit/core`. Vitest 6 gets support after the contract suite passes on it (section 5).
- Options: the core `RunOptions` that apply to a suite (`reporters`, `trialTimeoutMs`, `labels`, `partialChecks`, `tokenBudget`, `filter`), plus `errorOutcome`, `testTimeoutMs`, and `name` (the suite name; set it when one file runs the same eval once per model).
- The suites of one file run one after another, and the cases of a suite run in order. For a wide model comparison, run the definition with `runEval` and `concurrency` instead (`examples/support-triage/scripts/run-evals.ts`), and gate CI on the production model in Vitest.
- The suite's options are `{ concurrent: false, shuffle: false, retry: 0, repeats: 0, timeout }`. Both majors accept them on `describe`, and the tests inherit them. Vitest 5 has no `sequential` option, but `concurrent: false` keeps the order in both, also under `--sequence.concurrent`.
- No Vitest timeout by default (`timeout: 0` on the tests and on the closing hook): a case runs up to `attempts + errorRetries` trials, and Vitest's default 5 s `testTimeout` and 10 s `hookTimeout` would cut model calls or a slow reporter. Bound each trial with `trialTimeoutMs`; set `testTimeoutMs` only as a last guard. A test that times out leaves its case running.
- Import only from the `vitest` entry (`describe`, `test`, `afterAll`, and the test context's `skip` and `annotate`, which have the same signatures in both majors). Do not import `@vitest/runner` (deprecated in Vitest 5), `@vitest/expect` (it no longer shares state with Vitest 5's `expect`), or `vitest/suite`, `vitest/runners` and `vitest/reporters` (removed in Vitest 5).
- Test names are `<suite name> > <case id>`. The suite name is the eval name unless you set `name`. `-t <case id>` selects a case in both majors. A pattern that spans the two segments differs: Vitest 4 joins them with a space, Vitest 5 with `' > '`. The docs show the single-segment form.
- Vitest 5 needs Node.js >= 22.12 and `vite` as a peer. The adapter adds neither: they are the app's runner setup. Vitest 4's floor is Node.js 20, but every trialkit package needs Node.js 22.12.
- When an API differs between the majors, detect the feature at runtime. Do not compare version strings, and do not fork the package. (None differed in behavior so far; only the option names above.)
- The package's declarations do not reference Vitest types; `verify-packages` checks it.
- Vitest runs test files in separate workers. Results files therefore are per eval and per run, never shared (section 11).
- CI: the contract suite runs in fixture workspaces at Vitest 4.0.0, 5.0.0 and the latest 5.x. Vitest 4.0.0 needs Vite below 7.2, and on Windows its forks pool sometimes failed to collect a file when files ran in parallel, so the contract config runs one file at a time.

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

Order within a run: `RunStarted` is first and `RunCompleted` is last. A case that runs has `CaseStarted`, then for each trial `TrialStarted`, any `Attachment` events and `TrialCompleted`, then `CaseCompleted`. `CheckCompleted` events follow the last `CaseCompleted`. A trial whose subject calls `ctx.skip` has no `TrialCompleted`. A case that is skipped before it runs (a `skip` mark, `filter`, an aborted run, the token budget) has only `CaseCompleted`. Events of different cases interleave when `concurrency > 1`. The values that the subject records with `ctx.metric` are in `TrialCompleted.metrics`.

- A reporter has `onEvent(event)` and an optional `close()`, which each run calls once after its last event (a reporter that several runs share gets one call per run). Each reporter gets events in order, but the run does not wait for a slow reporter. A reporter that throws is recorded once in `RunResult.reporterErrors`, gets no more events from that run, and is still closed. Its error never changes an outcome.
- Built in: a console summary and JSON Lines (the canonical record). The console reporter and `jsonlFile` keep state per run, so one reporter can serve several runs. `jsonl(sink)` sends all events to one sink and calls `sink.close()` once per run: give each run its own `jsonl(sink)`, or a sink whose `close()` is safe to call twice. JUnit XML comes in M4 (`report-junit`, planned).
- `jsonl(sink)` in core writes to any sink with `write(line)` and an optional `close()`, so it works in every runtime. `jsonlFile` in `@trialkit/core/node` writes files:
  - `jsonlFile({ dir })`, the default form, creates the directory and writes `<dir>/<slug>.<run id>.jsonl`. The slug is the eval name, with each run of characters other than letters and digits (of any script), `_`, `.` and `-` replaced by `-`. The run id is unique, so two evals, two workers or two runs never write one file.
  - `jsonlFile({ path })` opens the file for exclusive creation. If the file exists, the reporter fails at the start, and the message tells you to delete the file or use `dir`. Lines from two writers never interleave.
  - The Python twin (planned, M5) will use the same file names, so pytest-xdist workers also write separate files.
- Adapters (planned, M4): MLflow (below); Allure; OpenTelemetry (one span per trial, so a backend trace links to its result); Datadog metrics over HTTP. Uploaders for Braintrust and LangSmith that read a finished JSON Lines file are planned with no milestone.
- `trialkit compare <base> <head>` (planned, M4) takes two JSON Lines files or two directories of them, and shows the per-case outcome flips and the rate change per tag with intervals. It warns when the dataset hash differs, or when the template, the prompt hash or the model of a judge differs (`data.judge`, section 8).
- A backend owns history (Allure history, Datadog series). The JSON Lines file can rebuild any of them.

**History without a backend.** The JSON Lines files are the history; keeping them is enough.

- Each run writes one file (`jsonlFile({ dir })`). Keep the files in a Git branch, a bucket or CI artifacts. `.github/workflows/evals.yml` (manual only, because it calls real models) uses an `eval-history` branch: run the eval, commit the new files, build the report from the whole branch.
- Label each run so the report can group it. Convention: `model` (`<provider>:<model>`), `prompt` (`<id>@<version>+<hash of the text>`, so an edit without a version bump still shows), `commit`, `branch`, `env`. Labels are free-form; the report groups by any of them.
- `trialkit report <paths...> --by model,prompt` (`@trialkit/cli`) builds one self-contained HTML file per history, or markdown for a job summary or PR comment, or JSON. Per eval and series it shows the trial pass rate of each run over time with 95% intervals, a histogram of per-case pass rates (consistency), a histogram of score values per scorer, the latest run, flips since the previous run, and incomplete runs. Runs whose dataset hash or trial policy differ from the previous run are marked as not comparable. `--mark prompt` (the default when `prompt` is not a series key) marks where a label changes inside a series: `--by model` then shows how each model does as the prompt changes.
- Compare runs with the same `attempts` and `earlyStop: false`; otherwise the trial counts differ by case and the rates do not compare.

**MLflow (open-source and Databricks).** `report-mlflow` (planned, M4) is a reporter and also an uploader for a finished JSON Lines file; both use one mapping.

- It uses the MLflow REST API over fetch (TypeScript) or the standard library (Python). It does not depend on `@mlflow/core` or `mlflow`, because those bring OpenTelemetry SDKs, `@databricks/sdk-experimental` pinned exactly, and a global tracer provider (section 2).
- The same code works with an open-source tracking server and with Databricks-managed MLflow. The app gives the host and the authentication (a token or a token function).
- Mapping:
  - Run: one MLflow run in the given experiment (`POST /api/2.0/mlflow/runs/create`). Params: eval name, dataset id and hash, policy, library version, and for each judge its template, prompt hash and model (from `data.judge`).
  - Metrics (`POST /api/2.0/mlflow/runs/log-batch`): the pass rate per tag and over all cases, with the Wilson low and high bounds, and the counts per outcome.
  - The JSON Lines file is a run artifact, so the canonical record stays next to the run.
  - Trial with a trace id: when the subject is traced with MLflow tracing, each score becomes a feedback assessment on that trace (`POST /api/3.0/mlflow/traces/{trace_id}/assessments`). Source type `CODE` for a deterministic scorer, `LLM_JUDGE` for a judge; the source id is `<scorer name>@<version>`. The value is the score value, the rationale is the reason, and an `error` trial writes an assessment error, never a value. The case's expected value becomes an expectation assessment.
- A trial without a trace id still counts in the run metrics; it gets no assessment.
- The reporter never starts traces and never registers a tracer provider. The app's MLflow tracing setup creates the traces, and the subject puts the trace id on the trial context.

## 12. Guidance: unit tests, component evals and black-box evals

|                        | Unit test                                        | Component eval                                                     | Black-box eval                                                       |
| ---------------------- | ------------------------------------------------ | ------------------------------------------------------------------ | -------------------------------------------------------------------- |
| Calls                  | The code around a model call                     | One step: its real request builder, model call and output reader   | The product's public interface (HTTP, UI, queue)                     |
| Model                  | Mocked                                           | Real                                                               | Real                                                                 |
| Other IO (DB, network) | Mocked                                           | Mocked or absent                                                   | Real, in a test environment                                          |
| Question               | Does the code handle each model reply correctly? | Does this prompt and model give the right output for these inputs? | Do users get correct results, end to end?                            |
| Scorers                | Assertions                                       | Deterministic first; a judge for free text only                    | Fact checks first (numbers, dates, citations); a judge for free text |
| Trials                 | 1                                                | The policy; a fixed number to compare versions                     | The policy; a fixed number to compare versions                       |
| Runs                   | Every PR                                         | PRs that change its import graph; on demand                        | On a schedule and on demand, against an environment                  |
| A failure means        | A bug                                            | The step regressed, or the case is wrong                           | Something in the chain regressed; find the step                      |
| Cost                   | None                                             | Low: one step's model calls                                        | High: the full pipeline, many model calls, minutes to hours          |

**Choose the level**

- Parsing, retries, fallbacks, caching and error handling: a unit test with a mocked model.
- A prompt or model change in one step: that step's component eval.
- A change across steps (retrieval and answer, a new tool), or a question about what users see: a black-box eval.
- A black-box failure: find the failing step in the trace, add a case to that step's component eval, then fix it. The component case keeps the fix covered in PR CI.

**Component evals**

- Call the functions that production calls. Do not copy the prompt into the eval.
- Do not add an HTTP route only so that a test can reach a step. Import the step.
- Run the evals in the app's own test runner, so they import code the same way as the unit tests.
- Label the provenance of each case: held-out, or quoted in the prompt as an example. Report the held-out rate on its own: it is the honest one.
- Score classes, fields and numbers with exact scorers. A judge on structured output adds noise and cost.

**Black-box evals**

- Select the target environment by configuration.
- Do not change state that other users share. If a case must, restore it in a teardown that also runs when the run is cancelled.
- When a setup step (ingest, upload, login) fails, skip its cases with the reason and fail the run. Do not report a page of quality failures.
- Check facts with deterministic scorers where the answer has them (a total, a date, a cited page). Use the judge for the rest.
- Attach the request, the response and a trace link to each trial.
- Read trends per case. One red run is a data point; a repeated red is a finding.

**Anti-patterns**

- One trial per case as a gate for a nondeterministic subject.
- An infrastructure error (a judge 5xx, a timeout) counted as a quality failure.
- A judge response cache during a measurement.
- Assertions on the exact model text.
- A threshold taken from one small run.
- Set checks or reporting in `afterAll` hooks.
- Test-only routes, or debug fields in production responses, to reach a step.
- A comparison of runs whose judge prompt, judge model or dataset changed.

**CI**

- Unit tests: every PR, required.
- Component evals: PRs that change their import graph. Start them as an optional check, and make them required when their rates are stable over several runs (use the baseline's low bound as the threshold).
- Black-box evals: on a schedule and on demand. Post the report link. Do not gate PRs on a shared environment.
- Give the model key only to the jobs that run evals. Set a budget per run (`tokenBudget`, section 6).
- Required CI calls no model and no other paid API. Mock at the HTTP boundary (a fake `fetch` given to the app's real SDK client), so the app's request builder, SDK and parser still run. To run the whole eval in CI, record the real HTTP replies once and replay them (`examples/support-triage/evals/cassette.ts`); label replayed runs (`model=replay:<model>`) so they never mix with real runs. Real-model runs happen only on demand or in a separate, opt-in job.

## 13. Testing the library

- Core: unit tests with fake subjects and fake model clients.
- Exhaustive tests, which enumerate every case instead of drawing random inputs:
  - With early stop, the verdict is always the same as with all attempts (every pass and fail sequence up to 5 attempts, for each verdict rule).
  - The Wilson interval always contains the observed rate, and it narrows as n grows (every n up to 200).
  - An `error` trial never turns into a `fail`: removing the `error` steps from a script changes the case outcome only to or from `error`.
- Judges: tests use fake model clients, and they include unreadable replies. A test fails when the templates in `@trialkit/judge` differ from the files in `spec/judge-templates/`.
- Model adapters: tests run the real SDK, and they never use the network. `model-openai` runs the real `openai` 6 and 7 clients on a fake `fetch`. `model-ai-sdk` runs `ai` 6 and 7 with the AI SDK's mock language models.
- Runner adapters: the contract suite (section 10), for each supported major version of each runner. It also runs with a case-id filter, with sharding and with shuffling on, and it fails if a set check passes or fails over a subset of cases.
- Packaging: the core loads and passes a smoke test through `import` and through `require`, and in Node.js, Bun and Deno.
- Reporters: tests run a scripted eval into the reporter and check what it writes. Every JSON Lines line is validated against the event schema.
- Dogfood: `examples/support-triage` has unit tests, a component eval with deterministic scorers and a rubric judge, and a calibration of that judge against human labels. CI runs them with a fake backend and recorded replies. A black-box eval example is still to come (M6).
- No library or CI test calls a model or another paid API.

## 14. Plan

Status: M1 and M2 are done. M3 is done except two real-model checks that need credentials we do not have: the rubric judge on the labeled summaries of `examples/support-triage` through OpenAI directly and through Databricks Unity Gateway. The same check ran through OpenRouter with `anthropic/claude-haiku-5.5` as the judge: agreement 13 of 14 (0.929), kappa 0.857; CI replays that recording. CI checks the rest of M3 on fake backends and recorded replies. Built ahead of their milestones: `@trialkit/cli` with `trialkit report` (M4, section 11); `trialkit-core` with canonical JSON, the dataset hash, the Wilson interval and the rate difference, tested against the shared `spec/` fixtures (M5; it has no runner, events or reporters yet); and `examples/support-triage` with unit tests, a Vitest component eval with a rubric judge, a calibration of that judge, a CI replay of recorded HTTP replies and a manual real-model workflow (M6: the unit and component levels; no black-box level or guide yet). No CI check asserts yet which files `vitest run --changed` selects in the example; that check is part of M6.

| Milestone                                      | State                                                                                                | Deliverables                                                                                                                                                                                                                                                                                                                                                                  | Done when                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1 Core                                        | Done                                                                                                 | Types, `runEval`, `startRun`, policies, outcomes, early stop, set checks with partial-run handling, branded infrastructure errors, Wilson interval and `rateDifference`, canonical JSON and the dataset hash, console and `jsonl(sink)` reporters, `jsonlFile` in `@trialkit/core/node`; ESM and CommonJS builds; the event JSON Schema in `spec/`; the dependency gate in CI | A component eval with deterministic scorers runs without a test framework through `import` and through `require`, the policy and statistics tests pass, and the dependency gate passes                                                                                                                                             |
| M2 Vitest adapter                              | Done                                                                                                 | `@trialkit/vitest` for Vitest 4 and 5; the contract suite with filtered, sharded and shuffled runs; fixture workspaces per Vitest major                                                                                                                                                                                                                                       | The contract suite passes on the lowest 4.x, the lowest 5.x and the latest 5.x                                                                                                                                                                                                                                                     |
| M3 Scorers and judges                          | Done, except the OpenAI and Unity Gateway checks (see the status line)                               | Deterministic scorers; the model port and `fromFunction`; the OpenAI adapter (also for Databricks Unity Gateway, through a `baseURL` client) and the AI SDK adapter; rubric and classifier judges with versioned templates in `spec/judge-templates/`; strict parsing; `calibrate`; `fromStream` with the `firstChunkMs` metric; the token budget                             | A rubric judge with a known template agrees with human labels on a labeled set, measured with `calibrate`. CI checks this on recorded replies behind a fake HTTP backend; a person checks it once through OpenAI and once through Unity Gateway.                                                                                   |
| M4 MLflow, more runners and reporters, compare | Partly: `trialkit report`                                                                            | The MLflow reporter and uploader (open-source and Databricks); Jest and node:test adapters; JUnit, Allure, OpenTelemetry and Datadog reporters; `trialkit compare`                                                                                                                                                                                                            | An example eval run, on recorded replies, creates an MLflow run with metrics and an assessment on each traced trial, against an open-source MLflow server that CI starts (a person checks the Databricks path); the contract suite passes under each adapter; two runs give a compare report with the flips and the rate intervals |
| M5 Python core, pytest and MLflow              | Partly: hashing and statistics in `trialkit-core`                                                    | `trialkit-core` (the types, runner, events and reporters, on top of the hashing and statistics that exist), `trialkit-pytest` and `trialkit-report-mlflow` against the shared `spec/`                                                                                                                                                                                         | The Python implementation passes the shared fixtures, its JSON Lines output is accepted by `trialkit compare`, and the MLflow mapping writes the same runs, metrics and assessments as the TypeScript one, against an open-source MLflow server                                                                                    |
| M6 Docs                                        | Partly: one example with the unit and component levels, a CI replay and a manual real-model workflow | Section 12 as a guide; one example per level; migration notes from promptfoo and from a hand-written judge                                                                                                                                                                                                                                                                    | The example repo runs each level in CI on recorded replies or a fake backend, as the guide says; real-model runs are manual or scheduled jobs outside required CI. A CI check asserts which files `vitest run --changed` selects there for a prompt change, a dataset change and a test-only change.                               |

**Later (no milestone)**

- Transport retries recorded on `TrialCompleted` (sections 6 and 7).
- `@trialkit/model-anthropic`, and the OpenAI Responses API in `@trialkit/model-openai` (section 9).
- Python `trialkit-scorers`, `trialkit-judge`, `trialkit-model-openai`, other `trialkit-model-*` and other `trialkit-report-*` (section 5).
- Uploaders for Braintrust and LangSmith (section 11).
- A judge template that matches promptfoo's llm-rubric (sections 8 and 15).

## 15. Open questions

- The npm scope `@trialkit`: register the org before the first publish.
- Multi-turn conversations and agent tool-call sequences: a case type and scorers in core, or a plugin?
- Datasets from files (JSON Lines, CSV): in core or in a separate package?
- MLflow evaluation datasets (Unity Catalog tables on Databricks) as a case source: in `report-mlflow`, or a separate `dataset-mlflow` package?
- Python runner adapters after pytest: none, or unittest?
- The license terms for templates that copy another tool's prompt.

**Decided** (each decision is recorded where it applies)

- Set checks work over case outcomes by default (`over: 'cases'`); `over: 'trials'` opts in (section 7).
- Databricks Unity Gateway is OpenAI-compatible, so `@trialkit/model-openai` with a `baseURL` client covers it. There is no `@trialkit/model-databricks` and no `trialkit-model-databricks` (sections 5 and 9).
- Transport retries on `TrialCompleted` are not in M3. They are later work with no milestone (sections 6, 7 and 14).
- "Done when" rows follow the rule that required CI calls no paid API: CI checks on recorded replies or a fake backend, and a person runs the real-model check (sections 12 and 14).
