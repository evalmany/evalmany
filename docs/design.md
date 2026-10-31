# Neutral eval library: design and plan

- Status: draft, 2026-10-30.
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

| Term        | Meaning                                                              |
| ----------- | -------------------------------------------------------------------- |
| Case        | One input, an optional expected value, an id, tags and metadata      |
| Dataset     | An ordered list of cases, with an id and a content hash              |
| Subject     | The thing under test: `(input, ctx) => Promise<Output>`              |
| Trial       | One call of the subject for one case, with its scores                |
| Scorer      | A function from a case and an output to a score                      |
| Score       | A name, a value from 0 to 1, a pass flag, a reason and optional data |
| Judge       | A scorer that calls a model                                          |
| ModelClient | The port to a model provider, used by judges                         |
| TrialPolicy | How many trials a case gets, and how they become one verdict         |
| Outcome     | `pass`, `fail`, `error`, `skip`, `xfail` or `xpass`                  |
| SetCheck    | A check over many cases, for example a pass rate in one slice        |
| Event       | A typed record of one step of a run                                  |
| Reporter    | A consumer of events                                                 |
| RunResult   | The summary of a run, with a schema version                          |

## 5. Architecture

```
TypeScript (packages/)
@trialkit/core             no dependencies: types, runEval, runCase, policies, outcomes, stats, set checks, events
@trialkit/scorers          core: exact, regex, includes, numeric tolerance, set match, edit distance, a schema check that takes the app's validator
@trialkit/judge            core: rubric and classifier judges, versioned templates, calibration
@trialkit/model-openai     peer openai
@trialkit/model-anthropic  peer @anthropic-ai/sdk
@trialkit/model-ai-sdk     peer ai (every provider that the Vercel AI SDK supports)
@trialkit/model-databricks no peer (Unity Gateway unified API over fetch)
@trialkit/vitest           peer vitest ^4 || ^5 (first runner adapter)
@trialkit/jest             peer jest
@trialkit/node-test        no peer (node:test)
@trialkit/report-junit     no peer
@trialkit/report-allure    peer allure-js-commons
@trialkit/report-otel      peer @opentelemetry/api
@trialkit/report-datadog   no peer (HTTP API)
@trialkit/report-mlflow    no peer (MLflow REST API: open-source MLflow and Databricks)
@trialkit/cli              peer core: `trialkit report` (history trends, built), `trialkit compare` (two runs, planned)

Python (python/, a uv workspace; PEP 420 namespace `trialkit`)
trialkit-core              no dependencies: the same concepts, events and stats as @trialkit/core
trialkit-scorers           core
trialkit-judge             core
trialkit-pytest            pytest adapter
trialkit-model-databricks  no dependencies (Unity Gateway over the standard library's HTTP client)
trialkit-model-*           one per provider SDK
trialkit-report-mlflow     no dependencies (MLflow REST API over the standard library's HTTP client)
trialkit-report-*          one per backend

Shared (spec/)
event and result JSON Schemas, judge templates as data, fixtures that both languages test against
```

- One integration package per technology (a model SDK, a runner, a backend), so an app installs only the peers it uses. One package covers every supported major version of its technology; there is no package per major.
- The two languages share contracts, not code. A contract changes in `spec/` first, and both implementations change in the same commit. DeepEval uses the same approach for its judge prompts.
- Each language follows its own conventions: camelCase options objects in TypeScript, snake_case keyword arguments in Python. Event field names come from `spec/` and are the same in both.
- Order: the TypeScript core and the Vitest adapter come first (section 14). The Python track follows the TypeScript milestones.

**Package format and runtimes.**

- Each TypeScript package that a CommonJS runner can load ships an ESM build and a CommonJS build, with a conditional `exports` map (`import` and `require`, each with its own types). Jest's ESM support is still experimental in Jest 30.5, and a CommonJS Jest project cannot load an ESM-only package (jestjs/jest#16266). `@trialkit/vitest` is ESM only: Vitest always loads test files as ESM.
- Both builds can load in one process (the dual-package hazard). The library is safe with this: it has no module-level state, and it never uses `instanceof` across a package boundary. An error that the library must recognize carries an enumerable brand property, which `isInfrastructureError(value)` checks (section 6).
- `core`, `scorers` and `judge` use only ECMAScript and the web APIs that Node.js, Bun, Deno, browsers and edge workers share: `AbortSignal`, `performance.now`, `TextEncoder`, `crypto.subtle` (for the dataset hash), `crypto.randomUUID`. Code that needs Node.js (the file system) is in a `/node` subpath export, for example `@trialkit/core/node`. Biome enforces this (`noNodejsModules` and denied globals such as `process` and `Buffer` outside `src/node`), and `pnpm smoke` loads the built package in Node.js, Bun and Deno.
- An adapter's public types are trialkit types only. Its declarations do not reference the peer's types, so a type change between two peer majors cannot break the adapter's public API.
- A peer range lists each tested major (`^4.0.0 || ^5.0.0`), never an open range such as `>=4`. A new peer major gets support in a minor release of the adapter, after the contract suite passes on it. An SDK adapter's range starts at the first major that has the APIs it uses (for example, the OpenAI Responses API).

**Dependency policy.** Each rule blocks a release:

- No package has runtime dependencies. An adapter declares `@trialkit/core` and its own technology as peers, so the app holds one copy of each.
- Anything the app may also install is a peer: model SDKs, test frameworks, `@opentelemetry/api`, `allure-js-commons`, schema validators. Peer ranges cover every supported major version.
- No exact version pins in a published package.
- No native modules, no per-platform binaries, no `postinstall` scripts.
- No HTTP server, no bundler, no TypeScript loader.
- No global state. The library never registers a tracer provider, patches `fetch` or reads environment variables. The app passes settings in options, and the OpenTelemetry adapter uses the app's own provider.
- An adapter does not import another adapter and does not re-export its peer.
- The Node.js floor is the oldest maintained LTS.
- **CI gate** (`pnpm check`, `.github/workflows/check.yml`, on Linux and Windows, at the lowest and the current Node.js and Python):
  - `scripts/verify-packages.mjs`: no `dependencies`, `optionalDependencies` or bundled dependencies (so a package adds no packages beyond itself, and cannot bring a second copy of a peer), no exact pins, no open-ended peer ranges, no install scripts, `engines.node`, and no peer types in the emitted declarations. Then publint, and `@arethetypeswrong/cli` on the `pnpm pack` tarball (profile `node16`, or `esm-only` for a package without a `require` condition).
  - `scripts/smoke.mjs`: in Node.js, Bun and Deno, loads `@trialkit/core` and `@trialkit/core/node` through `import` and `require`, writes a JSON Lines file, and checks that a hung subject ends in `error` with a `TimeoutError` in a plain process (no test runner keeps it alive).
  - The CI job stops after 20 minutes, and each contract Vitest run after 120 s.
  - `scripts/contract.mjs`: the runner contract suite in fixture workspaces at the lowest and the highest supported runner versions. The fixtures install the packages as copies (pnpm `injected`), so each package resolves its peers from the fixture, as in an app.
- Python: `trialkit-core`, `trialkit-scorers` and `trialkit-judge` have no runtime dependencies. Python has no peer dependencies, so an adapter declares its SDK as a dependency with a range that covers every supported major version, never an exact pin. The Python floor is the oldest Python version that is not end-of-life.

## 6. Core API

The source of truth is `packages/core/src/types.ts` and `run.ts`. In short:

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

export interface TrialContext {
  readonly caseId: string;
  readonly attempt: number; // 1-based
  readonly signal: AbortSignal; // run abort or trial timeout
  traceId?: string; // set it to link the trial to a trace
  attach(name: string, value: unknown): void; // becomes an Attachment event
  addUsage(usage: TokenUsage): void; // model tokens; judges call it too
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
  policy?: TrialPolicy; // default: one attempt
  checks?: readonly SetCheck[];
}

export interface RunOptions {
  concurrency?: number; // runEval only: cases at the same time, an integer >= 1 or Infinity; trials of one case run in sequence
  trialTimeoutMs?: number; // 1..2147483647; the trial ends in `error`, even if the subject ignores the signal
  reporters?: Reporter[];
  filter?: CasePredicate; // cases that do not match get `skip`
  signal?: AbortSignal; // running trials end in `error`; cases that did not start get `skip`
  labels?: Record<string, string>;
  partialChecks?: 'skip' | 'fail';
}

export function defineEval<I, O, E>(definition: EvalDefinition<I, O, E>): EvalDefinition<I, O, E>;
export function runEval<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options?: RunOptions,
): Promise<RunResult>;

// What a runner adapter uses: one run per eval, `runCase` once per test, `finish` once at the end.
export function startRun<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options?: RunOptions,
): Promise<Run<I, E>>;
export interface Run<I, E> {
  readonly id: string;
  runCase(evalCase: EvalCase<I, E>): Promise<CaseResult>;
  finish(): Promise<RunResult>; // set checks, RunCompleted, close reporters; safe to call twice
}
```

- A scorer returns a `ScoreValue`; core records it under the scorer's own name and version (a scorer cannot override them). A value outside 0..1 or a missing `pass` is a scorer bug, so the trial ends in `error`.
- Any value that the subject or a scorer throws ends the trial in `error`. It is never a quality result. The trial records the error's name, message, stack and `cause` chain (up to three levels), so `fetch failed` keeps the network error behind it.
- `startRun` validates the definition and the options: at least one scorer, unique case ids, a valid policy, a valid `trialTimeoutMs`.
- `runEval` always finishes the run: when a filter or another callback throws, the workers stop taking cases, the run emits `RunCompleted` and closes its reporters, and then `runEval` rethrows.
- After a trial ended (for example, it timed out), the subject's later `ctx.attach` and `ctx.addUsage` calls do nothing, and events after `finish()` are dropped.
- Planned (M3, with the model port): a token budget in `RunOptions`, transport retries on `TrialCompleted`, and `fromStream` (below).

**Errors.** An infrastructure error carries an enumerable brand property, `trialkit: 'infrastructure'`. A symbol or a class would not survive a second copy of the package (ESM and CommonJS builds), JSON, or the error serialization of runner workers; a plain property survives all three:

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

- It records the first-chunk latency and the total latency on the trial.
- It stops reading when the signal aborts.
- An SDK stream, a parsed server-sent-event stream or an event emitter wrapped as an async iterable all fit.

## 7. Trials, outcomes and statistics

**Outcomes**

- `pass` and `fail`: the scorers decided.
- `error`: the subject or a judge threw (a timeout, or a 5xx after the transport retries). This is not a quality result.
- `skip`: the case did not run (filtered out, or its setup failed), with a reason.
- `xfail` and `xpass`: the case is marked as known-failing. It failed as expected, or it now passes. An `xpass` tells you to remove the mark.

**Policy**

```ts
export interface TrialPolicy {
  attempts: number; // most trials per case
  verdict: 'all' | 'majority' | { atLeast: number };
  earlyStop: boolean; // stop when the remaining trials cannot change the verdict
  errorRetries: number; // extra trials for `error`; they do not count as attempts
}
```

- Transport retries (429, 5xx, a reset connection) belong in the model client or the subject. The trial records them, but they are not attempts.
- An `error` trial is never a `fail`. A case with only `error` trials has the outcome `error`.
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

- `wilson(passes, n)`: the 95% interval of a pass rate. Example: 19 of 20 gives 76% to 99%.
- `rateDifference(a, b)`: the difference of two rates, with an interval (Newcombe).
- Set a threshold from the low bound of a baseline, not from the rate of one run.

**Set checks**

```ts
checks: [
  rate({ name: 'no false blocks', where: tag('regression') }).atLeast(1),
  rate({ name: 'blocks general tasks', where: tag('general-task') }).atLeast(0.95),
];
```

- A set check runs after all cases of its eval, over the case outcomes (or over all counted trials, with `over: 'trials'`). Core decides these outcomes before the check computes a rate:
  - A covered case did not run in this process (missing, filtered out, or `ctx.skip`): `skip`, with the reason `partial: <k> of <n> cases ran` (see below). Cases with `skip` in the dataset are never covered: they are left out by design.
  - A covered case ended in `error`: the check ends in `error`. Its quality is unknown.
  - No case matches `where`: `error` (a misconfigured check, not a quality result).
  - `xfail` and `xpass` cases do not count in the rate: their status is known and reported per case.
- In a runner adapter, each eval's set checks are one test, declared after the case tests. They are never a hook: some reporters copy hook output to every test of the file.
- The adapter makes the eval's tests run in sequence and turns off shuffling for them where the runner allows it. The check does not depend on that order, though: it uses the case results that the adapter recorded in the same process.
- When some cases of the eval did not run in the process (a name filter such as `-t <case id>`, a shard, a skip by the runner, or a shuffle that put the check first), the check's outcome is `skip` with the reason `partial: <k> of <n> cases ran`. A check never passes or fails over a subset. The option `partialChecks: 'fail'` makes a partial check fail instead, for a CI job that requires every check.

## 8. Judges

- A judge is a scorer that calls a `ModelClient`.
- The prompt is versioned data:

```ts
export interface JudgeTemplate<V> {
  id: string; // 'rubric'
  version: string; // '1'
  render(vars: V): ModelMessage[];
  parse(reply: ModelReply): JudgeVerdict; // an unreadable reply throws, so the trial outcome is `error`
}
```

- Each judge score records the template id and version, a hash of the rendered system prompt, and the judge model id. When one of them changes, verdicts do not compare, and the compare tool says so.
- Templates ship with their source. One template can match promptfoo's llm-rubric prompt and verdict rules, so a team that leaves promptfoo keeps comparable verdicts. Keep the source's license notice.
- Use structured output (a JSON schema) when the provider supports it, and strict JSON parsing when it does not. Lenient parsing must not turn an unreadable reply into a pass.
- No response cache by default, because a cache hides variance. A cache is an explicit option for writing a scorer, not for measuring.
- `calibrate(judge, labeledOutputs)` runs the judge on outputs that people labeled, and reports agreement and a confusion matrix. Treat a judge with no calibration result as advisory.
- Use a judge for free text only. For a class, extracted fields or numbers, use deterministic scorers.

## 9. Model port

```ts
export interface ModelClient {
  id: string; // 'openai:<model>'
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelReply>;
}

export interface ModelRequest {
  messages: ModelMessage[];
  jsonSchema?: object;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface ModelReply {
  text: string;
  json?: unknown;
  model: string;
  usage?: TokenUsage;
}
```

- Adapters: OpenAI (Responses and Chat Completions), Anthropic, Vercel AI SDK, Bedrock, Databricks Unity Gateway, and `fromFunction` for any other client.
- Only judges and model-based scorers use the port. The subject calls the app's own client, so the eval tests the app's real call path.
- Usage goes into the trial events, so a reporter can add up cost and `budget` can stop a run.

**Databricks Unity Gateway.** A judge can call a governed model service, so judge calls get the gateway's permissions, rate limits, guardrails and usage tracking.

- `model-databricks` calls the unified Responses API (`https://<workspace>/ai-gateway/mlflow/v1/responses`) and can use the unified Chat Completions API (`.../chat/completions`). One client reaches every provider that the gateway serves.
- The client id is `databricks:<model service>`, for example `databricks:system.ai.claude-sonnet-4-5`. A judge score records this id, so a change of the model service behind a judge shows in `compare`.
- Authentication comes from the app: a token or an async token function (for OAuth machine-to-machine tokens that expire). The adapter does not read `DATABRICKS_TOKEN` or a Databricks config file.
- No peer: the API is plain HTTP and JSON. An app that already uses the `openai` SDK can instead give `model-openai` a client with `baseURL` set to the gateway.
- The gateway's usage records (`system.ai_gateway.usage`) and the trial usage events are separate. A reporter can join them on the request time and the model service.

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
// gate.eval.ts
import { evalSuite } from '@trialkit/vitest';
import { jsonlFile } from '@trialkit/core/node';
import { gateEval } from './gate.eval-definition';

evalSuite(gateEval, { reporters: [jsonlFile({ dir: 'eval-results' })] });
```

**Contract suite.** One set of evals (`fixtures/contract/`) runs under every adapter, and each adapter must report the same outcomes (`fixtures/contract/expected.mjs`). It covers pass, fail, flaky, error (as a failure with stack and cause, and as a skip), xfail, xpass, a case `skip`, `ctx.skip`, a trial timeout, passing, failing and partial set checks, `filter`, `partialChecks: 'fail'`, `labels`, a reporter that throws, a reporter that closes slowly, a case that outlasts Vitest's `testTimeout`, and an invalid definition. Every JSON Lines line is validated against the event schema. Each fixture runs the suite five times: all tests, `-t <one case id>`, `-t "set checks"`, shuffled with concurrency and runner retries on, and in two shards.

**Vitest 4 and 5.** Vitest 5 is the main target. Vitest 4 stays supported while the app ecosystem moves.

- One package, `@trialkit/vitest`, ESM only, with the peer ranges `vitest ^4.0.0 || ^5.0.0` and `@trialkit/core`. Vitest 6 gets support after the contract suite passes on it (section 5).
- Options: the core `RunOptions` that apply to a suite (`reporters`, `trialTimeoutMs`, `labels`, `partialChecks`, `filter`), plus `errorOutcome`, `testTimeoutMs`, and `name` (the suite name; set it when one file runs the same eval once per model).
- The suites of one file run one after another, and the cases of a suite run in order. For a wide model comparison, run the definition with `runEval` and `concurrency` instead (`examples/support-triage/scripts/run-evals.ts`), and gate CI on the production model in Vitest.
- The suite's options are `{ concurrent: false, shuffle: false, retry: 0, repeats: 0, timeout }`. Both majors accept them on `describe`, and the tests inherit them. Vitest 5 has no `sequential` option, but `concurrent: false` keeps the order in both, also under `--sequence.concurrent`.
- No Vitest timeout by default (`timeout: 0` on the tests and on the closing hook): a case runs up to `attempts + errorRetries` trials, and Vitest's default 5 s `testTimeout` and 10 s `hookTimeout` would cut model calls or a slow reporter. Bound each trial with `trialTimeoutMs`; set `testTimeoutMs` only as a last guard. A test that times out leaves its case running.
- Import only from the `vitest` entry (`describe`, `test`, `afterAll`, and the test context's `skip` and `annotate`, which have the same signatures in both majors). Do not import `@vitest/runner` (deprecated in Vitest 5), `@vitest/expect` (it no longer shares state with Vitest 5's `expect`), or `vitest/suite`, `vitest/runners` and `vitest/reporters` (removed in Vitest 5).
- Test names are `<eval name> > <case id>`. `-t <case id>` selects a case in both majors. A pattern that spans the two segments differs: Vitest 4 joins them with a space, Vitest 5 with `' > '`. The docs show the single-segment form.
- Vitest 5 needs Node.js >= 22.12 and `vite` as a peer. The adapter adds neither: they are the app's runner setup. Vitest 4's floor is Node.js 20, but core needs 22.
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

| Event          | Main fields                                                                     |
| -------------- | ------------------------------------------------------------------------------- |
| RunStarted     | eval name, dataset id and hash, library version, policy, environment labels     |
| CaseStarted    | case id, tags                                                                   |
| TrialStarted   | case id, attempt                                                                |
| TrialCompleted | outcome, scores, duration, usage, error (name, message, stack, cause), trace id |
| Attachment     | case id, attempt, name, value (`null` for `undefined`)                          |
| CaseCompleted  | outcome, reason, passes, failures, errors                                       |
| CheckCompleted | check name, outcome, value, reason, data                                        |
| RunCompleted   | summary                                                                         |

- A reporter has `onEvent(event)` and an optional `close()`, which each run calls once after its last event (a reporter that several runs share gets one call per run). Each reporter gets events in order, but the run does not wait for a slow reporter. A reporter that throws is recorded once in `RunResult.reporterErrors`, gets no more events from that run, and is still closed. Its error never changes an outcome.
- Built in: a console summary and JSON Lines (the canonical record). Both keep state per run, so one reporter can serve several runs. JUnit XML comes in M4 (`report-junit`).
- `jsonl(sink)` in core writes to any sink with `write(line)` and an optional `close()`, so it works in every runtime. `jsonlFile` in `@trialkit/core/node` writes files:
  - `jsonlFile({ dir })`, the default form, writes `<dir>/<eval name>.<run id>.jsonl`. The run id is unique, so two evals, two workers or two runs never write one file.
  - `jsonlFile({ path })` opens the file for exclusive creation. If the file exists, the reporter fails at the start, and the message tells you to delete the file or use `dir`. Lines from two writers never interleave.
  - The Python twin uses the same file names, so pytest-xdist workers also write separate files.
- Adapters: MLflow (below); Allure; OpenTelemetry (one span per trial, so a backend trace links to its result); Datadog metrics over HTTP; uploaders for Braintrust and LangSmith that read a finished JSON Lines file.
- `trialkit compare <base> <head>` takes two JSON Lines files or two directories of them, and shows the per-case outcome flips and the rate change per tag with intervals. It warns when the dataset hash, the judge template or the judge model differ.
- A backend owns history (Allure history, Datadog series). The JSON Lines file can rebuild any of them.

**History without a backend.** The JSON Lines files are the history; keeping them is enough.

- Each run writes one file (`jsonlFile({ dir })`). Keep the files in a Git branch, a bucket or CI artifacts. `.github/workflows/evals.yml` (manual only, because it calls real models) uses an `eval-history` branch: run the eval, commit the new files, build the report from the whole branch.
- Label each run so the report can group it. Convention: `model` (`<provider>:<model>`), `prompt` (`<id>@<version>+<hash of the text>`, so an edit without a version bump still shows), `commit`, `branch`, `env`. Labels are free-form; the report groups by any of them.
- `trialkit report <dirs> --by model,prompt` (`@trialkit/cli`) builds one self-contained HTML file per history, or markdown for a job summary or PR comment, or JSON. Per eval and series it shows the trial pass rate of each run over time with 95% intervals, a histogram of per-case pass rates (consistency), a histogram of score values per scorer, the latest run, flips since the previous run, and incomplete runs. Runs whose dataset hash or trial policy differ from the previous run are marked as not comparable. `--mark prompt` (the default when `prompt` is not a series key) marks where a label changes inside a series: `--by model` then shows how each model does as the prompt changes.
- Compare runs with the same `attempts` and `earlyStop: false`; otherwise the trial counts differ by case and the rates do not compare.

**MLflow (open-source and Databricks).** `report-mlflow` is a reporter and also an uploader for a finished JSON Lines file; both use one mapping.

- It uses the MLflow REST API over fetch (TypeScript) or the standard library (Python). It does not depend on `@mlflow/core` or `mlflow`, because those bring OpenTelemetry SDKs, `@databricks/sdk-experimental` pinned exactly, and a global tracer provider (section 2).
- The same code works with an open-source tracking server and with Databricks-managed MLflow. The app gives the host and the authentication (a token or a token function).
- Mapping:
  - Run: one MLflow run in the given experiment (`POST /api/2.0/mlflow/runs/create`). Params: eval name, dataset id and hash, policy, library version, judge template ids and versions, judge model ids.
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
- Give the model key only to the jobs that run evals. Set a budget per run.
- Required CI calls no model and no other paid API. Mock at the HTTP boundary (a fake `fetch` given to the app's real SDK client), so the app's request builder, SDK and parser still run. To run the whole eval in CI, record real replies once and replay them (`examples/support-triage/evals/replay.ts`); label replayed runs (`model=replay:<model>`) so they never mix with real runs. Real-model runs happen only on demand or in a separate, opt-in job.

## 13. Testing the library

- Core: unit tests with fake subjects and fake model clients.
- Property tests:
  - With early stop, the verdict is always the same as with all attempts.
  - The Wilson interval always contains the observed rate, and it narrows as n grows.
  - An `error` trial never changes a `pass` or `fail` count.
- Adapters: the contract suite (section 10), for each supported major version of each runner. It also runs with a case-id filter, with sharding and with shuffling on, and it fails if a set check passes or fails over a subset of cases.
- Packaging: the core loads and passes a smoke test through `import` and through `require`, and in Node.js, Bun and Deno.
- Reporters: fixed event files in, expected output out.
- Dogfood: `examples/support-triage` has unit tests and a component eval; CI runs both with a fake backend and recorded replies. A black-box eval example is still to come (M6).
- No library or CI test calls a model or another paid API.

## 14. Plan

Status: M1 and M2 are done. In `examples/support-triage`, `vitest list --changed` selects the eval file when the prompt module or the dataset changes, and only the unit test when only the unit test changes (checked by hand; the CI check is part of M6). Ahead of M4: `@trialkit/cli` with `trialkit report` for history (section 11).

| Milestone                                      | Deliverables                                                                                                                                                                                                                                                                                                        | Done when                                                                                                                                                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1 Core                                        | Types, `runEval`, `startRun`, policies, outcomes, early stop, set checks with partial-run handling, branded infrastructure errors, Wilson interval, console and `jsonl(sink)` reporters, `jsonlFile` in `@trialkit/core/node`; ESM and CommonJS builds; the event JSON Schema in `spec/`; the dependency gate in CI | A component eval with deterministic scorers runs without a test framework through `import` and through `require`, the property tests pass, and the dependency gate passes                                         |
| M2 Vitest adapter                              | `@trialkit/vitest` for Vitest 4 and 5; the contract suite with filtered, sharded and shuffled runs; fixture workspaces per Vitest major                                                                                                                                                                             | The contract suite passes on the lowest 4.x, the lowest 5.x and the latest 5.x                                                                                                                                    |
| M3 Scorers and judges                          | Deterministic scorers; the model port; OpenAI, AI SDK and Databricks Unity Gateway adapters; rubric and classifier judges with versioned templates in `spec/`; strict parsing; `calibrate`                                                                                                                          | A rubric judge gives a known template's verdicts on a labeled set, through OpenAI and through Unity Gateway                                                                                                       |
| M4 MLflow, more runners and reporters, compare | The MLflow reporter and uploader (open-source and Databricks); Jest and node:test adapters; JUnit, Allure, OpenTelemetry and Datadog reporters; `trialkit compare`                                                                                                                                                  | An example eval run creates an MLflow run with metrics and an assessment on each traced trial; the contract suite passes under each adapter; two runs give a compare report with the flips and the rate intervals |
| M5 Python core, pytest, Databricks and MLflow  | `trialkit-core`, `trialkit-pytest`, `trialkit-model-databricks` and `trialkit-report-mlflow` against the shared `spec/`                                                                                                                                                                                             | The Python implementation passes the shared fixtures, its JSON Lines output is accepted by `trialkit compare`, and the MLflow mapping writes the same runs, metrics and assessments as the TypeScript one         |
| M6 Docs                                        | Section 12 as a guide; one example per level; migration notes from promptfoo and from a hand-written judge                                                                                                                                                                                                          | The example repo runs each level in CI as the guide says, and `vitest run --changed` selects the right eval file in it                                                                                            |

## 15. Open questions

- The npm scope `@trialkit`: register the org before the first publish.
- The default for set checks: case outcomes or all trials?
- Multi-turn conversations and agent tool-call sequences: a case type and scorers in core, or a plugin?
- Datasets from files (JSON Lines, CSV): in core or in a separate package?
- MLflow evaluation datasets (Unity Catalog tables on Databricks) as a case source: in `report-mlflow`, or a separate `dataset-mlflow` package?
- Python runner adapters after pytest: none, or unittest?
- The license terms for templates that copy another tool's prompt.
