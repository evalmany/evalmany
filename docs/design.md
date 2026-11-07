# trialkit: design

Why trialkit works the way it does. The [README](../README.md) and the [guide](guide.md) show how to use it.

- Status: draft, 2026-11-01.
- Name: `trialkit`. npm packages `@trialkit/*`; PyPI distributions `trialkit-*`, imported as `trialkit.*`. (`evalkit` is taken on npm and PyPI, and someone else published `@evalkit/core`.)

## 1. Problem

Teams can write their own judge and repeat loop, use an eval runner, or integrate evals with the app's existing tests. Some tools bundle a runner, a dataset store and a UI. That can introduce:

- **A second runner** next to the test framework (the promptfoo CLI, the evalite CLI, `braintrust eval`). Its loader often cannot import the app's code (for example TypeScript decorators), so each component eval needs a special entry module.
- **Dependency trees to audit.** The [generated comparison](comparison.md) records direct dependencies and isolated npm dry-run counts, with a source, date and measurement rule for each fact. Counts depend on the platform, npm version and resolved peers.
- **Constraints on the test framework.** Some integrations declare a Vitest peer; others depend on a runner runtime directly. See the exact fields and release lines in the [comparison](comparison.md), rather than treating a dependency as a peer or a prerelease as npm `latest`.
- **History on a platform** (Braintrust, LangSmith, Arize Phoenix, MLflow, Confident AI). Braintrust, LangSmith and Phoenix can run without an upload, but such a run keeps no local history to trend or compare.
- **Python-first evaluation** (MLflow GenAI, Ragas, Inspect, pydantic-evals; DeepEval has a TypeScript beta). A TypeScript app is then often reached only through its public interface.

Repeated trials, local results and in-runner integrations already exist in other tools; see the [dated comparison](comparison.md). The market also moves: promptfoo joined OpenAI in March 2026, and OpenAI shuts down its hosted Evals platform on 2026-11-30. trialkit adds an explicit verdict policy, partial-run-safe set checks and a portable cross-language record:

- **A verdict rule** for each case: `trials` and `verdict`, with early stop (section 7).
- **The `error` outcome**: a timeout or a 5xx is never a wrong answer, and never a pass.
- **Set checks that are safe on a partial run**: a rate over a filtered, sharded or stopped run is `skip`, never a pass or a fail over a subset.
- **An offline record**: one JSON Lines format for TypeScript and Python, which a CLI turns into trends with intervals and into pull request gates.

## 2. Prior art

| Tool                                                                              | Idea to keep                                                                                                                         | Coupling to avoid                                                                                                                                              |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| promptfoo                                                                         | The llm-rubric prompt and verdict rules; a provider matrix; rerun failed cases; `--repeat`; distinct `ERROR` filtering and retries   | Its own runner and YAML; provider integrations increase the install tree                                                                                       |
| autoevals (Braintrust)                                                            | Scorers as plain functions; a classifier built from a prompt template                                                                | Fixed prompts per scorer; an OpenAI-style client                                                                                                               |
| Braintrust `Eval()`                                                               | The data, task and scores triple; `trialCount` repeats a case                                                                        | Its own runner (`braintrust eval`); a run without an upload keeps no local history                                                                             |
| LangSmith: `evaluate()`, `langsmith/vitest`, `langsmith/jest` and a pytest plugin | Dataset, target and evaluators; evals as tests in the app's runner (`ls.describe`, `ls.test` with `expect`, `ls.test.each(dataset)`) | Results go to LangSmith, and its dry run (`LANGSMITH_TEST_TRACKING=false`) keeps no local record; its docs show no repeat option                               |
| Arize Phoenix test integrations (pytest; Vitest and Jest in beta)                 | Evals as ordinary tests; `repetitions`; suite acceptance criteria on aggregate scores                                                | Each suite run becomes a Phoenix experiment; an untracked run (`PHOENIX_TEST_TRACKING=false`) keeps no local record                                            |
| vitest-evals                                                                      | Evals as ordinary Vitest tests with a harness, judges, record/replay and a local report UI; close to the test form (section 10)      | A harness per app runtime; see the [comparison](comparison.md) for its exact Vitest peer and what the checked docs establish about repeats and errors          |
| evalite                                                                           | Vitest-based execution and a local results UI; the 1.0 beta documents `trialCount`                                                   | Its own CLI and UI; model-output caching defaults on in the beta. The [comparison](comparison.md) separates beta metadata from npm `latest`                    |
| MLflow `genai.evaluate`                                                           | Scorers; results linked to traces                                                                                                    | Python only; the TypeScript SDK has tracing only                                                                                                               |
| DeepEval                                                                          | pytest-native `assert_test`; multi-turn and component evals                                                                          | Its CLI adds behavior over pytest/Vitest; cloud datasets and local execution are separate choices                                                              |
| Inspect                                                                           | Task = dataset + solver + scorer; a model abstraction; logs as data; `epochs` repeat a sample, and reducers combine the scores       | Python; its own runner                                                                                                                                         |
| Ragas                                                                             | RAG metrics (faithfulness, context precision)                                                                                        | Python; a reference-free metric cannot see a wrong total that the context supports                                                                             |
| DeepEval for TypeScript                                                           | A Vitest matcher and shared judge prompts                                                                                            | SDK, telemetry and CLI dependencies; see the [comparison](comparison.md) for the measured package and install tree                                             |
| Arize `@arizeai/phoenix-evals`                                                    | Standalone TypeScript judges and classifiers                                                                                         | `ai` and `@opentelemetry/api` are dependencies, not peers                                                                                                      |
| viteval                                                                           | Vitest-based execution, deterministic scorers and local datasets/results                                                             | Its own CLI/UI; the advertised rc and npm `latest` differ. The [comparison](comparison.md) records both without inferring compatibility from the website badge |
| openevals, agentevals (LangChain)                                                 | Prebuilt judges in TypeScript and Python                                                                                             | `langchain`, `langsmith` and `@langchain/openai` are dependencies                                                                                              |
| pydantic-evals                                                                    | Python: dataset, case, evaluator; an LLM judge; reports; `evaluate(..., repeat=n)`                                                   | Its own `evaluate()` runner, not pytest; `pydantic-ai-slim`, `logfire-api` and `rich` are dependencies                                                         |
| Mastra, VoltAgent, Genkit evals                                                   | Scorers and agent-framework integration                                                                                              | Framework coupling; see the [comparison](comparison.md) for `@mastra/evals` and its optional Vitest peer                                                       |

### What goes wrong: dependencies

The [generated comparison](comparison.md) is the source for package versions, Vitest peer ranges, direct dependency counts and dry-run package counts. It records the package/version and the exact measurement for each fact, including prerelease-versus-latest differences. Update `docs/comparison.json`, then run `pnpm docs:comparison`; `pnpm check:docs` rejects stale output.

| Conflict                                  | What happens                                                            | Seen in                                                                                |
| ----------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| A second copy of a shared SDK             | Module identity and TypeScript types can differ between copies          | Tools that depend on provider SDKs instead of using the app's client                   |
| Hoisting churn                            | Adding an eval tool can change resolved production dependencies         | Observed in one private monorepo; an anecdote, not a reproducible benchmark            |
| A constrained test framework              | An eval can reject the app's runner major or install a second runtime   | Vitest peers and direct runner dependencies; see the [comparison](comparison.md)       |
| Global singletons                         | A second telemetry SDK can conflict with the registered tracer provider | Tools that install their own telemetry SDK                                             |
| Native and per-platform binaries          | An install can need a build toolchain or platform-specific packages     | Database bindings and CLI binaries; default optional resolution affects dry-run counts |
| Servers and bundlers in a test dependency | More packages to audit                                                  | Tools with a local UI, server or bundling CLI                                          |
| A vendor SDK inside the eval tool         | A platform client arrives even when the app does not use that platform  | Report and evaluation packages that depend on a vendor SDK                             |
| A high Node.js floor                      | Engine checks can reject the app's runtime                              | Check the selected release's metadata before installation                              |
| A framework the app does not use          | Evaluation can pull in an agent framework                               | Direct framework dependencies, not optional peers                                      |

A platform SDK can have a small dependency tree. Dependency weight and result-store coupling are separate questions; the [comparison](comparison.md) records both.

### What goes wrong: design

| Problem                                                                                                                                                           | Seen in                                                                                                                                                                          | This design                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Its own runner and loader: an eval cannot import some app code (decorators, path aliases), cannot reuse the test setup, and cannot be selected by changed imports | The promptfoo CLI (its loader cannot import `sequelize-typescript` decorators); the evalite CLI (`jiti`); `braintrust eval` (bundles with esbuild)                               | Evals run in the app's own test runner (section 10)                                                     |
| History on one platform only: a run without an upload keeps no history to trend or compare                                                                        | Braintrust, LangSmith, MLflow, Confident AI                                                                                                                                      | A JSON Lines record, with reporters and uploaders (section 11)                                          |
| A judge response cache that is on by default, so repeated trials reuse a verdict                                                                                  | promptfoo: on by default for 14 days (its docs); in one private run, 31 of 141 verdicts came from the cache (an anecdote). The evalite 1.0 beta caches model outputs by default. | No cache by default (section 8)                                                                         |
| Lenient judge parsing: a YAML-style or truncated reply parses, and a reply with no `pass` field can pass                                                          | promptfoo 0.121.11 llm-rubric, in one private run (an anecdote)                                                                                                                  | A strict schema or strict JSON; an unreadable reply is an `error` (section 8)                           |
| An infrastructure error counts as a quality failure                                                                                                               | A judge 5xx failed cases in a private promptfoo-graded run (an anecdote)                                                                                                         | The `error` outcome (section 7)                                                                         |
| A default pass-rate threshold of 100% for a nondeterministic task, so a red exit code means little                                                                | The promptfoo CLI                                                                                                                                                                | An explicit policy, and set checks with intervals (section 7)                                           |
| A fixed prompt per named scorer, so verdicts do not stay comparable after a switch                                                                                | autoevals                                                                                                                                                                        | Judge prompts are versioned data (section 8)                                                            |
| Python first: a TypeScript app can be reached only through its public interface, so every eval is black-box                                                       | MLflow GenAI, Ragas, Inspect, pydantic-evals (DeepEval has a TypeScript beta)                                                                                                    | A TypeScript core and a Python core with one shared event schema and shared judge templates (section 5) |
| Reference-free metrics only: they cannot see a wrong total that the context supports                                                                              | Ragas faithfulness and context metrics; MLflow RetrievalGroundedness                                                                                                             | Expected values per case and reference-based scorers; judges are optional                               |
| Reporting from hooks: a message sent from `beforeAll` or `afterAll` is copied to every test of the file                                                           | allure-vitest 3.x (a reporter, not an eval tool)                                                                                                                                 | Set checks run as a last test, and reporters read events (sections 7 and 10)                            |

The [comparison](comparison.md) carries the current checked evidence and marks unverified facts. The hoisting churn, duplicated SDK identities, cache count, lenient parsing and judge 5xx above came from one private TypeScript monorepo. They motivate the design but do not establish current behavior for a competitor. In particular, promptfoo now documents distinct `ERROR` filtering and retries.

## 3. Goals and non-goals

**Goals**

- A core with no runtime dependencies. It uses only standard JavaScript: promises, async iterables, `AbortSignal`, `performance.now`.
- Any model provider, through one small port.
- Any test framework, through thin adapters. The core also runs without a test framework.
- Evals as ordinary tests: in a runner, an eval is a test file in the runner's own style (`describeEval`, section 10). One test is one case, and its body runs as the trials.
- Any results backend, through reporters that read one event stream.
- Any app framework: the task under test is a plain async function, so it can wrap a raw SDK call, LangChain, LlamaIndex or an HTTP request.
- Explicit nondeterminism: trials, pass rates, intervals, early stop, and outcomes that keep infrastructure errors apart from quality failures.
- Easy component evals: an eval imports the production code and runs in the app's own test runner.
- Comparable results: each result records the dataset hash, the input hash of each case, the judge model, the judge prompt version and the library version.

**Non-goals**

- A web UI or a hosted store. Reporters write to tools that already have one.
- A dataset editor or an annotation tool.
- Prompt management.
- Red-team input generators (a possible plugin later).
- Choosing which evals to run for a change. The runner does that (see section 10).

## 4. Concepts

| Term            | Meaning                                                                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Case            | One input, an optional expected value, an id, tags and metadata                                                                                                                                              |
| Dataset         | An ordered list of cases, with an id (default: the eval name) and a content hash                                                                                                                             |
| Task            | The thing under test: a function `(input, ctx)` that returns the output or a promise of it                                                                                                                   |
| Trial           | One run of a case: one call of the test body (test form), or one call of the task with its scores (definition form)                                                                                          |
| Test form       | An eval written as tests in the runner's style: `describeEval`, or `describe_eval` in pytest. One test is one case (sections 6 and 10)                                                                       |
| Definition form | An eval written as data, an `EvalDefinition`: a dataset, a task, scorers and the trial fields (`trials`, `verdict`, `earlyStop`, `errorRetries`), for `runEval`, `evalSuite` and `calibrate`                 |
| Scorer          | A function from a case and an output to a score                                                                                                                                                              |
| Score           | A scorer name and version, a value from 0 to 1, a pass flag, a reason and optional data                                                                                                                      |
| Judge           | A scorer that calls a model                                                                                                                                                                                  |
| ModelClient     | The port to a model provider, used by judges                                                                                                                                                                 |
| TrialPolicy     | The fields `trials`, `verdict`, `earlyStop` and `errorRetries`: how many trials a case gets, and how they become one verdict. They are top-level fields of a definition and of the options of `describeEval` |
| Outcome         | `pass`, `fail`, `error`, `skip`, `xfail` or `xpass`                                                                                                                                                          |
| SetCheck        | A check over many cases, for example a pass rate in one slice                                                                                                                                                |
| Event           | A typed record of one step of a run                                                                                                                                                                          |
| Reporter        | A consumer of events                                                                                                                                                                                         |
| RunResult       | What a run returns: the run id, the dataset id and hash, the case results, the check results, a summary, and the errors that reporters threw                                                                 |

## 5. Architecture

```
TypeScript (packages/); every package except core has @trialkit/core as a peer, and the list names the other peers
@trialkit/core             (built)                  no dependencies: types, runEval, startRun, policies, outcomes, stats, set checks, events, the model port, fromStream; subpaths /node (jsonlFile, runFileOpener, readRuns, withDefaultReporters), /util (shared helpers) and /adapter (createSuite and createTestSuite, the shared code of runner adapters)
@trialkit/scorers          (built)                  exact, regex, includes, numeric tolerance, set match, edit distance, a schema check that takes the app's validator (any Standard Schema v1 library)
@trialkit/judge            (built)                  rubric and classifier judges, versioned templates, calibration; subpaths /openai (`openaiModel`: OpenAI, Databricks Unity Gateway, OpenRouter, vLLM and any other OpenAI-compatible server; optional peer openai ^6.0.0 || ^7.0.0) and /ai-sdk (`aiSdkModel`: every provider that the Vercel AI SDK supports; optional peer ai ^6.0.0 || ^7.0.0)
@trialkit/judge/anthropic  (not built)              optional peer @anthropic-ai/sdk
@trialkit/vitest           (built)                  peer vitest ^4.0.0 || ^5.0.0: `describeEval` (the test form) and `evalSuite`
@trialkit/jest             (built)                  peer jest ^29.0.0 || ^30.0.0: `describeEval` (the test form) and `evalSuite`
@trialkit/node-test        (built)                  no other peer (node:test is part of Node.js): `describeEval` (the test form) and `evalSuite`
@trialkit/replay           (built)                  no other peer: `recordingFetch` and `replayFetch`, record and replay of HTTP calls, including JSON bodies and text response streams, in a JSON cassette; subpath /node (loadCassette, saveCassette)
@trialkit/cases            (built)                  case files in YAML and TOML (`{ cases: [...] }`, the fields of a JSON Lines row): subpaths /yaml (`readYamlCases`; optional peer yaml ^2.8.0, YAML 1.2 core schema) and /toml (`readTomlCases`; optional peer smol-toml ^1.4.0)
@trialkit/report-junit     (built)                  no other peer (JUnit XML, one file per run)
@trialkit/report-allure    (later)                  peer allure-js-commons
@trialkit/report-otel      (built)                  peer @opentelemetry/api ^1.0.0 (spans through the app's tracer provider)
@trialkit/report-datadog   (later)                  no other peer (HTTP API)
@trialkit/report-mlflow    (built)                  no other peer (MLflow REST API over fetch: open-source MLflow and Databricks)
trialkit                   (built)                  the CLI, an unscoped package: `trialkit report` (history trends) and `trialkit compare` (two runs)

Python (python/, a uv workspace; PEP 420 namespace `trialkit`)
trialkit-core              (built)                  no dependencies: the types, `run_eval` and `start_run`, policies, outcomes, stats, set checks, events, the console and JSON Lines reporters, canonical JSON, the dataset hash and `read_runs`; `trialkit.core.util` (shared helpers) and `trialkit.core.adapter` (`create_suite`, and `eval_settings` and `create_eval_suite` for the test form: the shared code of runner adapters)
trialkit-scorers           (built)                  dependency trialkit-core only: deterministic scorers
trialkit-cases             (built)                  dependency trialkit-core; `read_yaml_cases` (extra `yaml`: ruamel.yaml, YAML 1.2) and `read_toml_cases` (standard library `tomllib`)
trialkit-judge             (built)                  dependency trialkit-core only: judges, calibration and an OpenAI-compatible client over urllib
pytest-trialkit            (built)                  dependencies trialkit-core and pytest>=8,<10: the adapter `trialkit.pytest` (`describe_eval` and `eval_case`, the test form, with the fixtures `run` and `score`; `eval_suite`) and its plugin, the top-level package `pytest_trialkit` (entry point of the group `pytest11`)
trialkit-model-*           (not built)              one per other provider SDK
trialkit-report-mlflow     (built)                  dependency trialkit-core only (MLflow REST API over the standard library's HTTP client)
trialkit-report-*          (not built)              one per other backend

Shared (spec/)
the event JSON Schema (the JSON Lines record), judge templates as data, and fixtures that both languages test against
```

- One integration package per technology (a model SDK, a runner, a backend), so an app installs only the peers it uses. One package covers every supported major version of its technology; there is no package per major.
- The two languages share contracts, not code. A contract changes in `spec/` first, and both implementations change in the same commit. DeepEval uses the same approach for its judge prompts.
- Each language follows its own conventions: camelCase options objects in TypeScript, snake_case keyword arguments in Python. Event field names come from `spec/` and are the same in both.
- `trialkit-core`, `pytest-trialkit` and `trialkit-report-mlflow` are tested against the shared files in `spec/`: the event schema, the scenarios that pin the runner, the dataset hash and the MLflow request fixtures (section 13). `trialkit-scorers` and `trialkit-judge` provide Python scorers, judges, calibration and a model client. The judge tests share assembled prompt fixtures with TypeScript.

**Package format and runtimes.**

- Each TypeScript package that a CommonJS runner can load ships an ESM build and a CommonJS build, with a conditional `exports` map (`import` and `require`, each with its own types). Jest's ESM support is still experimental in Jest 30.5, and a CommonJS Jest project cannot load an ESM-only package (jestjs/jest#16266). `@trialkit/vitest` and `trialkit` (the CLI) are ESM only (Vitest always loads test files as ESM): their `exports` have the conditions `types` and `default` and no `import` condition, so that TypeScript in a CommonJS project finds them. `scripts/build-package.mjs` builds ESM (`dist/esm`) for every package and CommonJS (`dist/cjs`) for each package that has a `tsconfig.cjs.json`.
- The types resolve under every `moduleResolution`. `node16`, `nodenext` and `bundler` read `exports`. `node10` (TypeScript 5 only; TypeScript 7 removed it) ignores `exports` and reads `types` and `typesVersions`, so each package sets `types` for its root entry, and `typesVersions` points each subpath to its `dist/cjs` declarations: `@trialkit/core/node`, `/util` and `/adapter`, `@trialkit/judge/openai` and `/ai-sdk`, `@trialkit/replay/node` and `@trialkit/report-mlflow/node`. Without the entry, the import fails with TS2307, and with `skipLibCheck` the types that come through it become `any` (every type of `describeEval` in a Jest project). An import of an ESM-only package from a CommonJS project resolves, and TypeScript tells the app to write `import()` (TS1479), except with `module: nodenext` in TypeScript 5.8 or later, which models `require` of ESM. The install test (the CI gate below) checks all of this on the packed tarballs.
- Both builds can load in one process (the dual-package hazard). `isInfrastructureError(value)` reads a value's signals, including its constructor name, without checking class identity (section 6). Run state belongs to a run. The duplicate-suite check keeps declarations per test file in each loaded core copy and releases them when all suites of that file close. The opt-in matcher uses adapter-local trial state: import `evalMatchers` and `describeEval` from the same adapter copy. A matcher from another copy rejects; no global trial registry is installed. `score` needs no lookup.
- `core`, `scorers`, `judge` (with its model clients), `replay`, `report-mlflow` and `report-otel` use only ECMAScript and the web APIs that Node.js, Bun, Deno, browsers and edge workers share: `AbortSignal`, `performance.now`, `TextEncoder`, `TextDecoder`, `crypto.subtle` (for the dataset hash and the judge's prompt hash), `crypto.randomUUID`, `fetch` (the MLflow reporter), and `Request`, `Response` and `Headers` (the replay wrappers, which take the app's `fetch`). Code that needs Node.js (the file system) is in a `/node` subpath export: `@trialkit/core/node`, `@trialkit/replay/node` (cassette files) and `@trialkit/report-mlflow/node` (the uploader). The `/util` and `/adapter` subpaths of core are runtime-neutral too. The runner adapters, `report-junit` and `trialkit` (the CLI) are not in this group: they need their runner or the file system. Biome enforces the rule for the runtime-neutral packages (`noNodejsModules` and denied globals such as `process` and `Buffer` outside `src/node`), and `pnpm smoke` runs the built `@trialkit/core` (with `/node`, `/util` and `/adapter`), `@trialkit/scorers`, `@trialkit/judge` (with `/openai`), `@trialkit/replay` and `@trialkit/report-mlflow` in Node.js, Bun and Deno (`@trialkit/judge/ai-sdk` and `report-otel` need a peer that the root package does not install).
- An adapter's public types are trialkit types only. Its declarations do not reference the peer's types, so a type change between two peer majors cannot break the adapter's public API.
- A peer range lists each tested major (`^4.0.0 || ^5.0.0`), never an open range such as `>=4`. A new peer major gets support in a minor release of the adapter, after the adapter's tests (for a runner adapter, the contract suite) pass on it. An SDK adapter's range starts at the first major that has the APIs it uses and that its tests cover (today `openai ^6.0.0 || ^7.0.0` and `ai ^6.0.0 || ^7.0.0`).
- SDK adapter tests cover `openai` 6.0.0 and 7.0.0 and `ai` 6.0.0 and 7.0.0, as well as the current installed release of each major. They use fake HTTP replies and the SDK's local model implementations; no paid API is called.

**Dependency policy.** Each rule blocks a release:

- No package has runtime dependencies. An adapter declares `@trialkit/core` and its own technology as peers, so the app holds one copy of each.
- Anything the app may also install is a peer: model SDKs, test frameworks, `@opentelemetry/api`, `allure-js-commons`, schema validators. Peer ranges cover every supported major version. A peer that only some entries of a package use is optional: `openai` and `ai` in `@trialkit/judge`, for its `/openai` and `/ai-sdk` entries.
- No exact version pins in a published package.
- No native modules, no per-platform binaries, no `postinstall` scripts.
- No HTTP server, no bundler, no TypeScript loader.
- No global state. The library never registers a tracer provider, patches `fetch` or reads environment variables. The app passes settings in options, and the OpenTelemetry adapter uses the app's own provider.
- An adapter does not import another adapter and does not re-export the exports of its technology peer (Vitest, Jest, `openai`, `ai`). A package re-exports a type of core only when its API returns that type: `@trialkit/scorers` and `@trialkit/judge` export `Scorer`. Core is a peer, and pnpm links a peer only for the package that lists it, so without the re-export `tsc` stops with TS2883 (TS2742 in TypeScript 5) on a file of the app that exports a scorer and emits declarations.
- The Node.js floor is 22.23.4, the minimum for the documentation site's Astro version. Each package sets `engines.node` to `>=22.23.4`, and CI tests that version. `verify-packages` checks that `engines.node` exists, not its value.
- One version for all packages. The npm packages and the Python distributions release together, and the first release is `0.1.0`. `pnpm pack` turns the peer range `workspace:^` into `^0.1.0`, which allows `0.1.x` only (a new minor of core needs a release of every package), and each Python distribution requires `trialkit-core>=0.1.0,<0.2`. From `1.0.0` the ranges are `^1.0.0` and `>=1.0.0,<2`. The constant `VERSION` of `@trialkit/core`, of `trialkit` (the CLI) and of `trialkit-core` equals its manifest; a test of each checks it.
- Each package has the fields that npm shows and that provenance reads: `repository` (with `directory`), `homepage`, `bugs`, `keywords`, and `publishConfig.access: public` (a scoped package publishes as restricted otherwise). Each Python distribution has `[project.urls]` and `keywords`.
- **CI gate** (`pnpm check`, `.github/workflows/check.yml`, on Linux and Windows, at the lowest (Node.js 22.23.4, Python 3.11) and the current (Node.js 26, Python 3.15) versions):
  - `pnpm check` runs, in order: `lint` (Biome, ruff), `typecheck` (tsc, mypy), `build`, `test` (Vitest, the tests of the examples, pytest), `verify:packages`, `smoke`, `parity`, `test:contract`, `check:docs` and `check:changed`.
  - OpenTelemetry compatibility: real SDK import tests use JavaScript 2.0.0 and 2.12.0, and Python 1.45.2. The lowest-runtime legs also run the Python tests and mypy with SDK 1.38.0. Local providers and in-memory exporters require no global registration or network calls; SDKs stay development-only.
  - Baseline SDK tests and typechecks run independently after earlier failures, unless the job is cancelled.
  - Exact tool versions: every workflow pins Node.js, Python, uv, Bun and Deno to exact versions, so that the release of a tool cannot change a run that nobody touched (a new uv made every leg warn that it was outside the `uv_build` range). Dependabot bumps the actions, not these numbers. The uv version is one that each `uv_build` requirement allows (`<0.14` today), and `scripts/test/ci-pins.test.mjs` fails for a version that is not exact or for a uv outside the ranges. The runner images (`-latest`) float. In CI (`CI` set), `pnpm smoke` fails when Bun or Deno is missing and prints the version of each runtime, and the Python tests fail, not skip, when a dev package such as `pytest-xdist` is missing (`python/pytest/tests/test_environment.py`). The wheel test of `pytest-trialkit` builds with the `uv-build` dev package (`--no-build-isolation --offline`), so it needs no index.
  - `scripts/verify-packages.mjs`: no `dependencies`, `optionalDependencies` or bundled dependencies (so a package adds no packages beyond itself, and cannot bring a second copy of a peer), no exact pins, no open-ended peer ranges, no install scripts, `engines.node`, and no peer types in the emitted declarations. Every module that `dist` imports is a peer, a built-in module of Node.js, or a module that a peer supplies (`@jest/globals` comes with `jest`); the scanner of TypeScript reads the JavaScript and the declarations and skips comments. The metadata, `types`, `exports` and `typesVersions` of each package are as the bullets above say, and no README has a relative link (npm cannot follow one; the same rule checks the Python READMEs). All packages have one version, and the Python distributions have it too, with `trialkit-*` requirements of `>=<version>,<next minor>`. Then publint, and `@arethetypeswrong/cli` on the `pnpm pack` tarball (profile `node16`, or `esm-only` for a package without a `require` condition; attw skips `node10`, which the install test covers).
  - Packed declaration matrix (`scripts/install-test.mjs`, run by `verify-packages`): installs all tarballs with `npm install --offline --legacy-peer-deps`. This layout proves declarations, not peer resolution. TypeScript 5.4 and 7 compile with `skipLibCheck: false` under `node10` (5.4 only), `node16` in CommonJS and ESM, `nodenext` in CommonJS, and `bundler`. The app imports every entry, checks inferred `describeEval` input types, and emits scorer and judge declarations. TS1479 is allowed only for an ESM-only package imported by a CommonJS app. A second layout has pnpm-style links and no direct core import. Node.js loads entries with `import` and `require`, except entries whose peers are absent, and runs the installed CLI. Packed core peer ranges must be `^<version>`, with no `workspace:` left.
  - Packed consumer compatibility (the same script): npm installs core and the `node:test` adapter with `--strict-peer-deps`; pnpm installs core and each Vitest/Jest adapter with strict peer checks. Each consumer runs a passing eval and a quality-failing eval, checks runner reports and JSONL verdicts, and refuses unexpected `ai` or `openai` installs. External runners come from locked fixture dependencies copied offline by `pnpm deploy`, not links into workspace dependencies. Deployment trusts the workspace lock's completed supply-chain checks. Installing packed peers uses a fresh metadata cache and permits registry access; it does not bypass peer resolution. Canonical scratch paths prevent Windows path-alias mismatches. No paid API is needed.
  - `scripts/smoke.mjs`: in Node.js, Bun and Deno, loads `@trialkit/core`, `@trialkit/core/node`, `@trialkit/core/util` and `@trialkit/core/adapter` through `import` and `require`, writes a JSON Lines file with `jsonlFile` and reads it back with `readRuns`, calls the util functions, calls `createSuite` on a one-case definition and runs its tests and `close()` with no runner, and checks that a hung task ends in `error` with a `TimeoutError` in a plain process (no test runner keeps it alive). Through `import` and `require` again, it runs the scorers of `@trialkit/scorers` and the judges of `@trialkit/judge` in an eval, `openaiModel` of `@trialkit/judge/openai` on a fake client, and the record and replay of a call through a cassette file, and it loads `@trialkit/report-mlflow` and its `/node` entry.
  - `scripts/parity.mjs` (`pnpm parity`) checks properties, each with a fixed seed (fast-check). A generated value goes to the built `@trialkit/core` and, through one Python process (`scripts/parity/oracle.py`, started with `uv run --frozen`), to `trialkit.core`. The step fails when the two answers differ, and it prints the seed and the smallest case that fast-check found. The properties are canonical JSON, the text of a value, the check of a value in an event, the nesting check, the text of a number, the Wilson interval and the difference of two rates (bit for bit), the class of a thrown value, the dataset hash, the readers of a file and of a folder (odd bytes, line ends, links, file names), and scripted runs, also with a token budget (outcomes, counts, set checks, summary and events; the events of the TypeScript run must match the event schema). It finds what the shared fixtures of `spec/` cannot list: a difference for an input that nobody thought of. It needs `pnpm build` and `uv sync`, and it takes about 8 s.
  - The CI job stops after 30 minutes, and each runner call of the contract suite after 600 s.
  - `scripts/contract.mjs`: the runner contract suite (section 10). The fixtures install the packages as copies (pnpm `injected`), so each package resolves its peers from the fixture, as in an app.
  - `scripts/check-docs.mjs`: the docs name every package, spec file, event type, top-level directory and check step, and each report block of a doc is current. A block sits between `<!-- report:start <name> -->` and `<!-- report:end -->`. `scripts/reports.mjs` (`pnpm docs:reports`) writes it: the output of the built `trialkit report` on the history of an example, formatted as Biome formats the file. The check makes the blocks again and compares. The site shows the same text and adds the HTML report of the history in a frame. The check cannot check prose: `AGENTS.md` has the table of docs to update for each kind of change. It also fails for a path of a local machine (`E:/`, `file:///`, `/home/`, `/Users/`) in a JSON or JSON Lines file of `examples/` or `spec/` (`scripts/local-paths.mjs`): the stack of a recorded error lists the folders, and the user name, of the machine that ran it.
  - `scripts/comparison.mjs` (`pnpm docs:comparison`) generates the README comparison block and `docs/comparison.md` from the dated facts of `docs/comparison.json`, without network access. `check:docs` compares both outputs with the JSON; `pnpm test:comparison` (also included in `pnpm test`) tests rewriting, unverified facts and stale output.
  - `scripts/changed-check.mjs` (`check:changed`): copies `examples/support-triage` into a temporary Git repository, edits one file at a time, and asserts which test files `vitest run --changed` selects: every test file for a prompt change, the evals and tests that read the dataset for a dataset change, one file for a unit test change, the black-box eval but not the component eval for a service change, and none for a README or a recording. A selection that is too narrow lets a regression through unrun, and one that is too wide reruns evals for nothing (section 10). The script needs no Git history, and it leaves the working tree alone.
  - The eval gate (the steps are in [CONTRIBUTING.md](../CONTRIBUTING.md)): on a pull request, the Linux leg at Node.js 26 runs `trialkit compare --fail-on-regression` on the replayed evals of the examples and those of the base commit. Base checkout, installation, build and replay must succeed, baseline runs must exist, and at least one series must compare. Unmatched head series are reported as `notCompared` but do not fail the gate, so new evals and models can land. The `comment` job runs after every leg, has no checkout, may write to the pull request only, and updates one comment. Fork pull requests get no comment. No model call.
  - Workflow rights and secrets: each workflow starts with `permissions: contents: read`, every `uses:` is a full commit SHA, no `run:` script contains `${{ inputs.* }}`, gitleaks scans the whole history, and only the `eval` job of `evals.yml` reads the paid key. [Secrets and CI rights](../CONTRIBUTING.md#secrets-and-ci-rights) has the rest.
- Python: `trialkit-core` has no dependencies. `trialkit-scorers`, `trialkit-judge` and `trialkit-report-mlflow` depend on `trialkit-core` only; `pytest-trialkit` also depends on `pytest>=8,<10`. Python has no peer dependencies, so an adapter declares its SDK as a dependency with a range that covers every supported major version, never an exact pin. The Python floor is 3.11. `pnpm check` runs ruff, `mypy --strict` and pytest on the Python packages, on the lowest and the current Python of the CI matrix. `verify-packages` checks each `python/*/pyproject.toml`: a requirement is a trialkit distribution or the integration of the package, with a lower and an upper bound and no exact pin; the version is the one of the npm packages; `[project.urls]` and `keywords` are there; and the README has no relative link. Wheel tests check the module lists, metadata and packaged templates.

## 6. Core API

Core runs a task against cases, repeats trials, separates quality results from outages, and emits a runner-neutral record. It provides a data definition and a native test form that use one run engine.
`@trialkit/core` and `trialkit.core` share the contracts in `spec/fixtures/scenarios/` (section 13). TypeScript uses camelCase; Python uses snake_case and keyword options.
For members and options, use the [TypeScript core reference](../packages/core/README.md#api-reference), [Python core reference](../python/core/README.md#definitions), and [test-form reference](../packages/vitest/README.md#options-of-describeeval).

| Subsection                                                    | Decision                                                             |
| ------------------------------------------------------------- | -------------------------------------------------------------------- |
| [Forms](#forms)                                               | A definition and a test suite make the same kind of run.             |
| [Test form](#test-form)                                       | Runner tests are cases, while core owns retries and outcomes.        |
| [Definition and lifecycle](#definition-and-lifecycle)         | One portable definition supplies tasks, scorers, and a run boundary. |
| [Values and validation](#values-and-validation)               | Validate at the boundary and hash comparable data.                   |
| [Execution and stopping](#execution-and-stopping)             | Stop work safely and report when a run is incomplete.                |
| [Spans and trajectories](#spans-and-trajectories)             | Record portable agent data without a tracing dependency.             |
| [Comparability and case files](#comparability-and-case-files) | Compare inputs, not test source, and load cases through core.        |
| [Errors](#errors)                                             | Classify infrastructure without relying on SDK identity.             |
| [Streams and utilities](#streams-and-utilities)               | Convert streams and share small runtime-neutral helpers.             |

### Forms

The definition form and the test form make the same events, results, and reporter input.

- **Definition form:** `EvalDefinition` holds a dataset, `task`, scorers, set checks, and the four trial fields at its top level. It has no `policy` key. `runEval` runs it in a script; `evalSuite` runs it in a test runner; `calibrate` reuses its parts.
- **Test form:** `describeEval` is the primary form. It declares cases in the runner's style: TypeScript adapters use `describeEval`; pytest uses `describe_eval`. The body of each declared test supplies that case's trials.
- **Shared semantics:** policy, early stop, verdicts, filters, budgets, reporters, labels, and events come from the same engine. A reader can process a test-form run as it processes a definition-form run.

### Test form

The test form maps one runner test to one case while core controls trials, timeouts, and outcome rules.

For exact `describeEval` options, marks, and runner-specific limits, see the [Vitest reference](../packages/vitest/README.md#the-tests) and [pytest reference](../python/core/README.md#the-test-form).

| Rule                               | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run boundary                       | One `describeEval` call is one eval and one run. `RunStarted` occurs when its first test starts; `RunCompleted` occurs in its closing hook.                                                                                                                                                                                                                                                                                                                                                          |
| Cases and marks                    | Tests declare ordered cases. A case id is non-empty, unique, and cannot be `set checks` when checks exist. `it.for(rows)` makes one case per row, expands `$key` or `$a.b` in its name, and takes row marks from `tags`, `metadata`, `skip`, and `xfail`.                                                                                                                                                                                                                                            |
| Declaration                        | `describeEval` validates immediately. It rejects unknown keys with a useful suggestion, invalid marks, no cases, `it.for([])`, an async declaration callback, and calls to `it` after the callback returned. Load data before declaration.                                                                                                                                                                                                                                                           |
| Trial body                         | Core invokes the body once for each counted trial and permitted error retry, with a new context. Return or resolve to pass; `ctx.skip(reason)` skips the case; a thrown value follows the shared classifier. Misuse wins before a body throw: refused runner feature, unawaited call, rejected core call, then the body error.                                                                                                                                                                       |
| `run(input)`                       | It calls the task with the trial context and returns the raw output. Both forms record a reserved `run` attachment: JSON output stays JSON, other output becomes `describeValue` text, and a task throw has no output. `ctx.attach` cannot use the name. Inputs must be JSON; the first input fixes the case input across trials; later calls in one trial are steps that comparison ignores. A normal task throw can reach and be caught by the body, but an infrastructure error remains an error. |
| `score(scorer, output, expected?)` | It supplies the case id, marks, latest `run` input, and expected value, then records the scorer's own name and version. A judge also records its template, prompt hash, and model (section 8). A bad result is misuse; an infrastructure throw errors the trial; another scorer throw becomes a failed score. A non-passing score throws, but a body may catch that error and pass while the recorded score remains. A trial cannot record a duplicate scorer name or `assert`.                      |
| Awaiting and selection             | An unsettled `run` or `score` makes the trial an error and cannot start work after the trial ended. Each pass or fail records `assert@1`; an error records no score. `it.only` and `it.skip` are runner selection, so excluded cases can make checks partial. A `skip` mark instead records a skipped case and leaves it out of checks.                                                                                                                                                              |

Classification does not depend on an assertion-error class, so it works across realms and package copies; pytest uses the same rule. An infrastructure error cannot become a pass because the body caught it.

### Definition and lifecycle

The definition form exposes one portable evaluation contract and a small adapter boundary.

| Area                      | Contract                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Definition                | An eval has a non-empty name, a non-empty ordered dataset, a task, and at least one uniquely named scorer. `dataset.id` defaults to the eval name but does not change the dataset hash. Cases have unique non-empty ids and may carry `expected`, tags, metadata, `skip`, or `xfail`; a decided fail becomes `xfail`, and a decided pass becomes `xpass`. |
| Task, scorer, and context | A task may return a value or promise. Scorers have a non-empty name and version; change the version when scoring logic changes. `TrialContext` provides the case id, one-based trial number, cancellation, trace id, JSON attachments, finished spans, usage, metrics, and `skip`. The last metric value for a name wins.                                 |
| Inference                 | Dataset and task types infer `I`, `O`, and `E`; `NoInfer` stops a scorer factory from widening them. A normal TypeScript call needs no generic arguments and requires TypeScript 5.4 or later.                                                                                                                                                            |
| Run boundary              | `startRun` validates, hashes the dataset, emits `RunStarted`, and returns a `Run`. A case id can start once. `runCase` accepts a case-only signal; `finish()` is idempotent, evaluates checks, emits completion, and closes reporters. `runEval` can run cases concurrently while trials of one case stay sequential.                                     |
| Results                   | `RunResult` keeps ordered cases and checks, summary, hashes, and non-fatal reporter errors. The result types and fields are in the [core results reference](../packages/core/README.md#results); reporter errors never change an outcome.                                                                                                                 |

`runEval` always finishes and closes reporters. If `filter` throws, it stops new work, records `stoppedBy: 'error'`, finishes, then rethrows. `runCase` does the same for that case without an event for it. A rejected call to `runCase`, such as a duplicate or a call after `finish()`, does not mark the run.

### Values and validation

Core validates data before work starts or an event is written, so a typo cannot silently change an eval and a reporter never receives an invalid value.

| Area                    | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Definitions and options | Validation checks names, unique scorer/check/case names, case marks, labels, policy, limits, and runner options. Unknown fields name the closest valid field; `policy` is explicitly rejected because trial fields belong at the definition top level. Omitted or `undefined` options use their documented defaults.                                                                                                                                     |
| Policy                  | Only `trials`, `verdict`, `earlyStop`, and `errorRetries` become `RunStarted.policy`. A verdict is `all`, `majority`, or a valid reachable `atLeast`; `earlyStop` is boolean. `rate()` accepts only `cases` or `trials`.                                                                                                                                                                                                                                 |
| Dataset identity        | The dataset hash is `sha256:` plus canonical JSON of each case id, input, expected value, tags, metadata, `skip`, and `xfail`; it excludes the dataset id. Absent or null optional fields and empty tags or metadata are omitted. A changed skip or xfail mark changes the hash.                                                                                                                                                                         |
| JSON values             | Inputs, expected values, metadata, config, attachments, and score/check data follow the shared JSON rules: finite double semantics, canonical key order for hashes, and a 500-level limit. Dataset and config hashes reject lone surrogates; event values escape them. [The core reference](../packages/core/README.md#json-values) and shared [value contract](../spec/README.md#values-that-are-not-json) define the exact accepted values and errors. |
| Run config              | `config` is a plain JSON snapshot of settings under test, not a setting that trialkit stores, edits, or applies. `undefined` omits it, while `{}` is a config. `RunStarted` retains caller key order and also records a canonical hash; keep secrets out of it.                                                                                                                                                                                          |
| Event payloads          | `ctx.attach` and score/check data validate at the call site. A bad value is misuse and becomes an error there, rather than reaching a reporter. [Event-value rules](../spec/README.md#values-in-events) define their depth and surrogate difference.                                                                                                                                                                                                     |

### Execution and stopping

Core runs work concurrently only where it cannot change a case's trial order, and it records every stop that prevented work.

| Area                | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scorers             | After a task returns, its scorers start together. A task throw produces no scores. An invalid score is an error; a non-infrastructure scorer throw records a failed score; an infrastructure throw ends the trial in error and aborts siblings that observe the signal. The event retains the error name, message, stack, and up to three cause links.                                                                                                   |
| Usage               | `addUsage` accepts AI SDK v6/v7 totals, including nested details; `withUsage` records usage without changing task output. Counts round, USD cost does not, and unknown optional fields stay absent. `usageBy` appears only when a scorer reports usage. Usage before `ctx.skip` still counts, although that trial has no completion event.                                                                                                               |
| Time and guards     | `trialTimeoutMs` defaults to 120000 ms because adapters disable their own timeouts. `runTimeoutMs` starts at `RunStarted`; `maxErrors` includes retries. Their guards abort active trials, prevent new work, and end before set checks and reporter closing.                                                                                                                                                                                             |
| Signals             | A run signal errors active trials and skips unstarted cases; a started case without a verdict errors. A case-only signal has the same effect only on that case, and a pre-aborted one skips it. A case signal is not a run stop cause.                                                                                                                                                                                                                   |
| Budget              | `tokenBudget` counts reported input plus output tokens. Active trials finish, so concurrency can overshoot by about one trial per active case. It stops new trials and makes an incomplete case skip. An adapter fails its closing suite when a budget was set but the task reported no usage.                                                                                                                                                           |
| Summary and closure | The first stop cause wins and `stoppedBy` appears only when it changed what ran. `ok` is false for no verdict, any failure or error, a guard that stopped work, or a runtime-partial check; a selected subset can still pass. `xfail` and `xpass` are verdicts but do not otherwise fail the run. After a trial ends, later context writes do nothing; after `finish()`, events are dropped and no trial starts. Core does not record transport retries. |

Set checks use the same result validator. A thrown `where` or infrastructure `evaluate` ends the check in error; another `evaluate` throw ends it in fail. A partial check follows `partialChecks`. A guard that reaches its limit after all work has a verdict does not set `stoppedBy`.

### Spans and trajectories

Core records finished agent operations as data; it does not import OpenTelemetry, read a global tracer, or join production tracing.

- `ctx.span` validates a finished span and exposes recorded spans through `ctx.spans`. Parents precede children; `toolCalls` / `tool_calls` and `modelCalls` / `model_calls` preserve record order. The [agent-span contract](../spec/README.md#agent-spans) sets fields, limits, and JSON rules.
- `@trialkit/core/otel` and `trialkit.core.otel` import explicitly collected finished spans from one trace. An optional origin makes times trial-relative; without one, times are omitted. They order parents first, detach missing parents, and ignore resources, events, and links. `@trialkit/core/ai-sdk` converts completed AI SDK results without an AI SDK runtime dependency.
- `@trialkit/report-otel` exports recorded spans to an app-owned telemetry pipeline. Test collection stays separate from production tracing.
- Trajectory checks use recorded order: `toolPolicy` / `tool_policy` require an active restriction and can forbid tools, limit calls, and reject repeated identical calls; `trajectoryJudge` / `trajectory_judge` uses `trajectory.v1` only when the caller chooses to send captured messages and tool content. Missing spans are misuse. Recorded order does not prove that a tool result was used semantically.

### Comparability and case files

The test form identifies what it ran without pretending that a test source file is a comparable input.

- At run start, a test-form dataset hash covers declared case ids and marks, not arbitrary `it.for` row values. When the first `run` input is known, `CaseCompleted.inputHash` is `sha256:` plus its canonical SHA-256 hash. Definition-form cases record the same hash from their input. `compare` compares a case only when both hashes match.
- These hashes do not cover expected values or assertions in a test body, body source, direct task inputs outside `run`, task code, prompts, or models. Labels record the latter. Changing a body does not change `assert@1`.
- `readCases` / `read_cases` streams one UTF-8 `.jsonl` or `.csv` file into ordered cases. JSON Lines has one case object per line; CSV requires `id,input`, supports optional `expected,tags`, and uses other columns as string metadata. The reader reports the first bad physical line or row. The loaded cases hash as inline cases and do not include the file path. TypeScript keeps the loader in `@trialkit/core/node`; Python exports its twin from core. See the [TypeScript file reference](../packages/core/README.md#cases-from-a-file) and [shared file contract](../spec/README.md#cases-from-a-file).

### Errors

Core uses one bounded classifier to keep unavailable infrastructure out of quality rates.

| Subject                   | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Error or fail             | An infrastructure value is an `error`: it leaves pass rates and may use `errorRetries`. Any other throw from a task, scorer, set check, or test body is a quality `fail` whose message is its reason. Misuse is also an error.                                                                                                                                                                                                                      |
| Infrastructure classifier | `isInfrastructureError` recognizes the infrastructure brand, timeout/abort/connection names, exhausted SDK retries, HTTP 400–599 status, known network codes, and `TypeError: fetch failed`. It follows `cause`, `lastError`, and `errors` breadth-first for at most three links and 64 values, never throws, and records only a three-link cause chain. The full shared list is in [error classification](../spec/README.md#error-classification). |
| Cross-language rule       | The TypeScript classifier uses structural names rather than SDK imports or `instanceof`, so it works across realms and package copies. Python applies matching class, network, status, and cause rules. An integral `503.0` is 503 in both languages.                                                                                                                                                                                               |
| Marking an outage         | Code that recognizes an outage without a known signal throws `infrastructureError(message, { cause })`; a judge does this for its own model calls.                                                                                                                                                                                                                                                                                                  |
| Misuse and brands         | Invalid inputs, scorer values, context calls, unawaited test-form calls, and incompatible runner features are misuse errors, not infrastructure errors. `infrastructureError` has enumerable `trialkit: 'infrastructure'`; runner-facing error cases use non-enumerable `Symbol.for('trialkit')`. The classifier reads both. `ctx.skip()` uses `trialkit: 'skip'` and becomes a skip.                                                               |

### Streams and utilities

Core converts streams into tasks and keeps cross-package helpers in one runtime-neutral subpath.

| Tool                          | Contract                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fromStream(stream, collect)` | It records `firstChunkMs`, collects async chunks in order, and leaves total latency in the trial duration. On cancellation it calls the source's `return()` without waiting for it. A synchronous iterable is invalid.                                                                                                                                                                               |
| `@trialkit/core/util`         | The root entry does not export these helpers. The subpath provides canonical JSON, SHA-256, total value and error descriptions, cross-realm plain-object detection, and `misuseError`, a `TypeError` that ends a trial as an error. Python provides matching utilities and `js_number`. See [streaming](../packages/core/README.md#streaming) and [utilities](../packages/core/README.md#utilities). |

## 7. Trials, outcomes and statistics

**Outcomes**

- `pass` and `fail`: the scorers decided (definition form), or the body did (test form: it returned, or it threw). A thrown value is a `fail` unless it is about infrastructure (section 6). So a parser that refuses the reply of the model, a `TypeError` in the app and a failed assertion lower the pass rate.
- `error`: the task, a scorer, the test body or a judge threw a value about infrastructure (the signals, including SDK timeouts and exhausted retries, are in section 6). A mistake in the use of trialkit is an `error` too. This is not a quality result. A case also ends in `error` when its counted trials did not decide the verdict and no more trial starts. The causes, each with its own reason:
  - The errors used up `errorRetries`. The reason is the error of the last trial, `<name>: <message>`. An abort that ended the last retry shows as `AbortError: ...`.
  - The policy wanted another trial, and an abort or `finish()` kept it from starting. The reason names the cause: `run aborted before the verdict` (the run signal; `stoppedBy` is `'signal'`), `case aborted before the verdict` (the signal of `runCase`; no `stoppedBy`) or `run finished before the verdict` (`finish()` ended the run while the case ran; nobody records that result). `; last error: <name>: <message>` follows only when the last recorded trial ended in `error`. An earlier error that a later trial superseded is not in the reason: an `error` trial, then a `pass` trial, then an abort gives the cause alone. A trial that failed adds no `last error`.
- `skip`: the case did not run to a verdict: a `skip` mark, `filter`, an aborted run or case, the token budget, a run guard, or `ctx.skip(reason)` stopped it. Unstarted guard cases use `run timed out after <n> ms` or `error limit of <n> reached`; an open verdict can add `before the verdict` (below).
- `xfail` and `xpass`: the case is marked as known-failing. It failed as expected, or it now passes. An `xpass` tells you to remove the mark.

**Trial fields (`TrialPolicy`)**

```ts
export type Verdict = 'all' | 'majority' | { atLeast: number };

export interface TrialPolicy {
  trials?: number; // default 1: most trials per case that count toward the verdict
  verdict?: Verdict; // default 'all'
  earlyStop?: boolean; // default true: stop when the remaining trials cannot change the verdict
  errorRetries?: number; // default 0: extra trials for `error`; they do not count toward trials
}
```

`EvalDefinition` and the options of `describeEval` extend `TrialPolicy`, so the fields are written at their top level (`{ name, dataset, task, scorers, trials: 3, verdict: 'majority' }`). There is no `policy` key: it throws. The `RunStarted` event keeps the resolved fields under its `policy` key.

- Transport retries (429, 5xx, a reset connection) belong in the model client or the task. The trial does not record them (not built); they are not trials.
- An `error` trial never counts as a pass or a fail. The case ends in `error` when its `error` trials stop it (more than `errorRetries` of them, or an aborted run) before the counted trials decide the verdict. If they already decided it, the verdict stands: with `verdict: 'all'`, `trials: 3` and `earlyStop: false`, a `fail` followed by an `error` is a `fail`.
- `errorRetries` retries only `error` trials, which are infrastructure problems (an outage, a rate limit, a judge reply that does not read). A value that the task or a scorer throws and that is not about infrastructure is a `fail`: it counts toward `trials`, so it is never retried. Another trial is what `trials` is for.
- Run guards do not change a decided verdict. When a guard prevents a wanted trial while the verdict is open, the case skips with `<cause> before the verdict`, unless errors already exhausted `errorRetries`, in which case it remains an error. Set checks over missing or skipped cases follow `partialChecks`, default `skip`. `run-timeout.json` and `max-errors.json` pin both languages.
- `earlyStop: false` gives a fixed number of trials per case, unless errors end the case first (with the default `errorRetries: 0`, one `error` trial ends it). Use it to measure pass rates and to compare two versions, with `errorRetries` set for flaky infrastructure.
- `{ atLeast: n }` needs `n` passes. `n` is an integer from 1 to `trials`; section 6 lists the errors.
- `ctx.skip(reason)` (`pytest.skip(reason)` in pytest) ends the case, and the counted trials decide what it ends in. While they have not decided the verdict, the case ends in `skip` with the reason of the call, and it keeps the counts of the trials that ran (`passes`, `failures` and `errors` can be more than 0). Once they have decided it, with early stop or without, the case keeps its verdict: a decided failure does not become a skip, and a case that early stop would have ended in `fail` ends in `fail` with `earlyStop: false` too. A case that the token budget stopped before its verdict also ends in `skip`, with the counts of its trials.
- The trial that called `ctx.skip` is not counted, has no `TrialCompleted` event, and starts no later trial. Its tokens count toward `summary.usage` and `tokenBudget`. It never sets `stoppedBy`, and it is never an `error` trial. `spec/fixtures/scenarios/skip-after-verdict.json` pins the rule in both languages.

**What a majority verdict tells you**

A majority verdict per case is a smoke signal, not a measurement: a case with a true pass rate of 70% passes a majority of 3 in 78% of the runs, and a majority of 5 in 84% (the [guide](guide.md#what-a-majority-verdict-tells-you) has the table). To compare two versions, run a fixed number of trials and compare the rates with intervals.

**Stats in core**

- `wilson(passes, n)`: the 95% interval of a pass rate, as `{ low, high }`. Example: 19 of 20 gives 76% to 99%. With `n = 0` it is `[0, 1]`.
- `rateDifference(a, b)`: the difference of two rates `{ passes, n }`, as `{ difference, low, high }`, with an interval (Newcombe). It takes `sqrt(x*x + y*y)` where the method has a root of two squares, not `Math.hypot`, which rounds differently from `math.hypot` of Python in the last bit. So Python's `rate_difference` gives the same bits (`spec/fixtures/rate-difference.json`, the block `exact`).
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

Status: built (`@trialkit/judge` and `trialkit-judge`). The source of truth for prompts is `spec/judge-templates/`; both implementations test assembled prompts against `spec/fixtures/judge-prompts/`.

`trajectoryJudge({ model, rubric, name?, expected?, temperature? })` and `trajectory_judge(...)` grade recorded spans instead of the task's final output. The default name is `trajectory`; the scorer version is `trajectory@1`. The versioned template treats transcript content as untrusted data. The judge sends selected GenAI message, model and tool attributes, preserving span order and parents; it omits times and unrelated attributes. It reuses the rubric judge's reply parser, model-error handling and scorer usage attribution. Redact before recording spans.

- A judge is a scorer that calls a `ModelClient` (section 9). `rubricJudge` decides whether an output meets a rubric, and gives a pass flag and a reason. `classifierJudge` picks one label from a fixed list; each label has a score from 0 to 1.
- In the test form, `await score(judge, output, expected?)` runs a judge in a trial (section 6). Its `input` picker gets the input of the latest `run` call of the trial, and its `expected` picker gets the `expected` argument. A judge decides `pass` itself (the reply of a rubric judge, the `pass` option of a classifier), so there is no threshold argument.
- The prompt is versioned data, not code. A template is a JSON file in `spec/judge-templates/`, named `<id>.v<version>.json` (`rubric.v1.json`, `rubric.v2.json`, `classifier.v1.json`, `classifier.v2.json`). `@trialkit/judge` ships a copy as code (`rubricV1`, `rubricV2`, `classifierV1`, `classifierV2`), because an installed package cannot read `spec/`; a test fails when the copy differs from the files. A released version never changes: a new text is a new version. `loadTemplate(data)` checks a template of your own (a parsed JSON file) and returns it.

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

- `system` and `user` have the placeholders `{{input}}`, `{{output}}`, `{{expected}}`, `{{rubric}}` and `{{context}}`, and in a `choice` template `{{choices}}`. Rendering is one pass of text replacement, with no logic. `spec/judge-templates/README.md` is the contract that every implementation follows.

```ts
export interface JudgeOptions<I, O, E> {
  name?: string; // default 'rubric' or 'classifier'
  model: ModelClient;
  rubric: string; // the criteria; it goes into the system prompt
  template?: JudgeTemplate; // default rubricV1 or classifierV1; with `context`, rubricV2 or classifierV2
  input?: (input: I) => string; // picks the input that the judge sees; default: the case input; a non-string becomes JSON
  output?: (output: O) => string; // default: the output; a non-string becomes JSON
  context?: (evalCase: EvalCase<I, E>, output: O) => string | undefined; // background that the output is checked against, for example retrieved sources; default: none
  expected?: (expected: E) => string | undefined; // picks the reference answer; not called for a case without `expected`; default: the expected value when it is a string, else none
  temperature?: number; // from 0 to 2; default: none, so the request has no `temperature` and the model uses its own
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
- **Context.** A judge that grades faithfulness needs the sources that the answer should rest on. The `context` picker takes the case and the output of the task, and its text goes into a `<context>` tag of the user prompt, apart from the output, so the judge does not grade it. With `context`, the default template is version 2 (`rubric.v2`, `classifier.v2`: version 1 plus the `<context>` tag and `{{context}}`). Without it, the judge uses version 1, and nothing changes in its prompt or hash. The score records `rubric@2`, and the prompt hash covers the system prompt that describes the context. An option and a template that do not fit (`context` with a template that has no `{{context}}`, or a template with `{{context}}` and no `context`) throw when you create the judge.
- **What the judge sends.** The judge sends only what you name, because it calls a paid model. The default `expected` sends the expected value of the case when it is a string. A value that is not a string (a number, an object, a list) is not sent: the prompt shows `(none)`. To send one, give an `expected` picker that returns text.
- **Temperature.** A number from 0 to 2. The default is none: the request has no `temperature` field, so the model runs at its own temperature. Anything else (`null`, `NaN`, `Infinity`, a number out of range) throws a `RangeError` when you create the judge. A fixed temperature lowers the variance of the verdicts, but some models reject one: the OpenAI gpt-5 models answer `temperature: 0` with HTTP 400. Set it only for a model that accepts it. Calibrate and compare with the same setting.
- **Strict reply.** The judge reads `reply.json` when it is an object. Otherwise it parses `reply.text` as JSON, after it removes one surrounding ` ```json ` fence. The object must have exactly the fields of the template, with the right types: `reason` (a string) and `pass` (a boolean), or `reason` and `label` (one of the `choices`, with the same case). Nothing else is accepted: no prose around the JSON, no other fence, no extra field, no string `"true"`. Anything else throws `infrastructureError('judge reply unreadable: …')`, so the trial ends in `error`, never in `pass` or `fail`; `errorRetries` retries it. Lenient parsing must not turn an unreadable reply into a pass.
- **A failed model call is an `error`.** The judge wraps every rejection of its own model call (an HTTP error, an abort, a plain `Error` from a custom `ModelClient`) as `infrastructureError('judge model call failed: <message>', { cause })`, so the trial ends in `error`, whatever shape the error of the client has, and `errorRetries` retries it. A picker or a `pass` callback that throws is the user's code in a scorer, not a model call: it gives a score that does not pass (section 6).
- **The score.** `name` is the `name` option. `version` is `<template id>@<template version>`, for example `rubric@1`. `value` is 1 for a pass and 0 for a fail (a classifier: the score of the label). `pass` and `reason` come from the reply. `data` is `{ judge: { model, replyModel, template, promptHash }, label? }`: `model` is the `id` of the `ModelClient`, `replyModel` is the model that answered, `template` is `<id>@<version>`, and `promptHash` is `sha256:` plus the SHA-256 of the rendered system prompt. When one of them changes, verdicts do not compare, and `trialkit compare` warns about it (section 11).
- Each call adds the token usage of the reply to the trial (`ctx.addUsage`), also when the reply is unreadable, so `usage` and `tokenBudget` count it.
- There is no response cache: each trial calls the model again, so repeated trials also measure the variance of the judge. A cache hides variance. One for scorer development would have to be an explicit option; none exists.
- `calibrate(judge, labeled, { concurrency?, signal?, trialTimeoutMs? })` runs the judge on outputs that people labeled. Each item is `{ evalCase, output, label }`. The `label` is the human decision: a boolean for a rubric judge (does the output pass?) or a string for a classifier. (`expected` is the reference value of a case; the human decision has its own word.) `calibrate` runs on `runEval`, so the cases must be JSON values with unique ids, there must be at least one, and each judge call has a trial timeout (default 120 s). `concurrency` is the number of judge calls at the same time (default 4). The report has `n` (the cases that were scored), `agreement`, Cohen's `kappa`, `confusion[human][judge]`, `disagreements`, `errors` and `usage`. A case where the judge threw, timed out or called `ctx.skip` is in `errors`, with its `caseId` and a message, and not in `n`. Kappa is `NaN` when judge and human used one label for every case. When `signal` aborts, `calibrate` rejects with the reason of the signal, because a report over the cases that the abort cut short would mislead. Treat a judge with no calibration result as advisory.
- Not built: a template that matches promptfoo's llm-rubric prompt and verdict rules, so that a team that leaves promptfoo keeps comparable verdicts. It waits for the license question (section 14). A template that copies another tool's prompt keeps the source's license notice.
- Use a judge for free text only. For a class, extracted fields or numbers, use deterministic scorers.
- Python exports `rubric_judge`, `classifier_judge`, `load_template`, the four built-in templates and `calibrate`. It uses `pass_label` for the classifier callback and cancels the calling asyncio task instead of passing an `AbortSignal`. It ships copies of the template JSON files in its wheel and checks them against `spec/`.

## 9. Model port

Status: built (`ModelClient` and `fromFunction` in `@trialkit/core`; `openaiModel` and `aiSdkModel` in the subpaths `@trialkit/judge/openai` and `@trialkit/judge/ai-sdk`). Python provides `ModelClient`, `from_function` and `openai_model` in `trialkit.judge`.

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

- `openaiModel` (`@trialkit/judge/openai`): `openaiModel({ client, model, id?, maxOutputTokensParam? })` calls Chat Completions through the app's `openai` client (v6 or v7). The `baseURL` of the client selects the server: OpenAI, Databricks Unity Gateway, OpenRouter, vLLM, Ollama or another OpenAI-compatible server. The default id is `<server>:<model>`, and the server comes from the host of the `baseURL`: `openai` for api.openai.com, `openrouter` for openrouter.ai, `databricks` for a Databricks workspace (`*.databricks.com`, `*.azuredatabricks.net`), else the first label of the host. A client without a `baseURL` gives `openai`. Set `id` to name the server yourself.
- `aiSdkModel` (`@trialkit/judge/ai-sdk`): `aiSdkModel({ model, id? })` calls `generateText` of the Vercel AI SDK (`ai` 6 or 7). `model` is an AI SDK language model, or a model id string that the default provider of the AI SDK, the AI Gateway, serves. The id is optional. The default is `<provider>:<model id>`, where the provider is the part of the `provider` of the model before the first dot (`anthropic('claude-haiku-5.5')` gets `anthropic:claude-haiku-5.5`), and `gateway:<model>` for a string. Set `id` to name another route, for example `bedrock:<model>`. The adapter reaches every provider that the AI SDK supports, Anthropic and Amazon Bedrock included.
- Both adapters throw a `TypeError` when you create them with a `model` or an `id` that is empty or not a string. `openaiModel` also throws one when the `baseURL` of the client has no host and no `id` is set.
- `fromFunction(id, generate)` wraps any other client, and makes a fake model in a test.
- Not built: the OpenAI Responses API in `@trialkit/judge/openai`, and `@trialkit/judge/anthropic`.
- The model clients are subpaths of `@trialkit/judge`, not packages of their own. Both take the app's own SDK as an optional peer of that package and describe it with a small local type (`OpenAIChatClient`, `AiSdkLanguageModel`). They add no retries and no streaming: the SDK owns transport retries. An SDK error (a timeout, a 429 or 5xx after the SDK's retries, an abort) is thrown. A judge wraps it, so the trial ends in `error` (section 8).
- With a `jsonSchema`, an adapter asks the provider for structured output and sets `json` when the reply text parses. When the text is not JSON, `json` stays unset and `text` keeps the raw reply: the judge decides what an unreadable reply means.
- Only judges and model-based scorers use the port. The task calls the app's own client, so the eval tests the app's real call path.
- A reply's `usage` goes to the trial: a judge calls `ctx.addUsage`, so a reporter can add up the cost, and the token budget (`tokenBudget`, section 6) can stop a run.
- Python's `openai_model` calls OpenAI-compatible Chat Completions with `urllib`. It takes `base_url`, `api_key` and `model`, with a finite request deadline of 120 seconds by default, and follows no redirects. It hides the key in `repr`. Cancellation propagates through asyncio; Python cannot force-stop a blocked daemon worker, and the socket timeout limits inactivity rather than the lifetime of that thread.

**Databricks Unity Gateway.** A judge can call a governed model service, so judge calls get the gateway's permissions, rate limits, guardrails and usage tracking. The gateway speaks the OpenAI-compatible Chat Completions API. `openaiModel` reaches it with an `openai` client whose `baseURL` is the gateway:

```ts
const client = new OpenAI({ apiKey: token, baseURL: `${host}/ai-gateway/mlflow/v1` });
const judgeModel = openaiModel({
  client,
  model: 'system.ai.claude-sonnet-4-5',
  maxOutputTokensParam: 'max_tokens',
});
```

- There is no Databricks package: `@trialkit/model-databricks` and `trialkit-model-databricks` are dropped, because the gateway is OpenAI-compatible. Python's `trialkit.judge.openai_model` accepts the gateway's `base_url` and token.
- The client id is `databricks:<model service>`, for example `databricks:system.ai.claude-sonnet-4-5`: `openaiModel` takes `databricks` from the host of the workspace. A judge score records this id, so a change of the model service behind a judge shows in `compare`.
- Authentication comes from the app, which gives the token to the `openai` client. The adapter does not read `DATABRICKS_TOKEN` or a Databricks config file.
- Databricks documents `max_tokens` for this API, so the example sets `maxOutputTokensParam: 'max_tokens'`.
- The gateway's usage records (`system.ai_gateway.usage`) and the trial usage events are separate. A reporter can join them on the request time and the model service.
- CI runs this path against a fake `fetch` only. A person checks a live workspace by hand before a release.

## 10. Runner adapters

Each runner has one adapter package (section 5): `@trialkit/vitest`, `@trialkit/jest` and `@trialkit/node-test`. `pytest-trialkit` is the Python twin (see Python and pytest below). Each adapter has both forms of section 6: `describeEval`, the test form, and `evalSuite(definition)`, the runner form of a shared definition.

**The test form.** In Vitest:

```ts
// classify.eval.test.ts
import { exact } from '@trialkit/scorers';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { classify } from '../src/classify'; // the app's code: (text, { signal }) => Promise<string>
import { tickets } from './tickets'; // [{ id, input, expected, tags? }, ...]

describeEval('classify', { task: classify, trials: 3, verdict: 'majority' }, (it) => {
  it('double-charge', async ({ run }) => {
    expect(await run('I was charged twice.')).toBe('billing');
  });

  it('crash', { tags: ['regression'] }, async ({ run }) => {
    expect(await run('I see an error on upload.')).toBe('bug');
  });

  it.for(tickets)('$id', async ({ input, expected }, { run, score }) => {
    await score(exact(), await run(input), expected);
  });
});
```

- `task: classify` needs no wrapper: the trial context has `signal`, so a function `(input, { signal })` is a task as it is. `run` passes the trial context, so the app's model call stops when the trial ends.
- `vitest run` shows one test per case, `-t crash` runs one case, and `vitest run --changed` runs the file again when `classify` changes, as for any test.
- Jest: import `describeEval` from `@trialkit/jest`, and `expect` from `@jest/globals` or the globals. The rest of the file is the same.
- node:test: import `describeEval` from `@trialkit/node-test`, and assert with `node:assert`:

```ts
// classify.eval.test.ts, node:test
import assert from 'node:assert/strict';
import { describeEval } from '@trialkit/node-test';
import { classify } from '../src/classify';
import { tickets } from './tickets';

describeEval('classify', { task: classify, trials: 3, verdict: 'majority' }, (it) => {
  it('double-charge', async ({ run }) => {
    assert.equal(await run('I was charged twice.'), 'billing');
  });

  it.for(tickets)('$id', async ({ input, expected }, { run }) => {
    assert.equal(await run(input), expected);
  });
});
```

- `it.for` is the table form in every adapter, with the signature of Vitest's `test.for`: `(row, ctx)`. Jest's own `it.each` passes the fields of an array row as separate arguments, which leaves no fixed place for the context, and node:test has no table form.

**Why `describeEval` passes its own `it`.** This is the shape of vitest-evals 0.17 (section 2). Less intrusive shapes cannot run a body as trials in both Vitest 4 and 5:

- A plain Vitest `it` inside `describeEval`. Vitest calls a test function once, and neither major has a public way to wrap it: Vitest 5 removed `vitest/suite`, and `aroundEach` is not in Vitest 4.0 and runs the test once.
- A `test.extend` fixture that gives `run`. The `use()` of a fixture runs the test once, so the repeats would have to come from Vitest's `retry` or `repeats`. These cannot express `majority` or `atLeast`, cannot keep an `error` apart from a `fail`, and give one result for each test.

So the callback gets an `it` that runs the body as the trials, as in vitest-evals, and this is the recommended shape (the example above). trialkit is less intrusive in the other parts:

- No harness. `task` is the app's function as it is. vitest-evals needs a harness object: `createHarness` with normalized events, or a harness package for each agent runtime.
- `run` returns the task's output, not a `HarnessRun`: `expect(await run(input))`, not `expect(result.output)`.
- No setup file and no type augmentation: `score` comes from the test context (below).
- No custom reporter, config or environment variable to see a result: the trial counts are annotations in Vitest's own reporters, and each run is recorded to `eval-results/` with no option.
- Vitest 4 and 5, and the same shape in Jest, node:test and pytest.

**Scores in a test.** The primary form in every runner is `await score(scorer, output, expected?)` from the test context (in pytest, the `score` fixture). It needs no setup, and its types come from trialkit. Vitest and Jest also export opt-in `evalMatchers`: register them with `expect.extend(evalMatchers)` and write `await expect(output).toPass(judge, expected?)`. The matcher uses the same score pipeline, records and failures. It rejects outside a running trial of `describeEval`, after that trial ends, and with `.not`. It is not the primary form, because:

- A package must not patch the shared `expect` (section 5), so the app registers the matcher.
- The app must augment the runner's `Matchers` type. Each adapter README shows the declaration; the package does not publish runner-specific type augmentation.
- The adapter binds the body to its trial with a private `AsyncLocalStorage`. A continuation from a timed-out trial keeps that old context, so it cannot score a later trial. Core refuses score calls after the trial ends. Import the matcher and `describeEval` from the same adapter copy.

Always await `toPass`. The runners consume a custom matcher's promise internally, so core cannot detect when the body discards the runner's returned promise. Use `score` when strict unawaited-call detection is required.

**Runner features that do not combine with trials.**

| Feature                                                                             | What goes wrong with trials                                                                                                 | What trialkit does                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expect.soft` (Vitest)                                                              | A soft failure does not throw, so the trial passes, but Vitest still fails the test, whatever the verdict                   | Refused. After each trial, the adapter looks for errors on the test that the trial did not throw (`ctx.task.result.errors`, where `expect.soft` records them). Then the case ends in `error`, and the message says to use `expect`                                                                                                                                                                                                                                  |
| `expect.assertions(n)` and `expect.hasAssertions()` (Vitest, Jest)                  | The runner counts the assertions of all the trials of the test                                                              | Refused. After each trial, the adapter reads `expect.getState()`. When the trial set an expected count, the case ends in `error`, and the message says why                                                                                                                                                                                                                                                                                                          |
| Snapshots (`toMatchSnapshot`, inline snapshots)                                     | Each trial adds a numbered snapshot (`name 1`, `name 2`, …), early stop changes how many, and model output is not stable    | Refused in Vitest and Jest. After each trial, the adapter compares the counters of the snapshot state of the file: when one changed, the case ends in `error`, and the message says to assert on the parts of the output that must hold. A snapshot file that the runner already wrote stays on disk. `node:test` has nothing to detect: the body never gets the `node:test` context, and the docs say not to use its snapshots                                     |
| Fake timers (`vi.useFakeTimers()`, `jest.useFakeTimers()`)                          | The adapter turned the timeout of the runner off, so `trialTimeoutMs` is the only limit of a trial, and fake timers stop it | Refused in Vitest and Jest. A trial that would start with fake timers does not run, and the case ends in `error`. The adapter takes the timer and the clock when the trial starts, so a body that installs fake timers during the trial cannot leak the real 2 minute timer or make `durationMs` negative. Jest legacy fake timers look like a spy on `setTimeout`, so they are not detected. `runEval` allows fake timers, so a unit test can drive the time limit |
| `beforeEach` and `afterEach`, Vitest test fixtures, function-scoped pytest fixtures | They run once for each test, so the trials of a case share their state (a `tmp_path`, a mock with a call count)             | Documented. Make per-trial state in the body, or call a factory there. `run`, `score` and the trial context are new in each trial. pytest cannot set a fixture up again inside one test call                                                                                                                                                                                                                                                                        |
| The runner's retries, repeats and test timeout                                      | They would repeat a case or cut its trials                                                                                  | Turned off for the tests of an eval, as for `evalSuite` (below). `it` refuses runner options                                                                                                                                                                                                                                                                                                                                                                        |
| `it.concurrent`, and `it.fails` (Vitest) or `it.failing` (Jest)                     | Concurrent cases break the order that `set checks` needs, and `fails` inverts a result that the verdict decides             | Not in the `it` of `describeEval`. The `xfail` mark is the form for a known failure                                                                                                                                                                                                                                                                                                                                                                                 |
| `pytest.mark.xfail` on a test of an eval                                            | pytest inverts the result after the verdict: pytest shows XFAIL, and the record shows `fail`                                | Refused when pytest collects the test; the message names `eval_case(xfail=...)`. `skip` and `skipif` marks work: the case does not run, as with `-k`                                                                                                                                                                                                                                                                                                                |

**Trial counts in the output.** Every case test shows its trial counts, in both forms, so a case that passed 2 of 3 trials does not look like one that passed 3 of 3. The text is `<passes>/<trials> trials passed`, where the trials are the counted ones (pass and fail), and `, <n> errors` follows when some trials ended in `error`:

| Runner    | Where the counts show                                                                                                                                                                                                                                                                                                                                      |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vitest    | An annotation of type `trials` on the test (`ctx.annotate`). The verbose reporter prints it under the test, the default reporter prints it with a failure, the JUnit reporter writes it as a `<property>`, and the GitHub Actions reporter makes it a notice (its option `displayAnnotations: false` turns the notices off)                                |
| Jest      | Jest has no annotations, and it fixes the test names when it collects the file. The adapter prints one line for each case with `console.info`: `classify > crash: pass, 2/3 trials passed`                                                                                                                                                                 |
| node:test | A diagnostic of the test (`t.diagnostic`), which the spec reporter prints under the test and TAP writes as a comment                                                                                                                                                                                                                                       |
| pytest    | The verbose word of a test that passed, `test_classify.py::test_crash PASSED (2/3 trials passed)`, from the plugin's `pytest_report_teststatus`, and a `trials` property in the JUnit XML (`user_properties`). A failed test has the counts at the start of its message, and not in its verbose word, so the short summary (`-r`) does not show them twice |

The message of a `fail` or `error` test starts with the same counts and the verdict, for example `1/3 trials passed, needs 2`.

**Where a failure points.** The test error of a `fail` case points at the user's code, not at `node_modules`:

- Test form: the error that the body of the last failing trial threw becomes the test error: an assertion error, the error of a score, or an error of the app. Its message starts with the counts and the verdict, and the messages of the other failing trials follow, one line each (`trial 1: expected 'other' to be 'bug'`). It keeps its stack and its `expected` and `actual` values, so the runner prints its diff, and its first frame in the user's code is the `expect`, `score` or `throw` that failed (Vitest and Jest show the code frame of that line). When the task threw, the frames are those of its `throw` and its cause, so the code frame points into the task.
- Definition form, and the `set checks` test of both forms: a failing score has no stack in the user's code, so the error gets the stack of the call that declared the suite (`evalSuite(...)` or `describeEval(...)`), which the adapter captures when that call runs. Vitest and Jest show the code frame of that line. The pytest adapter already reports the line of the declaration for each test (Python and pytest, below).

**A short `error`.** The test error of an `error` case says each thing once: `InfrastructureError: <reason>`, then the stack frames of the throw in the task, without its first line again, and then its `Caused by:` chain. The frames, the chain and the class come from the error of the last trial, and only when that trial ended in `error`. A case that an abort or `finish()` ended in `error` after a trial that passed or failed has none of them, because an earlier error that a later trial superseded is no cause: its test error has the frames of the call that declared the suite (as for a failing score, above). Its brand is under a symbol key and not enumerable (section 6), so the runner prints no `Serialized Error: { trialkit: 'infrastructure' }` block. In pytest, the frames of trialkit are hidden (`__tracebackhide__`), the error is raised `from` the error of the last trial when that trial erred, so pytest prints the task's traceback as the cause, and its message is one line, so the short test summary (`-r`) shows one line.

**Moving from vitest-evals.** vitest-evals 0.17 has the closest shape (section 2). [migrating.md](migrating.md#from-vitest-evals) maps its parts to trialkit.

**What every adapter does.** Both forms make the same tests and map the outcomes in the same way. Each adapter:

- It makes one test per case, named by the case id, so the runner's name filter and reports work. Turn the runner's own retries off: the trial fields own the trials.
- It starts the run when the first test runs. Each test calls `run.runCase`, with the abort signal of the test where the runner has one, and maps the outcome:
  - `pass`: the test passes, with the trial counts (above).
  - `fail`: the test throws, with the case reason and the failure of each trial (above: where a failure points).
  - `error`: the test throws an infrastructure error with the reason, the task's original stack and its `Caused by:` chain, so the code frame of the runner points at the task's `throw`. An `error` case always fails its test: an infrastructure problem must not look like a pass or a skip. A mistake in the use of trialkit keeps the class of its error (a `TypeError`) and points at the call.
  - `skip`: the test skips with the reason; `xfail`: it skips with `xfail: <reason>`.
  - `xpass`: the test passes, with a warning (the annotation of Vitest shows in its GitHub Actions reporter as `::warning`).
- It adds one last test per eval, `set checks`, when the eval has checks. The test fails when a check fails or errors, and skips when every check skipped. When it passes but some checks skipped, it adds a warning that lists them.
- It sends events to the reporters of the suite, not through runner hooks. With no `reporters` option, that is one `jsonlFile` that writes `eval-results/<eval name>.<run id>.jsonl` in the working directory (`withDefaultReporters` in `@trialkit/core/node`, which each adapter calls; `describe_eval` and `eval_suite` of `pytest-trialkit` do the same), and `reporters: []` records nothing. `runEval` and `startRun` have no default file: a script says where its record goes. One hook closes the run (`finish()`) and prints nothing. It fails, so the suite fails and CI notices the missing record or the missing cases, in these cases; the tests keep their outcomes. (1) A reporter threw. (2) The run stopped early (`summary.stoppedBy` is set: the token budget kept a case from starting, so the cases that did not run were skipped, and no skipped test fails; or `filter` threw, and the test of that case failed). (3) Cases ran but none of them ran to a verdict (every case skipped). (4) A set check is partial because a case skipped while it ran (`ctx.skip`, `filter`, the budget): `set checks are partial: 1 of 3 cases skipped while they ran: "b" (no API key). …`. A case that a name filter, `it.skip` or `it.only` left out does not count: you chose that. (5) `tokenBudget` is set, trials ran, and no trial reported a token: `tokenBudget set but the task reported no usage: call ctx.addUsage`.

**Shared code.** `@trialkit/core/adapter` has `createSuite(definition, options)`, the part of an adapter that does not depend on the runner, so that each adapter only maps skip and warning to the calls of its runner. It validates when `evalSuite` is called, so a wrong option fails the test file at once, not the first test: the suite name, the options (`SuiteOptions`, the options of `startRun` except `signal`, and `name`; a key that is not an option throws, also a trial field such as `trials`, which belongs to the definition), a dataset with no case, which has no test that could report the problem, and the case ids. A case id must be a non-empty string, it must be unique, and it must not be `set checks` when the eval has set checks, because the test names are the case ids and a runner renames or merges equal names. It starts the run when the first test runs and runs each case once, so a runner retry gets the first result. A case that runs after `set checks` fails with the message that says not to randomize the tests. It tells what each test does: `pass` with an optional warning, `skip` with a message, or a rejection (an `Error` for a failed case or set check, an infrastructure error for an `error` case, the misuse error itself for a mistake in the use of trialkit), with the text that the adapters share: the trial counts, the failing scores, the stack, the `Caused by:` chain and the list of skipped checks. `close()` ends the run and fails the suite in the cases of the hook above (a reporter threw, the run stopped early, no case ran to a verdict, a partial set check, a token budget with no reported usage); it does nothing when no test ran. An adapter for another runner calls `createSuite` and does not copy this. `create_suite` in `trialkit.core.adapter` is the Python twin, with the same validation. `createTestSuite(name, options, declare)` in the same module is the shared part of the test form: the validation of `describeEval`, the trial loop that runs a body, the classification of what the body threw, `run` and `score`, the text of the trial counts, and the stack of a failure. Each adapter only declares the tests and maps the reports. `eval_settings` and `create_eval_suite` are its Python twins.

**Options.** `evalSuite(definition, options?)` takes `SuiteOptions`: the options of `StartRunOptions` except `signal`, plus the suite `name` and `concurrency`. The latter has the meaning and default of `runEval`: cases at the same time, an integer of at least 1 or `Infinity`, default 1. Trial fields and checks belong to the definition, not its runner options. `describeEval` takes the same run controls, including `runTimeoutMs` and `maxErrors`, but not `concurrency`: its bodies stay in runner order.

**Suite identity.** In one test file, `describeEval` and `evalSuite` reject a second suite with the same eval name and value-equal labels. Label key order does not matter; a missing label is not `-` or an empty string. The suite display name and config do not change this identity. The misuse error names the eval, the labels and the declaration file. Core uses the declaration stack to scope the check per test file, not per process, and releases the file's declarations when all its suites close. The pytest plugin checks all collected declarations of each file before name filters, across both forms, and repeats the check for each session.

If a runner filters out `set checks`, the closing hook reports each check that ended in `fail` or `error`. It does not repeat a failure that the `set checks` test already reported.

- There is no `signal`, because each test passes its own.
- Definition suites can start selected cases ahead of their tests. Look-ahead begins only when the first selected case test runs and stays within `concurrency`. The runner's tests remain sequential and each awaits its own case. Results and set-check inputs stay in dataset order. Events of different cases may interleave, but each case keeps its event order. Trials of one case stay sequential, with early stop and the token budget checked before each trial. Budget overshoot is bounded by about one trial per concurrent case. A thrown callback or a cancelled runner test aborts in-flight cases.
- Vitest reads selected task modes from its public test context, and pytest supplies selected items after name filtering. Jest and node:test expose no public list of selected tests: CLI name filters disable look-ahead, so each case starts only with its own test. Configuration-only and programmatic name filters must use `concurrency: 1`. No excluded test starts a case.
- `test.concurrent` and `it.concurrent` are not supported for the test form: body order is trial order and set checks must run last. For parallel test-form evals, put independent blocks in separate files with distinct eval names, and let the runner run files in parallel. Keep a set check with all the cases that it covers. pytest-xdist needs `--dist loadfile`.
- There are no runner options: the adapter turns the timeouts of the runner off and, where the runner allows it, keeps the tests in order.
- A runner runs test files in separate workers or processes, so results files are per eval and per run, never shared (section 11). The default reporter writes such files.

```ts
// gate.eval.test.ts: each run writes eval-results/gate.<run id>.jsonl
import { evalSuite } from '@trialkit/vitest';
import { gateEval } from './gate.eval';

evalSuite(gateEval);
```

**The runners compared.** The runners differ in these points:

| Topic                             | Vitest                                                                                                | Jest                                                                         | node:test                                                                |
| --------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Skip a test that runs             | `ctx.skip(note)`                                                                                      | Not possible: the test passes, and `console.info` prints the note            | `t.skip(note)`                                                           |
| Warning on a passing test         | `ctx.annotate(text, 'warning')`                                                                       | `console.warn` prints it                                                     | `t.diagnostic('warning: <text>')`                                        |
| Abort signal for `runCase`        | `ctx.signal`                                                                                          | None: a Jest test has no signal                                              | `t.signal`                                                               |
| Runner timeout of the tests       | `timeout: 0`                                                                                          | 2147483647 ms                                                                | 2147483647 ms                                                            |
| Order of the tests                | `concurrent: false` and `shuffle: false`                                                              | File order. Random order (`--randomize`) is not supported                    | `concurrency: false`. Random order (`--test-randomize`) is not supported |
| Runner retries                    | `retry: 0`                                                                                            | `jest.retryTimes` stays on: a retry of an eval test reports the first result | None                                                                     |
| Tests that a name filter drops    | Reported as skipped                                                                                   | Reported as skipped                                                          | Not in the output                                                        |
| Error in the closing hook         | Fails the suite                                                                                       | Fails the test file                                                          | Fails the suite                                                          |
| Trial counts                      | An annotation of type `trials`                                                                        | A `console.info` line                                                        | `t.diagnostic`                                                           |
| Assertion errors of the test form | `expect`: `name` is `AssertionError`; a custom matcher (`expect.extend`): own `actual` and `expected` | `expect`: a `matcherResult` object                                           | `node:assert`: `code` is `ERR_ASSERTION`                                 |

- **Random order is not supported in Jest and node:test.** `jest --randomize` and `node --test-randomize` shuffle the tests inside a suite, and neither runner can keep one suite in order. `set checks` ends the run, so it must run after the cases. When it runs first, each case that runs later fails with `<suite> > <case id> ran after "set checks"`, and the message tells you not to randomize the tests. Run eval files without random order. Vitest is safe: the adapter pins the order of the tests (`shuffle: false`).
- **Cancel.** Vitest and node:test give each test an abort signal, and the adapter passes it to `runCase`. When the runner cancels the test (Ctrl+C in Vitest, or the signal of a parent suite in node:test), the running trial ends in `error`, the `ctx.signal` of the task and of the test body aborts, and a model call that got it stops. The run still ends: the closing hook finishes it, and the reporters get a complete record. A Jest test has no signal. There, `trialTimeoutMs` is the one limit on a case. Fake timers stop it, so do not use them in an eval file.
- **Timeouts.** No runner timeout applies to the tests of an eval or to its closing hook. A case runs up to `trials + errorRetries` trials, and a reporter may upload when it closes, so a default such as the 5 s `testTimeout` of Vitest or Jest would cut model calls. Vitest takes `timeout: 0`. Jest and node:test take 2147483647 ms, the longest timer that they accept: in Jest, `0` means the default, and in node:test, `--test-timeout` would apply. Core ends each trial after `trialTimeoutMs` (default 120 s), so what the adapter removes has a finite replacement. On Node.js 22.12, `--test-timeout` also ends a whole test file, which the adapter cannot change: for an eval file, set a large value or none.

**Contract suite.** One set of evals (`fixtures/contract/definitions.ts`) defines the suites that every adapter declares, and `fixtures/contract/expected.mjs` defines the outcomes that every adapter must report.

- The evals cover pass, fail, flaky, error (a failure with the stack and the cause), xfail, xpass, a case `skip`, `ctx.skip`, a trial timeout, passing, failing and partial set checks, `filter`, `partialChecks: 'fail'`, `labels`, `config`, a reporter that throws, a reporter that closes slowly, a case that outlasts the test timeout of the runner, and an invalid definition.
- They also cover an eval with no case (declaring its suite throws), a token budget that stops the run (the second case skips, and the suite fails when it closes), and a dataset, an output and a scorer result made of objects of another realm (`vm.runInNewContext`), which must count as plain JSON. Every JSON Lines line is validated against the event schema.
- The test form has evals of its own, in one more test file per runner: `form outcomes` (the cases of `outcomes`, which write the same events, and one more case that fails a custom matcher), `form rows` (`it.for` and `score`), `form checks` (marks, a task that skips, partial set checks that fail the suite when it closes, and a config), `form errors` (an assertion error that the task throws, which is a `fail`; another input in a later trial, and a `run` or a `score` that the body does not await, each one an `error`), `form refusals` (`expect.soft`, `expect.assertions` and a snapshot, where the runner has them), `form fake timers` (a trial that would start with fake timers), and `form policy strict` and `form policy majority`, two `describeEval` blocks in one file with `{ trials: 20, verdict: { atLeast: 16 } }` and `{ trials: 3, verdict: 'majority' }`: each records its own `RunStarted.policy` and decides by its own bar.
- For each test, `expected.mjs` pins the trial counts, the message of the error and its `Caused by:` chain, and the file of the first stack frame in user code (`definitions.ts`), and no error of an adapter may carry a string-keyed brand.
- Each runner has a harness (`fixtures/contract/<runner>/harness.mjs`): the command, the arguments of a name filter and of a shard, the extra runs of the runner, and a reporter that records what each test did. `scripts/contract.mjs` is the driver, and `node scripts/contract.mjs <runner or workspace>` runs a part of it. A new adapter adds a harness and a fixture workspace.
- The workspaces are Vitest 4.0.0, 5.0.0 and the latest 5.x; Jest 29 and Jest 30, each at its latest release (a pin to `jest@29.0.0` would pin only the thin `jest` package, and `@jest/core` and `jest-circus` would still resolve to 29.7.0); and node:test, on the Node.js that runs the script (CI: 22.23.4 and 26). The fixtures install the packages as copies (section 5).
- Each workspace runs the suite in these ways: all tests; a name filter for one case; a name filter for `set checks` (no case runs, so every check is partial); a run of a test file with `it.only`, `it.skip` and a plain test (for a runner with the `only` capability: all three), which must run only the focused test and report the others as skipped, `set checks` too; two shards, which together must report what one run reports; and the extra runs of its runner. Vitest runs shuffled, with concurrency and with runner retries on, and with `--pool=vmThreads`, where every object that comes from `fetch().json()` is of another realm. Jest runs with `jest.retryTimes(2)` and with `injectGlobals: false`. Vitest and node:test also have an abort run: the runner cancels a test whose task waits, and the contract checks that the signal of the task aborted with the test, not at the trial timeout, and that the run still ended with a valid record.
- `expected.mjs` has a capability table for the points where the runners differ, so that every other result stays shared. `runtimeSkip`: a running test can skip itself (Jest cannot, so a test that the tables show as skipped with a note passes there, and the note is a console line). `filteredTests`: a name filter reports the tests that it drops as skipped, or leaves them out (node:test). `suiteErrors`: the runner reports an error of the closing hook for the suite, or for the test file (Jest). `testOptions`: the harness can read the options that the adapter sets on each test (Vitest). `abort`: the runner gives each test an abort signal that the harness can make abort (Vitest and node:test). `only`: the harness can run a file that has a focused test (`it.only`): Vitest with `--allowOnly`, Jest with a `--testMatch` for its own directory, node:test with `--test-only`. `refusals`: the runner features that do not combine with trials, which the runner has and the adapter refuses (`expect.soft` and `expect.assertions` in Vitest, `expect.assertions` in Jest, none in node:test).
- The tables have `invariant` cases in both forms: a task or a body that throws a plain `Error` (a broken invariant) ends the case in `fail`, with the message as the reason, never in `error`. The `throw` step of the contract definitions (`fixtures/contract/definitions.ts`) carries a cause with a network `code`, so that it is about infrastructure and ends in `error`.
- The configs of the runners set the test and hook timeouts to 100 ms, below the slow cases, so an adapter that leaves a runner timeout on fails. On Node.js 22.12, `--test-timeout` also ends a whole test file, so the contract passes that flag to node:test on Node.js 24 and later only.
- Random order is not a run: Jest and node:test do not support it, and the unit tests of the adapters cover the guard against it.

**Vitest 4 and 5.** Vitest 5 is the main target. Vitest 4 stays supported while the app ecosystem moves.

- One package, `@trialkit/vitest`, ESM only, with the peer ranges `vitest ^4.0.0 || ^5.0.0` and `@trialkit/core`. Vitest 6 gets support after the contract suite passes on it (section 5).
- The suite's options are `{ concurrent: false, shuffle: false, retry: 0, repeats: 0, timeout: 0 }`. Both majors accept them on `describe`, and the tests inherit them. Vitest 5 has no `sequential` option, but `concurrent: false` keeps the order in both, also under `--sequence.concurrent`. The closing hook has the timeout 0 too.
- Each test passes `ctx.signal` to `runCase`. Both majors have it, and the abort run of the contract suite checks at run time that it aborts when Vitest cancels the run. Vitest decides what it reports for the cancelled test.
- Import only from the `vitest` entry (`describe`, `test`, `afterAll`, and the test context's `skip`, `annotate` and `signal`, which have the same signatures in both majors). The test form also reads `expect.getState()` and the test context's `task`, which both majors have. Do not import `@vitest/runner` (deprecated in Vitest 5), `@vitest/expect` (it no longer shares state with Vitest 5's `expect`), or `vitest/suite`, `vitest/runners` and `vitest/reporters` (removed in Vitest 5).
- Test names are `<suite name> > <case id>`. The suite name is the eval name unless you set `name`. `-t <case id>` selects a case in both majors. A pattern that spans the two segments differs: Vitest 4 joins them with a space, Vitest 5 with `' > '`. The docs show the single-segment form.
- Vitest 5 needs Node.js >= 22.12 and `vite` as a peer. The adapter adds neither: they are the app's runner setup. Every trialkit package needs Node.js 22.23.4.
- When an API differs between the majors, detect the feature at runtime. Do not compare version strings, and do not fork the package. (None differed in behavior so far; only the option names above.)
- The package's declarations do not reference Vitest types; `verify-packages` checks it.
- CI: the contract suite runs in fixture workspaces at Vitest 4.0.0, 5.0.0 and the latest 5.x. Vitest 4.0.0 needs Vite below 7.2, and on Windows its forks pool sometimes failed to collect a file when files ran in parallel, so the contract config runs one file at a time.

**Python and pytest.** `pytest-trialkit` (section 5) is the adapter for pytest 8 and 9 (`pytest>=8,<10`). It does the same on top of `trialkit.core.adapter`, which imports no test runner: `create_suite`, the Python twin of `createSuite`, and for the test form `eval_settings` (it checks the options when pytest collects the module) and `create_eval_suite` (it makes the tests when the cases are known), the twins of `createTestSuite`. The body of each trial gets an `EvalTestContext`: `run`, `score` and `skip`, and `run_from_thread` and `score_from_thread` for a body that runs in a worker thread. The tests are in `python/pytest/tests`, and its README has a table of the differences from the other adapters.

The test form in pytest: a module or a class that `describe_eval` marks is one eval and one run, and each of its test functions is one case.

```python
# test_classify.py
import pytest
from trialkit.pytest import describe_eval, eval_case

from app.classify import classify  # (text) -> str, or an async function
from app.tickets import TICKETS  # a list of EvalCase

pytestmark = describe_eval("classify", task=classify, trials=3, verdict="majority")


def test_double_charge(run):
    assert run("I was charged twice.") == "billing"


@eval_case(tags=["regression"])
async def test_crash(run):
    assert await run("I see an error on upload.") == "bug"


@pytest.mark.parametrize("ticket", TICKETS)
def test_ticket(run, ticket):
    assert run(ticket.input) == ticket.expected
```

- `describe_eval(name, *, task, ...)` takes the options of `describeEval` in `snake_case` (`trials`, `verdict`, `early_stop`, `error_retries`, `checks`, and the options of `eval_suite` except `name`). It has no suite name: the eval name is the name in the messages, and pytest names the tests by module and class. It validates the options when it is called and returns a pytest mark: put it in `pytestmark` of a module, or on a class as a decorator. On a function, a second time on one module or class (a module or a class is one eval), and on a module or class that has no test, collection fails. It builds no run state: the plugin makes the run in each session.
- Each test function of the module or class is a case, in the order of collection. The case id is the node id of the test, counted from the module or class that has the mark (`test_double_charge`, `test_ticket[refund-1]`, `TestTickets::test_crash`), so `-k` selects cases. `@pytest.mark.parametrize` is the table form: a parameter that is an `EvalCase` gives its `tags`, `metadata`, `skip` and `xfail` to its case, and its `id` to the test id (the plugin implements `pytest_make_parametrize_id`), so a new case renames no other and `trialkit compare` pairs the cases of two runs by id; `ids=` and `pytest.param(id=...)` win. `@eval_case(tags=..., metadata=..., skip=..., xfail=...)` gives the marks to one test. A test takes its marks from one source: a test with an `EvalCase` parameter and `@eval_case`, or with two `EvalCase` parameters, fails collection.
- `run` and `score` are fixtures of the plugin, and they work only in a test of a `describe_eval` module or class. In a `def` test, `run(input)` returns the output, and `score(scorer, output, expected=None)` returns the score. In an `async def` test, both return awaitables. `run` takes its input when it is called (a bad input is raised when the body awaits the coroutine), and its task starts when the body awaits the coroutine; `score` starts the scorer at once. A `run` or `score` call that the body did not await, or that has not settled when the body returns, ends the trial in `error` (`TypeError: run() was not awaited`), also when the body then raises an error, and its traceback has the line of the call; this check comes first, before a wrong call that the body caught and before a skip. A `def` test that returns an awaitable ends the trial in `error` too. The task may be a `def` or an `async def` function in both cases. A `def` body runs in a worker thread, as a `def` task does in the core, and an `async def` body runs on the loop of the suite, with no `asyncio` plugin. `run` and `score` find their trial through a context variable: a thread that the body starts does not get the trial, unless it runs through `contextvars.copy_context().run(...)` or `asyncio.to_thread`.
- The plugin runs the body as the trials (`pytest_pyfunc_call`), with the same fixture values in each trial (the table of runner features above). An `AssertionError`, `pytest.fail()` and any other error are a `fail`, with the message as the reason, except an infrastructure error and a mistake in the use of trialkit, which are an `error`. `pytest.skip(reason)` ends the case in `skip` with the reason. The test error of an `error` case is an `InfrastructureError` when the task, a scorer or the body raised an infrastructure error. It is an error of the class that core raised, with the same one-line message, when core refused a call (`misuse`: a call that nobody awaited, an input that is not JSON, a scorer that is not valid): the mistake is in the test, not in the infrastructure.
- The outcomes, the order, the name filter, the closing hook, the retries and pytest-xdist work as for `eval_suite` (below).
- The closest mark wins. A class with its own `describe_eval` beats the one that it inherits from a base class, and the closest `eval_case` (the test, then the class, then the module or a base class) replaces the ones farther away: marks do not merge. `eval_case(skip=..., xfail=...)` and an `EvalCase` parameter take a non-empty string, and a bad value fails the collection of that test. `pytest --doctest-modules` collects a marked module without an error.

The definition form, and the rules that both forms share:

- **Declare a suite.** `test_x = eval_suite(definition, ...)` at the top level of a test module, for a definition that a script shares. `eval_suite` returns the test function, so that pytest collects it: one test for each case, in dataset order, with the case id as the test id (`test_x[refund-1]`), and a last test, `set checks`, when the eval has set checks. The options are keyword arguments with the names and the defaults of `SuiteOptions` in `snake_case` (`trial_timeout_ms`, `partial_checks`, `token_budget`). With no `reporters`, each run writes `eval-results/<eval name>.<run id>.jsonl`; reporters that you give replace that file, and `reporters=[]` records nothing. `create_suite` and `eval_settings` in `trialkit.core.adapter` record nothing by default, as `createSuite` does: the adapter adds the file. A wrong option, a dataset with no case and a bad case id raise when pytest collects the module, and the session then stops.
- **Outcomes.** `pass` passes. `fail` raises an `AssertionError`, and `error` an `InfrastructureError` with the Python traceback of the last trial error and its causes. `skip` calls `pytest.skip` with the case reason, and `xfail` skips with `xfail: <reason>` (it is not a pytest `xfail`: the mark is in the dataset, not on the test). `xpass` passes with a `pytest.PytestWarning`, which `-W error` turns into a failure. A test has no abort signal. Ctrl+C cancels the task of the running case, and the run then ends with `stoppedBy: 'signal'`.
- **Order: a collection hook.** `set checks` ends the run, so it must run after the cases. Other plugins reorder the tests: `--ff`, `--lf` and the plugins for a random order. The plugin of the package, `pytest_trialkit`, wraps `pytest_collection_modifyitems`: when the other implementations of the hook are done, it moves each `set checks` test to just after the last case of its suite. It moves no other test. It registers its wrapper in a `trylast` `pytest_configure`, so that the wrapper is the outer one: the `--ff` and `--lf` reorder of pytest runs in the part of a wrapper that follows every plain implementation, and a plain `trylast` hook would run before it. When cases are deselected, `set checks` still runs after the cases that remain. pytest is the one runner where the adapter can keep the order, so the guard against a case that runs after `set checks` stays only as a last defense.
- **A name filter.** `pytest -k <case id>` runs one case. A set check that covers a case which did not run is `skip` with the reason `partial: <k> of <n> cases ran` (or `fail` with `partial_checks="fail"`). A filter that drops every test of a suite starts no run.
- **Closing: a session hook.** `pytest_sessionfinish` ends each run that started, also after `-x`, `-k` or Ctrl+C, and also when no test ran its `set checks`: it runs the checks that no test ran, emits `RunCompleted` and closes the reporters. It has no timeout, because a reporter may upload when it closes. When a reporter raised, the run stopped early (`summary.stopped_by` is set) or a run could not close, it prints the lines in a `trialkit` section of the terminal summary and sets the exit status to 1 when it was 0. No test fails, and Ctrl+C keeps exit status 2.
- **The event loop.** An eval is asynchronous and a pytest test is not. Each suite has one `asyncio` loop (`asyncio.Runner`, Python 3.11 or later), and each test runs its coroutine on it. The loop closes in the session hook. The test function needs no `asyncio` plugin. pytest-asyncio (`asyncio_mode = auto`, or `@pytest.mark.asyncio`) works: it replaces the item of an `async def` test by an item of a subclass of `pytest.Function`, so the plugin checks `isinstance`, wraps `pytest_pycollect_makeitem` as the outermost wrapper, and calls the test function that pytest collected, not `item.obj`, which pytest-asyncio wraps when the test runs. The body runs on the loop of the suite, so an `async` fixture value that belongs to the loop of pytest-asyncio does not work in it.
- **Retries.** A plugin that runs a test again (`pytest-rerunfailures`) gets the first result, so a retry never turns a failed case into a pass. The trial policy owns the repeats.
- **pytest-xdist.** Each worker is a session with its own run, and each run has its own file in `eval-results/` (or in the `dir` of your `jsonl_file`). The `set checks` test of a worker sees only its cases, so its checks are partial: use `--dist loadfile` to keep one module in one worker. A worker cannot fail the session of the controller, so it passes its closing lines through `config.workeroutput`, and the controller prints them (`[gw0] <suite name>: reporter error: ...`) and fails.
- **The plugin is a top-level package.** pytest finds the modules of a plugin for assertion rewriting from the file list of its distribution. For a namespace package such as `trialkit/pytest/`, it strips the first path component and reads the name `pytest`, which is already imported, so a non-editable install warned on every run (`PytestAssertRewriteWarning: Module already imported so cannot be rewritten; pytest`). The distribution therefore has two modules, `trialkit.pytest` (the API) and `pytest_trialkit` (the plugin, entry point `trialkit` of the group `pytest11`; `module-name` in the `pyproject.toml` lists both). A test applies the rule of pytest to the file list of the distribution.
- **Tests.** pytester runs small test modules for each point above, and a test runs the README example and compares its output. Some tests need `pytest-xdist`, `pytest-rerunfailures` or `pytest-random-order`. The workspace dev group installs them, so `pnpm check` runs them.

**Run only what a change affects.** The runner selects. Component evals that import the production code make the selection work:

| Runner           | Selection by change                                                            |
| ---------------- | ------------------------------------------------------------------------------ |
| Vitest           | `vitest run --changed <base>`: files whose import graph reaches a changed file |
| Jest             | `jest --changedSince <base>` or `--findRelatedTests <files>`                   |
| Nx, Turborepo    | `nx affected`, `turbo run --filter=...[<base>]`: per project                   |
| node:test, Mocha | none built in; use the monorepo tool per project                               |

## 11. Events, results and backends

Events are the versioned record of a run. JSON Lines is the canonical history; reporters and backends derive other views from it.
Reports and comparisons use that history without requiring a backend. Gates compare matched evidence and do not treat infrastructure errors as quality failures.

- **Event stream:** fields, ordering and clocks.
- **Reporters and reading histories:** delivery, files and cross-language readers.
- **Reports and comparing runs:** trends, matched cases and regression gates.
- **Backend exports:** JUnit, OpenTelemetry and MLflow mappings.

### Event stream

The event stream defines what a run records and in what order.

Every event has `type`, `schemaVersion`, `runId` and an ISO 8601 `time`. The table lists the other fields; `?` marks a field that the [event schema](../spec/schemas/events.schema.json) permits to be absent.

| Event            | Fields                                                                                                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RunStarted`     | `evalName`, `dataset` (`id`, `hash`, `size`), `library` (`name`, `version`), `policy` (`trials`, `verdict`, `earlyStop`, `errorRetries`), `labels`, `config?`, `configHash?` |
| `CaseStarted`    | `caseId`, `tags`                                                                                                                                                             |
| `TrialStarted`   | `caseId`, `trial`                                                                                                                                                            |
| `TrialCompleted` | `caseId`, `trial`, `outcome`, `scores`, `durationMs`, `usage?`, `usageBy?`, `metrics?`, `error?`, `traceId?`, `spans?`                                                       |
| `Attachment`     | `caseId`, `trial`, `name`, `value`                                                                                                                                           |
| `CaseCompleted`  | `caseId`, `outcome`, `passes`, `failures`, `errors`, `reason?`, `inputHash?`                                                                                                 |
| `CheckCompleted` | `name`, `outcome`, `value?`, `reason?`, `data?`                                                                                                                              |
| `RunCompleted`   | `summary` with `cases`, `checks`, `ok`, `durationMs`, `usage?`, `usageBy?`, `stoppedBy?`                                                                                     |

- The dataset id defaults to the eval name. `configHash` is the SHA-256 of the canonical config and is present when `config` is. `CaseCompleted.inputHash` is absent when the case input is unknown. The `run` attachment holds a task call's input and output; an `undefined` attachment value becomes `null`.
- `TrialCompleted.spans` contains recorded spans in order, with parents before children (section 6). `usageBy` separates task and scorer usage. `RunSummary` requires `usage` in TypeScript, while the event schema permits its absence.
- `stoppedBy` is `tokenBudget`, `runTimeout`, `maxErrors`, `signal` or `error`; the first cause that stopped work wins. Schema version 1 also covers these additive fields and `inputHash` and `spans`. Bump it for a breaking change, not an added optional field; readers ignore unknown fields.
- `RunStarted` comes first and `RunCompleted` last. A running case emits `CaseStarted`, then `TrialStarted`, attachments and `TrialCompleted` for each trial, then `CaseCompleted`. Checks follow the last case. Events of concurrent cases can interleave, including in definition suites.
- A trial that calls `ctx.skip` has no `TrialCompleted` or span list; its usage still enters the run summary. A case skipped before starting emits only `CaseCompleted`. A case whose `filter` throws emits nothing and stops the run with `error`.
- TypeScript uses `performance.timeOrigin + performance.now()` for event time. Python captures a wall-time origin and uses `perf_counter_ns`. Moving or freezing the calendar clock does not reorder events.

### Reporters and JSON Lines

Reporters consume events, and JSON Lines records them for any runtime.

- A reporter gets events in order without blocking the run. Each run calls its optional `close()` after its last event. A failed reporter gets no more events from that run, is still closed, and contributes at most one error to `RunResult.reporterErrors`; it never changes an outcome.
- The console reporter and `jsonlFile` keep state per run and can be shared. `jsonl(sink)` is runtime-neutral and closes its sink once per run. Use a sink whose close is safe for each run, or a separate sink per run.
- With a directory, `jsonlFile` creates `<slug>.<run id>.jsonl` for each run. The slug replaces each run of characters other than Unicode letters and digits, `_`, `.` and `-` with `-`. With a path, it creates the file exclusively and fails if it exists. Runner adapters default to `eval-results` when reporters are not supplied (section 10).
- Python's `console_reporter` and `jsonl_file` validate their options and follow the same file naming and exclusive-creation rules. This also keeps pytest-xdist workers' files separate. The [TypeScript reporter reference](../packages/core/README.md#events-and-reporters), [file options](../packages/core/README.md#node-files) and [Python reference](../python/core/README.md#events-and-reporters) define the APIs.

### Reading histories

The TypeScript and Python readers apply the same file and event rules to a mixed-language history.

- `readRuns` in `@trialkit/core/node` and Python's `read_runs` yield runs and problems one file at a time. They recursively find `.jsonl` files, sort paths by UTF-16 code units and read each real file once. They follow a named directory symlink, but not one found inside a directory; a dangling link is an unreadable file. A named missing path throws.
- Each run contains non-attachment events, selected attachments and a `complete` flag. Attachments are omitted unless requested by name, kept in file order only after `RunStarted` and before `RunCompleted`, and not field-validated. Selection does not change the reported problems.
- Readers report bad JSON, nesting beyond 500 levels, unsupported schema versions, missing required top-level fields or time, events before `RunStarted` or after `RunCompleted`, and duplicate runs. They check field presence, not field values. TypeScript also permits a consumer-supplied event check; Python has no such option.
- Both readers use ECMAScript double semantics for numbers, including infinity for an oversized integer literal. Reports and comparisons warn and continue on reader problems; the MLflow uploader skips the whole affected file. A Python-written file is also readable by the TypeScript CLI.

The [TypeScript reader reference](../packages/core/README.md#reading-json-lines-files), [Python reader reference](../python/core/README.md#reading-json-lines-files) and [shared corpus rules](../spec/README.md#the-corpus-of-odd-files) specify parsing, symlinks and parity.

### Reports and history

Reports group recorded runs into trends and trial details.

- Keep the files in a branch, bucket or CI artifacts. The manual `.github/workflows/evals.yml` uses an `eval-history` branch: the eval job has the model key but cannot push, the publish job pushes without the key, and the report job reads the history.
- Labels are free-form. The conventions are `model` (`<provider>:<model>`), `prompt` (`<id>@<version>+<text hash>`), `commit`, `branch` and `env`. `config` and `configHash` record the settings that ran, regardless of where those settings live.
- `trialkit report` groups by eval and labels, config hash or config field. It shows trial pass-rate trends with 95% intervals, case-consistency and scorer-value histograms, the latest run, flips and incomplete runs. It also shows run usage, USD cost, scorer share, series totals and mean recorded metrics over completed trials.
- A dataset hash or trial-policy change marks a run as not comparable to the previous completed run in its series; an incomplete run is not that predecessor. Label changes can be marked inside a series. Use the same `trials` and `earlyStop: false` for comparable rates. Both `report` and `compare` warn when a multi-trial early-stopped series can bias its pooled rate.
- HTML is one self-contained file. Its run pages show config, case and trial details, scores and judge metadata, recorded tool calls and errors. A missing `run` attachment shows as not recorded. Text is escaped; text over 300 characters is clipped with a way to expand it. Markdown includes tool calls; JSON is the summary only. `readTrials` reads selected attachments for rendering.
- Filters bound the trial details. A date is UTC, a date-time without a zone uses local time, and an invalid calendar date is an argument error. See the [report reference](../packages/cli/README.md#report) for options and formats.

### Comparing runs

Comparison pairs runs and cases by identity before it computes changes.

- `trialkit compare` reads a file or directory for each side. A series is an eval plus the selected label, `config` hash or `config.<path>` values; the default key is `model`. `--by=` pairs by eval name only. Missing values display as `-`, but missing, empty and literal `-` remain distinct; numbers, strings and `null` also remain distinct. The output disambiguates values or hashes that would otherwise display alike.
- For each shared series, select the latest completed run by start time on each side. When both sides have a completed run but one side has several and none has any selected value, selection is ambiguous and fails without output, except with `--by=`. Base and head must have different run ids.
- Config selectors choose each side by hash or field value. JSON field values retain their types; other values are strings, and a displayed short hash can select a long text. A selector removes whole `config` from the pairing key but keeps `config.<path>`. See the [compare reference](../packages/cli/README.md#compare) for selector syntax.
- Compare cases present on both sides. List cases present on one side only. If both input hashes exist and differ, list the changed input and exclude that case from flips, rates and gates; a missing hash does not prevent comparison.
- Case and trial pass rates, overall and per tag, include only cases that passed or failed on both sides (section 7). List excluded cases and show the head-minus-base change with its 95% Newcombe interval. This keeps both rates on the same case set.
- List outcome and set-check changes. A gated `pass` to `fail` or `error` is a `regression`; another `pass` or `fail` to `error` is `errored`, and an ungated `pass` to `fail` is `flipped`. A `fail` or `error` to `pass` is an `improvement`; other changes are `change`.
- List differences in dataset hash, policy, scorer version, judge template, prompt hash and model, config fields and labels. Warn for dataset, policy, scorer and judge changes; config and label changes are information. Still compute the comparison. Long or multiline config text displays as a short hash, unless full values are needed to distinguish them. Show token, cost and metric-mean deltas too.
- A series with no completed run on a side is `notCompared`. With two completed runs, it is also `notCompared` when no input-matched case is `pass` or `fail` on both sides, unless a matched base pass/fail becomes `error`, a gated case is removed, head is partial or the cost gate fails. Report the reason, such as no shared cases or changed inputs. One `notCompared` series does not fail the command; nothing compared does, except an explicitly allowed missing base.

### Regression gate

The gate fails on evidence of a regression or an incomplete head, not on an ordinary noisy flip.

| Condition       | Default rule                                                                                                                       |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Trial pass rate | The entire 95% interval of the change is below zero. `--no-gate-rate` disables this rule.                                          |
| Gated case      | A case tagged `regression` on either side goes from `pass` to `fail` or `error`, or a gated base pass/fail case is absent in head. |
| Error           | Any base pass/fail case ends in head `error`, regardless of tags.                                                                  |
| Set check       | A shared check goes from `pass` to `fail` or `error`.                                                                              |
| Incomplete head | Head has `stoppedBy` or fewer case results than its recorded dataset size.                                                         |
| Cost            | With `--max-cost`, a latest completed head run exceeds the USD limit or has unknown cost. No cost gate is enabled by default.      |

- `--gate-flips` changes the covered tags; `all` and `none` each stand alone. The command warns when no case has an explicit gated tag. Errors, set-check regressions and incomplete heads have no opt-out. The cost gate also applies to a head-only series and fails even without `--fail-on-regression`.
- Other `pass` to `fail` flips are shown but do not fail the gate alone. A stopped or partial base, an improvement or a series absent on one side is not itself a regression. Prefer the rate interval over a majority case verdict, and set check thresholds from a baseline's low bound (section 7).
- The CLI writes text, Markdown or JSON and names the reasons. Exit 1 covers an enabled regression gate, an enabled cost gate, nothing compared, a side with no completed run, ambiguous selection or an operational error; invalid arguments exit 2. It writes the comparison before exiting for a regression or nothing compared.
- `--allow-missing-base` permits a missing base path or a base with no matching run and writes a notice and comparison. It does not permit a missing head or a base with only incomplete runs, and an enabled cost gate still applies. The [CLI reference](../packages/cli/README.md#the-regression-rule) specifies the command and library APIs.

### JUnit and OpenTelemetry

These reporters map the same events to CI test reports and traces.

- [JUnit XML](../packages/report-junit/README.md#output) writes one suite per run and one test case per case or set check. It maps `fail` to `<failure>`, `error` to `<error>`, `skip` and `xfail` to `<skipped>`, and `xpass` to a pass with a note. Properties carry the dataset hash and labels; checks have no duration.
- [OpenTelemetry](../packages/report-otel/README.md#spans) writes run, case and trial spans with event times, outcomes, scores, tokens and the task trace id. It adds checks as run-span events and marks errored cases and trials as ERROR. Recorded spans remain trial descendants with their parent relationships and nanosecond-precision relative timing.
- The OpenTelemetry reporter uses the app's tracer and never registers a provider. Datadog can consume these traces, and CI can consume JUnit; separate Datadog and Allure reporters are not built. Braintrust and LangSmith JSON Lines uploaders are not built.

### MLflow

The live reporter and JSON Lines uploader use one mapping for open-source MLflow and Databricks-managed MLflow.

- The TypeScript and Python implementations call the REST API without an MLflow SDK or global tracer provider (section 2). The app provides the server, authentication and experiment; a missing named experiment is created. Requests have a deadline that includes the reply body. The reporter does not retry; TypeScript `fetch` and Python `transport` are hooks for retries or a proxy.
- One trialkit run becomes one MLflow run. Tags record identity, dataset, labels, `ok` and any stop; params record the policy, library and judge identity. Metrics include outcome counts, tokens and overall and per-tag case and trial pass rates with Wilson bounds. Non-verdict cases are excluded, and a rate over nothing is not logged.
- The reporter sanitizes and shortens user-derived metric, param and tag keys to MLflow's limits, disambiguates collisions where needed, and splits batches. The [mapping reference](../packages/report-mlflow/README.md#mlflow-mapping) specifies keys, metrics and limits.
- The app creates and exports traces, then supplies `ctx.traceId`. After the MLflow run is `FINISHED`, each score of a traced trial becomes an assessment: `CODE` for a deterministic scorer or `LLM_JUDGE` for a judge. A traced error trial gets `trialkit_error` without a value. A trial without a trace id still contributes metrics.
- A failed assessment leaves the run `FINISHED`. The reporter attempts other assessments after an HTTP failure, then reports one aggregate error; a timeout or no reply stops further attempts and counts them as unsent. Flush tracing before the task returns, or upload after the trace arrives. A failure after MLflow run creation but before completion marks that run `FAILED`.
- The uploader sends only complete runs. It returns sent and skipped records with reasons; a missing path, invalid option or failed request rejects. Uploading the same file twice creates two runs (section 14).
- `loadPrompt` / `load_prompt` reads an open-source Prompt Registry version or alias and returns the template, resolved version and URI for run config. MLflow stores prompts as registered models; the loader checks the prompt tags. A non-prompt or missing template is a normal error; a failed request is an infrastructure error.
- Python sends the same requests for the same events; the shared `spec/fixtures/mlflow/` and `spec/fixtures/mlflow-prompts.json` pin parity. Its HTTP work does not block the event loop, and assessment failures use an `ExceptionGroup`. See the [TypeScript](../packages/report-mlflow/README.md) and [Python](../python/report-mlflow/README.md) references for options and mapping details.
- Not built: a JSON Lines run artifact, expected-value assessments, Unity Catalog trace assessments and Unity Catalog prompts. Events do not carry expected values. CI uses REST fakes that enforce server limits; a person checks real servers by hand.

## 12. Guidance: unit tests, component evals and black-box evals

The practical guide, with code, is [guide.md](guide.md). It covers the unit test (the model is mocked), the component eval (one step of the production code, with a real model, in the app's own test runner) and the black-box eval (the public interface of the product, in a test environment). Migration notes from OpenAI Evals, vitest-evals, promptfoo and a hand-written judge are in [migrating.md](migrating.md). The rules that shape the design:

- The runner selects what to run (section 10). Evals import the production code, so the runner's change selection finds them. A test-only route, or a debug field in a production response, to reach a step is wrong: import the step.
- A task throws only for infrastructure problems. A wrong answer is an assertion that fails (test form) or a return value that a scorer fails (definition form). An infrastructure error is `error`, never a quality failure (section 7).
- Required CI calls no model and no other paid API. Mock at the HTTP boundary (a fake `fetch` given to the app's real SDK client), so the app's request builder, SDK and parser still run. To run the whole eval in CI, record the real HTTP replies once and replay them with `@trialkit/replay` (`recordingFetch` and `replayFetch`), including SSE and chunked JSON formats such as NDJSON. To add one case, `recordingFetch` with `mode: 'auto'` replays a hit and records a miss. Label replayed runs (`model=replay:<model>`) so they never mix with real runs. `examples/minimal` and `examples/support-triage` use the package. Real-model runs happen only on demand or in a separate, opt-in job.
- Give the model key only to the jobs that run evals, and set a budget per run (`tokenBudget`, section 6).

## 13. Testing the library

- Core: unit tests with fake tasks and fake model clients.
- Types: core, scorers and judge have a test (`test/infer.test.ts`) that uses the API inside `defineEval` without generic arguments. `tsc` checks the tests, so a change that breaks inference fails the build. The test of core also declares an eval with `createTestSuite`, the function behind each `describeEval`: `task` decides the types of `run` and `score`, with no generic arguments. `@trialkit/replay` has a type test too: the functions that it returns fit the `fetch` option of an SDK client.
- Exhaustive tests, which enumerate every case instead of drawing random inputs:
  - With early stop, the verdict is always the same as with all trials (every pass and fail sequence up to 5 trials, for each verdict rule).
  - The Wilson interval always contains the observed rate, and it narrows as n grows (every n up to 200).
  - An `error` trial never turns into a `fail`: removing the `error` steps from a script changes the case outcome only to or from `error`.
- Judges: tests use fake model clients, and they include unreadable replies. A test fails when the templates in `@trialkit/judge` differ from the files in `spec/judge-templates/`.
- Model adapters: tests run the real SDK, and they never use the network. `@trialkit/judge/openai` runs the real `openai` 6 and 7 clients on a fake `fetch`. `@trialkit/judge/ai-sdk` runs `ai` 6 and 7 with the AI SDK's mock language models.
- Runner adapters: the contract suite (section 10). Each adapter also has unit tests against a fake runner, for what the contract cannot drive. The contract fails if a set check passes or fails over a subset of cases, if an adapter leaves a runner timeout on, if an eval with no case does not throw when its suite is declared, if a run that the token budget stopped does not fail its suite, and if an object of another realm does not count as plain JSON. For the test form, it checks the trial counts, the location of a `fail` and the text of an `error` in each runner.
- Shared code: `@trialkit/core/adapter` has unit tests of its own (`createSuite`: the validation, the one run of each test, the guard against random order, and the failure of `close()` for a reporter error and for `stoppedBy`). The tests of `readRuns` write files with `jsonlFile` and damage them (a cut-off last line, a byte order mark, Windows line ends, a run in two files, an unknown schema version, an unreadable file, an event without a required field), and check each problem. A test compares the table of required fields with the event schema. Tests of core and the CLI run values of another realm (`vm.runInNewContext`) through `isPlainObject`, `errorMessage`, the run labels and the error path of the CLI.
- Properties: `packages/core/test/properties.test.ts` (fast-check) and `python/core/tests/test_properties.py` (hypothesis) generate trial policies (up to 8 trials and 3 error retries) and scripts of every kind of step, and run them through `runEval` and `run_eval`. Early stop never changes the outcome of a case, and it ends a case at the trial that decides it. An error trial never changes the passes, the failures or the outcome while the retries last, and it never becomes a pass or a fail. The verdict depends on the number of passes, and more passes never lose a pass. `packages/cli/test/properties.test.ts` writes generated histories and compares each with itself, with `compareRuns` and with `trialkit compare`: no flip, no difference, no regression, except for a run that stopped early. Each file has a fixed seed and a fixed number of runs, so a failure is the same on every machine, and each property fails under a change that breaks it.
- Python parity: the contract is in `spec/`, and the tests of both languages read it.
  - `spec/fixtures/scenarios/` has the scripted runs, one file each. A case in a scenario carries a `script`, one step for each trial (`pass`, `fail`, `error`, `throw` or `skip`, with optional token usage). `error` raises an error about infrastructure, and `throw` raises one that is not, so the trial fails. A file also has a trial policy, options, set checks and the expected result: the outcome, reason and counts of each case, the result of each check, the summary (with `stoppedBy` and `usage`), the dataset hash and the order of the events. `config.json` also expects `RunStarted.config` and `configHash`, and `at-least-16-of-20.json` and `at-least-16-of-20-all-trials.json` pin a verdict of 16 passes in 20 trials, with and without early stop. `skip-after-verdict.json` pins a `ctx.skip` after the counted trials decided the verdict, and `null-marks.json` a case whose marks are `null`. `spec/fixtures/config-hash.json` pins the canonical JSON and the hash of a config.
  - `packages/core/test/scenarios.test.ts` and `python/core/tests/test_scenarios.py` run every file, so a behavior that one core has and the other lacks fails a test. The expected values came from the TypeScript runner, once, and were checked by hand. A behavior that the harness cannot script, such as a throwing `filter`, has a test in each language.
  - The dataset hash, canonical JSON, the numbers, the Wilson interval and the rate difference have their own fixtures. `dataset-hash.json` has a dataset with its canonical JSON and hash (some cases are there for the rules that leave out an absent field), and three blocks: `nullFields` (a case whose optional fields are all `null`, which hashes as the case that has none), `invalid` (datasets that cannot be hashed, with the error of each) and `testForm` (cases that have an id and marks but no input). `rate-difference.json` has an `exact` block of intervals that have the same bits in both languages, so a `Math.hypot` in one of them fails it.
  - `spec/fixtures/event-values.json` pins what `ctx.attach` and the `data` of a score accept and the error for a value that is not JSON, and `canonical-json.json` pins the reason of each value that canonical JSON refuses, also which of two problems comes first and the integers that are not doubles. `describe-value.json` pins the text of `describeValue`, with the strings and keys that look like its marks and the order of the keys. The limit of 500 levels has its own rows in `validation.json`, in the corpus of odd files (`read-runs/nested-at-limit.jsonl` and `nested-too-deep.jsonl`), and in a test of each language that writes the deepest value of each place and reads the line back. The corpus also has `huge-integer.jsonl` (an integer literal that no double holds), the two files `unicode-order-…jsonl` (names that sort differently by code point and by UTF-16 code unit) and the block `order` of `expected.json`; `read-folders.json` holds the folders with links, the order of the files and a run that two files hold.
  - Every event of every Python test is validated against `spec/schemas/events.schema.json`, with a small validator for the part of JSON Schema that the schema uses; the validator raises on a keyword that it does not know. `spec/fixtures/python-run.jsonl` is a run that `jsonl_file` wrote. The TypeScript test reads it with `readRuns` and checks each line against the schema, and a Python test reads it with `read_runs`, writes it again and compares, apart from the run id, the times, the durations and the stack traces.
  - `python/core/tests/test_adapter.py` mirrors the tests of `createSuite`, and `test_read.py` mirrors those of `readRuns` (plus cases made from real runs).
  - `pytest-trialkit` has pytester tests (section 10), for both forms (`test_form.py` covers the test form). `trialkit-report-mlflow` has the request fixtures (section 11), tests ported from the TypeScript ones, and tests of its default transport against an HTTP server in the same process.
  - The test form has shared files too, so both cores agree: `input-hash.json` (the input hash of a case), `run-attachment.json` (the `run` attachment), `trial-outcomes.json` (the outcome of a trial from what its body did: it returned, it threw an assertion error, the task threw, it threw something else, it threw an infrastructure error, a `run` that nobody awaited) and `trial-counts.json` (the text of the trial counts). `python/core/tests/test_spec_test_form.py` runs them in Python. `error-classes.json` pins the classification rule of section 6: the shape of a thrown value, and whether it is an `error` or a `fail`; each language builds its own value from the shape.
  - `pnpm parity` (section 5) asks both cores the same question for generated input, so a difference that no fixture lists fails the check. Its first run found null marks, integers beyond a double, links in a folder and the order of file names. Each difference became a row in a shared fixture, so the property is not the only guard.
  - A behavior that only one language's core has is a bug of the other: a pitfall in `AGENTS.md` records it. Pin the behavior in a scenario, or in a test in both languages.
- Packaging: the root entry of core and its `/node`, `/util` and `/adapter` subpaths, and the other runtime-neutral packages that the root package depends on (`scorers`, `judge` with its `/openai` subpath, `replay` and `report-mlflow`), load and pass a smoke test through `import` and through `require`, and in Node.js, Bun and Deno. The packed tarballs of all packages install into a scratch project, and an app compiles against them under each TypeScript version and `moduleResolution` setting that they support (the install test, section 5).
- Reporters: tests run a scripted eval into the reporter and check what it writes: the JSON Lines file, the JUnit XML, and the OpenTelemetry spans (through an in-memory exporter). Every JSON Lines line is validated against the event schema. The MLflow reporter and uploader run against an in-memory fake of the MLflow REST API. The fake refuses what the real server refuses (the limits of `log-batch`, the characters and the length of a key, a param that changes, a param key twice in one batch, a trace that does not exist), so a request that the real server would refuse fails in a test. A person checks a real server by hand before a release.
- Dogfood: `examples/minimal` runs the test form, with exact checks and a rubric judge, on a recording that `@trialkit/replay` replays. `examples/support-triage` has unit tests, a component eval with deterministic scorers and a rubric judge, a calibration of that judge against human labels, and a black-box eval that calls the example's HTTP service. CI runs all of them with a fake backend and recorded replies: the service runs in the test process, and its model calls replay the recordings of the component eval. `scripts/changed-check.mjs` asserts which test files `vitest run --changed` selects there (section 5). `docs/guide.md` shows each level with code that type-checks against the example.
- No library or CI test calls a model or another paid API.
- Before a release, a person runs the checks that need credentials or paid calls: the rubric judge through OpenAI and through Databricks Unity Gateway (through OpenRouter it agreed on 13 of 14 labels, kappa 0.857, and CI replays that recording); the TypeScript and Python MLflow reporters and uploaders against open-source MLflow and Databricks (an open-source MLflow 3.17.2 server took the TypeScript reporter's runs once during development); the Python judge and model client against a real model; and `examples/support-triage` on real models and a real environment.

## 14. Open questions

- The npm scope `@trialkit`: register the org before the first publish.
- MLflow evaluation datasets (Unity Catalog tables on Databricks) as a case source: in `report-mlflow`, or a separate `dataset-mlflow` package?
- Idempotent upload to MLflow: `uploadJsonl` does not check whether MLflow already has the run, so a file that you send twice makes two MLflow runs, and an upload that stops half way leaves the runs that it sent. Every MLflow run has the tag `trialkit.run_id`, so the uploader could find it with `runs/search` and skip it. That costs one request for each run, and it needs the permission to search runs. Does the uploader do it always, behind an option, or never?
- Python runner adapters after pytest: none, or unittest?
- The license terms for templates that copy another tool's prompt.
- `run` records the output of every task call (section 6). A history in a Git branch grows with it. Should a reporter leave out the outputs of trials that passed?

**Decided** (each decision is recorded where it applies)

- JSON Lines and CSV case files are in `@trialkit/core/node`, with the Python twin in `trialkit.core`. YAML and TOML case files are in `@trialkit/cases` and `trialkit-cases`, with the parsers as optional peers or extras, so core keeps no dependencies. They refuse documents deeper than 64 levels, because the Python parsers recurse (section 5).
- Python's OpenAI-compatible client lives in `trialkit-judge` and uses the standard library. It covers Databricks Unity Gateway without a separate model distribution (sections 5 and 9).
- Trajectory checks reuse core spans and the existing scorer/judge packages. OpenTelemetry ingestion is an explicit core subpath, not a new package or an automatic tracing hook (sections 6 and 8).

- Agent traces use the span list and projections in core, not a new case type or package. The existing tool-call scorer accepts recorded spans or, when none were recorded, the list in the task output (sections 6 and 11).

- Set checks work over case outcomes by default (`over: 'cases'`); `over: 'trials'` opts in (section 7).
- Databricks Unity Gateway is OpenAI-compatible, so `openaiModel` of `@trialkit/judge/openai` with a `baseURL` client covers it. There is no `@trialkit/model-databricks` and no `trialkit-model-databricks` (sections 5 and 9).
- Transport retries are not recorded on `TrialCompleted` (sections 6 and 7).
- Required CI calls no paid API: CI checks on recorded replies or a fake backend, and a person runs each real-model or real-server check before a release (sections 12 and 13).
- `@trialkit/report-allure` and `@trialkit/report-datadog` are not built. JUnit XML and OpenTelemetry cover CI reports and Datadog traces (section 11).
- Random test order is not supported in Jest and node:test. `set checks` ends the run, so it runs last, and a case that runs after it fails with a message that says so. Vitest pins the order with `shuffle: false` (section 10).
- The MLflow reporter is tested in CI against a fake of the REST API that enforces the limits of the real server, and a person checks a real server (section 11).
- `stoppedBy` includes `error` for a thrown callback, and `runTimeout` and `maxErrors` for run guards. These are additive enum values; `SCHEMA_VERSION` stays 1 (sections 6 and 11).
- The pytest plugin is a top-level package, `pytest_trialkit`, and not a module of the namespace package `trialkit.pytest`: pytest would read the name `pytest` for that layout and warn on every run of a non-editable install (section 10).
- Both cores behave in one way, and `spec/fixtures/scenarios/` pins it. A behavior that only one core has is a bug (sections 6 and 13).
- The Python adapter closes the runs with a hook at the end of the session, and it reports a problem as a section of the terminal summary and exit status 1. No test fails for it (section 10).
- The test form (`describeEval`, and `describe_eval` in pytest) is the primary way to write an eval in a runner. Its shape follows vitest-evals 0.17, with a plain function as the task and the output from `run`. `evalSuite` stays as the runner form of a shared definition, and `defineEval` and `runEval` stay for scripts (sections 6 and 10).
- `subject` is renamed `task` before the first release, and `dataset.id` defaults to the eval name (section 6).
- The test form stays comparable through the input that `run` gets (`CaseCompleted.inputHash`), not through a hash of the source code of a test (sections 6 and 11).
- In a test, `score` from the test context is the primary way to run a scorer or a judge in every runner. Vitest and Jest also provide the opt-in `toPass` matcher (section 10).
- Every case test shows its trial counts in the runner's own output (section 10).
- The pull request gate does not fail on the flip of a case without a gating tag. `--gate-flips` and `--no-gate-rate` change the rule, and section 11 lists what fails it by default.
- Record and replay becomes a package, `@trialkit/replay` (section 5).
- `describe_eval` has no suite name option: the eval name serves, and pytest names the tests by module and class. A test of the test form takes its marks from one source, an `EvalCase` parameter or `eval_case` (section 10).
- `trialkit compare` leaves out a case only when both runs have an input hash for it and the hashes differ. A case without a hash in one run is compared, so the first comparison after an upgrade, and a case that did not start, still count for the gate (section 11).
- A measurement that nobody outside can repeat stays out of public copy, and the design marks it as an anecdote (section 2).
- `EvalDefinition` has the trial fields at its top level, as the options of `describeEval` do, and there is no `policy` key: a `policy` key and a key that the definition does not have throw (section 6).
- A value that a task, a scorer, a set check or a test body throws is a `fail`, unless it is about infrastructure (the signals of section 6) or a mistake in the use of trialkit: then it is an `error`. A 401 or a 404 is no answer of the model, so it is an `error`. `errorRetries` retries only `error` trials (sections 6 and 7).
- trialkit records, groups, diffs and gates configs; it does not store them. A team keeps its config where it already keeps it: in code, in files, in a product database, in MLflow Prompt Registry or in a gateway route. A run takes `config` (a JSON object), `RunStarted` records it with `configHash`, and the CLI groups and compares runs by it (sections 6 and 11).
