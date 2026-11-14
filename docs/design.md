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

- A hosted store, accounts or a service. Reporters write to tools that already have one.
- A web UI beyond the opt-in local studio (section 15), an annotation tool, or storage for prompts and datasets: they stay where the app keeps them.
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
| RunResult       | What a run returns: the run id, the dataset id and hash, the case results, the check results, a summary, and reporter errors and timeouts                                                                    |

## 5. Architecture

TypeScript and Python packages provide the same core contracts, with separate integrations for runners, model clients and backends.
Applications install only the integrations they use. Shared files in `spec/` keep the implementations aligned.
The CI gate checks the packages, their consumers and cross-language behavior.

- [Package layout](#package-layout): built and planned packages.
- [Dependency policy](#dependency-policy): peer and dependency rules.
- [Package format and resolution](#package-format-and-resolution): ESM, CommonJS and TypeScript declarations.
- [Runtimes and state](#runtimes-and-state): portable code, Node.js subpaths and process state.
- [Versions and metadata](#versions-and-metadata): releases and package metadata.
- [CI and package verification](#ci-and-package-verification): gate, packed consumers and eval comparison.
- [Shared contracts and parity](#shared-contracts-and-parity): fixtures and generated cross-language checks.

### Package layout

Each integration covers one technology and all of its supported major versions.

The tables list built packages. TypeScript packages live in `packages/`.

| Package                 | Peers or dependencies                                                                                          | Provides                                                                                                                                                                                                                                                                              |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| @trialkit/core          | None                                                                                                           | Types, `runEval`, `startRun`, policies, outcomes, statistics, set checks, events, the model port and `fromStream`. `/node` provides file operations, `/util` shared helpers, and `/adapter` `createSuite` and `createTestSuite`.                                                      |
| @trialkit/scorers       | `@trialkit/core`                                                                                               | Deterministic scorers and a schema check that accepts the app's Standard Schema v1 validator.                                                                                                                                                                                         |
| @trialkit/judge         | `@trialkit/core`; optional `openai` `^4.55.0`, `^5.0.0`, `^6.0.0` or `^7.0.0`, and `ai` `^6.0.214` or `^7.0.4` | Rubric and classifier judges, versioned templates and calibration. `/openai` provides `openaiModel` for OpenAI-compatible servers; `/ai-sdk` provides `aiSdkModel` for AI SDK providers (section 9). `/generate` provides `generateCases`, which drafts cases for review (section 8). |
| @trialkit/vitest        | `@trialkit/core`, `vitest` `^4.1.12` or `^5.0.3`                                                               | `describeEval` and `evalSuite` for Vitest.                                                                                                                                                                                                                                            |
| @trialkit/jest          | `@trialkit/core`, `jest` `^29.0.0` or `^30.0.0`                                                                | `describeEval` and `evalSuite` for Jest.                                                                                                                                                                                                                                              |
| @trialkit/node-test     | `@trialkit/core`; `node:test` is built into Node.js                                                            | `describeEval` and `evalSuite` for `node:test`.                                                                                                                                                                                                                                       |
| @trialkit/replay        | `@trialkit/core`                                                                                               | `recordingFetch` and `replayFetch` record and replay JSON bodies and text streams in a JSON cassette. `/node` provides `loadCassette` and `saveCassette`.                                                                                                                             |
| @trialkit/cases         | `@trialkit/core`; optional `yaml` `^2.8.3` and `smol-toml` `^1.9.0`                                            | `/yaml` and `/toml` provide `readYamlCases` and `readTomlCases`. `/node` provides `writeCases`, which writes a draft to YAML or JSON Lines. Files have `{ cases: [...] }` and JSON Lines row fields; YAML uses the 1.2 core schema.                                                   |
| @trialkit/report-junit  | `@trialkit/core`                                                                                               | One JUnit XML file per run.                                                                                                                                                                                                                                                           |
| @trialkit/report-otel   | `@trialkit/core`, `@opentelemetry/api` `^1.0.0`                                                                | Spans through the app's tracer provider.                                                                                                                                                                                                                                              |
| @trialkit/report-mlflow | `@trialkit/core`                                                                                               | MLflow REST API over `fetch`, for open-source MLflow and Databricks. `/node` uploads recorded runs.                                                                                                                                                                                   |
| trialkit                | `@trialkit/core`                                                                                               | Unscoped CLI: `trialkit report` shows history trends; `trialkit compare` compares runs.                                                                                                                                                                                               |
| @trialkit/studio        | `@trialkit/core`, `trialkit`                                                                                   | A local page to edit a config and its cases, run trials, compare with the saved config and save a candidate. `trialkit-studio <file>` serves it on `127.0.0.1`; no other package imports it (section 15).                                                                             |

CI tests the supported floors, including Vitest 4.1.12 and 5.0.3, Jest 29.0.0 and 30.0.0, OpenAI 4.55.0 and 5.0.0, AI SDK 6.0.214 and 7.0.4, `yaml` 2.8.3 and `smol-toml` 1.9.0.

Python (`python/`) is a uv workspace with the PEP 420 namespace `trialkit`.

| Package                | Peers or dependencies                                                    | Provides                                                                                                                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| trialkit-core          | None                                                                     | Types, `run_eval`, `start_run`, policies, outcomes, statistics, set checks, events, console and JSON Lines reporters, canonical JSON, dataset hashes and `read_runs`. `trialkit.core.util` shares helpers; `trialkit.core.adapter` provides `create_suite`, `eval_settings` and `create_eval_suite`. |
| trialkit-scorers       | `trialkit-core`                                                          | Deterministic scorers.                                                                                                                                                                                                                                                                               |
| trialkit-cases         | `trialkit-core`; optional `yaml` extra with `ruamel.yaml>=0.17.11,<0.20` | `read_yaml_cases` uses YAML 1.2; `read_toml_cases` uses the standard library's `tomllib`; `write_cases` writes a draft to YAML or JSON Lines.                                                                                                                                                        |
| trialkit-judge         | `trialkit-core`                                                          | Judges, calibration, an OpenAI-compatible client over `urllib`, and `trialkit.judge.generate` with `generate_cases`.                                                                                                                                                                                 |
| pytest-trialkit        | `trialkit-core`, `pytest>=9.0.3,<10`                                     | `trialkit.pytest` exposes `describe_eval`, `eval_case`, the `run` and `score` fixtures, and `eval_suite`. The top-level `pytest_trialkit` plugin uses the `pytest11` entry point.                                                                                                                    |
| trialkit-report-mlflow | `trialkit-core`                                                          | MLflow REST API over the standard library's HTTP client.                                                                                                                                                                                                                                             |

Not built:

- `@trialkit/judge/anthropic`: an Anthropic SDK integration with an optional `@anthropic-ai/sdk` peer.
- `@trialkit/report-allure` and `@trialkit/report-datadog`: Allure with an `allure-js-commons` peer, and Datadog over HTTP with only the core peer.
- `trialkit-model-*` and `trialkit-report-*`: one distribution per other provider SDK or backend.

### Dependency policy

Packages declare integrations without bringing a second copy of an app's technology.

- TypeScript packages have no runtime, optional or bundled dependencies. SDKs, test frameworks and other integrations are peers. A peer used only by some subpaths is optional.
- Peer ranges list every tested major, not an exact pin or an open range such as `>=4`. Each integration range starts at the lowest version in its major with the APIs used and no known security advisory, including for exactly pinned companions. Drop a major if no release clears all advisories. A new major needs passing adapter tests, or the runner contract suite, before a minor release adds support. Tests cover the first supported version of each major and the current releases installed in the workspace, using fakes.
- An adapter does not import another adapter or re-export its technology peer. Its public declarations use trialkit types, not peer types. A package re-exports a core type only when its API returns that type; scorers and judge export `Scorer`.
- **Why:** peer-only integrations avoid duplicate packages. Re-exporting a returned core type lets an app emit declarations when pnpm links core only to the package that lists it.
- Python has no peers. Each requirement or extra names a trialkit distribution or that package's integration, with lower and upper bounds and no exact pin. An SDK dependency covers each supported major.
- Packages must not ship native modules, per-platform binaries, install scripts, an HTTP server, a bundler or a TypeScript loader. The one exception is `@trialkit/studio` (section 15): an opt-in development tool that serves its page on `127.0.0.1` with Node's own `node:http`, and that no other package imports.

### Package format and resolution

Package exports support both runner module formats and the TypeScript resolution modes used by consumers.

- **Package format.** [The build script](../scripts/build-package.mjs) writes ESM to `dist/esm` for every package and CommonJS to `dist/cjs` when `tsconfig.cjs.json` exists. Packages that CommonJS runners load expose `import` and `require` conditions, each with its own types.
- `@trialkit/vitest` and the `trialkit` CLI are ESM only. Their exports use `types` and `default`, without an `import` condition, so TypeScript can resolve them from a CommonJS project. **Why:** Jest still has experimental ESM support and CommonJS Jest projects need CommonJS dependencies.
- `node16`, `nodenext` and `bundler` resolve types through `exports`. `node10`, available in TypeScript 5 but removed in 7, uses `types` for a root entry and `typesVersions` for subpath declarations in `dist/cjs`; this includes the core, judge, replay, cases and MLflow subpaths. Missing subpath mappings can cause TS2307 or silently produce `any` with `skipLibCheck`.
- A CommonJS app can resolve an ESM-only package, but TypeScript reports TS1479 and asks for `import()`, except under `nodenext` in TypeScript 5.8 or later, which models `require` of ESM. The packed matrix checks TypeScript 5.4 and 7 with `skipLibCheck: false`: `node16` in CommonJS and ESM, `nodenext` in CommonJS, and `bundler`; it checks `node10` on 5.4 only.
- Both builds can load in one process. Infrastructure classification uses value signals, not class identity; run state belongs to a run. Duplicate-suite tracking is per file and core copy and clears when that file's suites close. Import `evalMatchers` and `describeEval` from the same adapter copy; a matcher from another copy rejects. `score` needs no lookup (sections 6 and 10).

### Runtimes and state

Runtime-neutral entries use ECMAScript and shared web APIs, with Node.js-only code in explicit subpaths.

- `core`, `scorers`, `judge` and its model clients, `replay`, `report-mlflow` and `report-otel` work with shared APIs such as `AbortSignal`, `crypto`, `fetch` and the web request and response types. Core's `/util` and `/adapter` are neutral too. The target runtimes include Node.js, Bun, Deno, browsers and edge workers.
- File operations live in `@trialkit/core/node`, `@trialkit/replay/node` and `@trialkit/report-mlflow/node`. Runner adapters, `report-junit` and the CLI need a runner or file system and are not in the neutral group. Biome forbids Node.js modules and Node.js globals such as `process` and `Buffer` outside `src/node/` in the neutral packages.
- Packages use no global state: they do not read environment variables, patch globals or register tracer providers. The app passes settings and supplies its own provider.
- The Node.js floor is 22.23.4, set by the site's Astro version; each npm package declares `engines.node: >=22.23.4`. The Python floor is 3.11. The package verifier checks that `engines.node` exists, not its value.

### Versions and metadata

The npm packages and Python distributions release together under one version.

- The first release is `0.1.0`. `pnpm pack` converts the core peer `workspace:^` to `^0.1.0`; Python requires `trialkit-core>=0.1.0,<0.2`. These ranges accept `0.1.x`, so a new core minor needs a release of every package. From `1.0.0`, the ranges are `^1.0.0` and `>=1.0.0,<2`.
- The `VERSION` constants in TypeScript core, the CLI and Python core match their manifests; tests check them.
- npm metadata includes `repository` with `directory`, `homepage`, `bugs`, `keywords` and `publishConfig.access: public`. Python metadata includes `[project.urls]` and `keywords`. Published READMEs use absolute links. Wheel tests check Python module lists, metadata and templates.

### CI and package verification

The CI gate checks the same workspace on supported runtime floors and current versions.

- [CI](../.github/workflows/check.yml) runs on Linux and Windows with Node.js 22.23.4 and Python 3.11, and with Node.js 26 and Python 3.15. The job limit is 30 minutes; each runner contract call has 600 seconds.
- `pnpm check` runs `lint`, `typecheck`, `build`, `test`, `verify:packages`, `smoke`, `parity`, `test:contract`, `check:docs` and `check:changed`, in that order. The [check table](../CONTRIBUTING.md#checks) gives commands and coverage.
- Workflows pin Node.js, Python, uv, Bun and Deno to exact versions; runner images float. The uv version must satisfy every `uv_build` range. CI fails rather than skipping a missing Bun, Deno or required Python test dependency. The pytest plugin wheel test builds offline.
- OpenTelemetry tests use JavaScript API 1.0.0, SDK 2.8.0 and 2.12.0, and Python SDK 1.45.2. The lowest-runtime legs also test and typecheck with Python SDK 1.45.1, even after an earlier failure unless cancelled. Tests use local providers and in-memory exporters; SDKs are development-only.
- The shared case-file corpus runs against the installed YAML and TOML parsers and their floors, `yaml` 2.8.3 and `smol-toml` 1.9.0. Lowest-runtime CI also runs the Python cases tests with `ruamel.yaml` 0.17.11.
- [Package verification](../scripts/verify-packages.mjs) enforces dependency, import, declaration, metadata, version and README rules. Built imports must be peers, Node.js built-ins or modules supplied by a peer. It runs publint and `@arethetypeswrong/cli` on packed tarballs; the separate install test covers `node10`.
- [Packed consumers](../scripts/install-test.mjs) compile every entry and load available entries and the CLI. The declaration matrix uses `--legacy-peer-deps`, which does not prove peer resolution; it also checks pnpm-style links without a direct core import. Separate npm `node:test` and pnpm Vitest and Jest consumers use strict peer checks, run passing and quality-failing evals, and check runner reports and JSON Lines verdicts. They reject unexpected `ai` or `openai` installs. Runner dependencies come from offline copies of locked fixtures; packed-peer resolution may use the registry with a fresh metadata cache.
- Smoke tests exercise built entries, file round-trips, a runner-free suite, timeouts, scorers, judges, replay and reporters in Node.js, Bun and Deno. The runner contract suite uses injected package copies so each fixture resolves its own peers (section 10).
- Documentation checks cover named packages, spec files, events, directories and check steps, generated reports and comparison output, and local paths in example and spec data. The changed-test check verifies which support-triage tests Vitest selects for each kind of change. See the [check table](../CONTRIBUTING.md#checks) and the [documentation rules](../AGENTS.md#keep-the-docs-current).
- No test, gate script or unattended CI job calls a model or another paid API. The pull-request [eval gate](../CONTRIBUTING.md#pull-request-eval-gate) compares replayed head and base runs on the Linux Node.js 26 leg. Baseline preparation, a baseline run and at least one comparison are required. Unmatched head series are `notCompared`; regressions and lost verdicts fail. A separate job updates one comment, except on fork pull requests. [CI rights](../CONTRIBUTING.md#secrets-and-ci-rights) define workflow permissions and secrets.

### Shared contracts and parity

Both languages implement the contracts in `spec/`, rather than sharing implementation code.

- Change a contract in `spec/` first and update both implementations in the same commit. TypeScript uses camelCase option objects; Python uses snake_case keyword arguments. Event field names are the same in both.
- The shared event schema, runner scenarios, dataset hashes, MLflow requests and judge prompt fixtures test the corresponding implementations in both languages (section 13). Templates are data in `spec/judge-templates/`.
- [The parity tool](../scripts/parity.mjs) sends generated inputs to built TypeScript core and one Python oracle process. Fixed-seed fast-check properties fail on a difference and print the seed and smallest case. They cover canonical JSON, value and number text, event validation and nesting, Wilson intervals and rate differences bit for bit, error classes, dataset hashes, file and folder readers, case files and scripted runs including budgets, outcomes, checks, summaries and events. TypeScript events also must match the schema.
- Parity needs a build and the Python workspace; [development commands](../CONTRIBUTING.md#development) and [agent commands](../AGENTS.md#commands) cover setup and selecting properties.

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
| [API differences](#api-differences)                           | Name the functions that only one language has.                       |

### Forms

The definition form and the test form make the same events, results, and reporter input.

- **Definition form:** `EvalDefinition` holds a dataset, `task`, scorers, set checks, and the four trial fields at its top level. It has no `policy` key. `runEval` runs it in a script; `evalSuite` runs it in a test runner; `calibrate` reuses its parts.
- **Test form:** `describeEval` is the primary form. It declares cases in the runner's style: TypeScript adapters use `describeEval`; pytest uses `describe_eval`. The body of each declared test supplies that case's trials.
- **Shared semantics:** policy, early stop, verdicts, filters, budgets, reporters, labels, and events come from the same engine. A reader can process a test-form run as it processes a definition-form run.

### Test form

The test form maps one runner test to one case while core controls trials, timeouts, and outcome rules.

For exact `describeEval` options, marks, and runner-specific limits, see the [Vitest reference](../packages/vitest/README.md#the-tests) and [pytest reference](../python/core/README.md#the-test-form).

| Rule                               | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run boundary                       | One `describeEval` call is one eval and one run. `RunStarted` occurs when its first test starts; `RunCompleted` occurs in its closing hook.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Cases and marks                    | Tests declare ordered cases. A case id is non-empty, unique, and cannot be `set checks` when checks exist. `it.for(rows)` makes one case per row, expands `$key` or `$a.b` in its name, and takes row marks from `tags`, `metadata`, `skip`, and `xfail`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Declaration                        | `describeEval` validates immediately. It rejects unknown keys with a useful suggestion, invalid marks, no cases, `it.for([])`, an async declaration callback, and calls to `it` after the callback returned. Load data before declaration.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Trial body                         | Core invokes the body once for each counted trial and permitted error retry, with a new context. Return or resolve to pass; `ctx.skip(reason)` skips the case; a thrown value follows the shared classifier. Misuse wins before a body throw: refused runner feature, unawaited call, rejected core call, then the body error.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `run(input)`                       | It calls the task with the trial context and returns the raw output. Both forms record a reserved `run` attachment: the input is a copy of the JSON value the task received, JSON output stays JSON, other output becomes `describeValue` text, and a task throw has no output. When the task threw and left its input as something that is not JSON, the input is recorded as `not JSON: <reason>` and the task's error stays the result; when the task returned, such an input is misuse. `ctx.attach` cannot use the name. The first input fixes the case input across trials; later calls in one trial are steps that comparison ignores. A normal task throw can reach and be caught by the body, but an infrastructure error remains an error. |
| `score(scorer, output, expected?)` | It supplies the case id, marks, latest `run` input, and expected value, then records the scorer's own name and version. A judge also records its template, prompt hash, and model (section 8). A bad result is misuse; an infrastructure throw errors the trial; another scorer throw becomes a failed score. A non-passing score throws, but a body may catch that error and pass while the recorded score remains. A trial cannot record a duplicate scorer name or `assert`.                                                                                                                                                                                                                                                                      |
| Awaiting and selection             | An unsettled `run` or `score` makes the trial an error and cannot start work after the trial ended. Each pass or fail records `assert@1`; an error records no score. `it.only` and `it.skip` are runner selection, so excluded cases can make checks partial. A `skip` mark instead records a skipped case and leaves it out of checks.                                                                                                                                                                                                                                                                                                                                                                                                              |

Classification does not depend on an assertion-error class, so it works across realms and package copies; pytest uses the same rule. An infrastructure error cannot become a pass because the body caught it.

In TypeScript, `run(input)` starts the task at the call. In Python, it returns a coroutine and starts the task when awaited. Both forms require awaiting the result.

### Definition and lifecycle

The definition form exposes one portable evaluation contract and a small adapter boundary.

| Area                      | Contract                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Definition                | An eval has a non-empty name, a non-empty ordered dataset, a task, and at least one uniquely named scorer. `dataset.id` defaults to the eval name but does not change the dataset hash. Cases have unique non-empty ids and may carry `expected`, tags, metadata, `skip`, or `xfail`; a decided fail becomes `xfail`, and a decided pass becomes `xpass`.                                         |
| Task, scorer, and context | A task may return a value or promise. Scorers have a non-empty name and version; change the version when scoring logic changes. `TrialContext` provides the case id, one-based trial number, cancellation, trace id, JSON attachments, finished spans, usage, metrics, and `skip`. The last metric value for a name wins.                                                                         |
| Inference                 | Dataset and task types infer `I`, `O`, and `E`; `NoInfer` stops a scorer factory from widening them. A normal TypeScript call needs no generic arguments and requires TypeScript 5.4 or later.                                                                                                                                                                                                    |
| Run boundary              | `startRun` validates, hashes the dataset, emits `RunStarted`, and returns a `Run`. A dataset case id can start once; an id outside the dataset is rejected. `runCase` accepts a case-only signal; `finish()` is idempotent and evaluates checks, emits completion, and closes reporters subject to their deadline. `runEval` can run cases concurrently while trials of one case stay sequential. |
| Results                   | `RunResult` keeps ordered cases and checks, summary, hashes, and non-fatal reporter errors. The result types and fields are in the [core results reference](../packages/core/README.md#results); reporter errors never change an outcome.                                                                                                                                                         |

`runEval` always finishes and waits for reporters, subject to the TypeScript reporter deadline below. If `filter` throws, it stops new work, records `stoppedBy: 'error'`, finishes, then rethrows. `runCase` does the same for that case without an event for it. A rejected call to `runCase`, such as a duplicate, a case outside the dataset, or a call after `finish()`, does not mark the run.

### Values and validation

Core validates data before work starts or an event is written, so a typo cannot silently change an eval and a reporter never receives an invalid value.

| Area                    | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Definitions and options | Validation checks names, unique scorer/check/case names, case marks, labels, policy, limits, and runner options. Unknown fields name the closest valid field; `policy` is explicitly rejected because trial fields belong at the definition top level. Omitted, `undefined` or `null` option fields use their documented defaults.                                                                                                                       |
| Policy                  | Only `trials`, `verdict`, `earlyStop`, and `errorRetries` become `RunStarted.policy`. A verdict is `all`, `majority`, or a valid reachable `atLeast`; `earlyStop` is boolean. `rate()` accepts only `cases` or `trials`.                                                                                                                                                                                                                                 |
| Dataset identity        | The dataset hash is `sha256:` plus canonical JSON of each case id, input, expected value, tags, metadata, `skip`, and `xfail`; it excludes the dataset id. Absent or null optional fields and empty tags or metadata are omitted. A changed skip or xfail mark changes the hash.                                                                                                                                                                         |
| JSON values             | Inputs, expected values, metadata, config, attachments, and score/check data follow the shared JSON rules: finite double semantics, canonical key order for hashes, and a 500-level limit. Dataset and config hashes reject lone surrogates; event values escape them. [The core reference](../packages/core/README.md#json-values) and shared [value contract](../spec/README.md#values-that-are-not-json) define the exact accepted values and errors. |
| Run config              | `config` is a plain JSON snapshot of settings under test, not a setting that trialkit stores, edits, or applies. `undefined` and `null` omit it, while `{}` is a config. Config members that are not JSON, including `undefined`, are refused. `RunStarted` retains caller key order and also records a canonical hash; keep secrets out of it.                                                                                                          |
| Event payloads          | `ctx.attach` validates and copies its value at the call site; score/check data also validate there. A bad value is misuse and becomes an error there, rather than reaching a reporter. [Event-value rules](../spec/README.md#values-in-events) define their depth and surrogate difference.                                                                                                                                                              |

### Execution and stopping

Core runs work concurrently only where it cannot change a case's trial order, and it records every stop that prevented work.

| Area                | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scorers             | After a task returns, its scorers start together. A task throw produces no scores. An invalid score is an error; a non-infrastructure scorer throw records a failed score; an infrastructure throw ends the trial in error and aborts siblings that observe the signal. The event retains the error name, message, stack, and up to three cause links.                                                                                                   |
| Usage               | `addUsage` accepts AI SDK v6/v7 totals, including nested details; `withUsage` records usage without changing task output. Null fields are absent and an empty usage object records nothing. Counts round, USD cost does not, and unknown optional fields stay absent. `usageBy` appears only when a scorer reports usage. Usage before `ctx.skip` still counts, although that trial has no completion event.                                             |
| Time and guards     | `trialTimeoutMs` defaults to 120000 ms because adapters disable their own timeouts. A task, scorer or body that returns after its deadline times out even if it blocked the timer. `runTimeoutMs` starts at `RunStarted`; `maxErrors` includes retries. Their guards abort active trials, prevent new work, and end before set checks and reporter closing. TypeScript bounds reporter closing by `trialTimeoutMs`, and never by less than 120000 ms.    |
| Signals             | A run signal errors active trials and skips unstarted cases; a started case without a verdict errors. A case-only signal has the same effect only on that case, and a pre-aborted one skips it. A case signal is not a run stop cause.                                                                                                                                                                                                                   |
| Budget              | `tokenBudget` counts reported input plus output tokens. Active trials finish, so concurrency can overshoot by about one trial per active case. It stops new trials and makes an incomplete case skip. An adapter fails its closing suite when a budget was set but the task reported no usage.                                                                                                                                                           |
| Summary and closure | The first stop cause wins and `stoppedBy` appears only when it changed what ran. `ok` is false for no verdict, any failure or error, a guard that stopped work, or a runtime-partial check; a selected subset can still pass. `xfail` and `xpass` are verdicts but do not otherwise fail the run. After a trial ends, later context writes do nothing; after `finish()`, events are dropped and no trial starts. Core does not record transport retries. |

Set checks use the same result validator. A thrown `where` or infrastructure `evaluate` ends the check in error; another `evaluate` throw ends it in fail. A partial check follows `partialChecks`. A guard that reaches its limit after all work has a verdict does not set `stoppedBy`.

### Spans and trajectories

Core records finished agent operations as data; it does not import OpenTelemetry, read a global tracer, or join production tracing.

- `ctx.log(message, data?)` and Python `ctx.log(message, *, data=None)` snapshot JSON and emit a `trialkit.log.v1` attachment. Sequence and monotonic offsets are trial-local. The limit is 8 KiB per payload, 256 KiB total and 1,000 entries per trial; invalid calls are misuse, and late calls do nothing. Python performs capture and emission under the context lock. The [log contract](../spec/README.md#trial-logs) defines the wire shape.
- `ctx.span` validates a finished span and exposes recorded spans through `ctx.spans`. Parents precede children; `toolCalls` / `tool_calls` and `modelCalls` / `model_calls` preserve record order. The [agent-span contract](../spec/README.md#agent-spans) sets fields, limits, and JSON rules.
- `@trialkit/core/otel` and `trialkit.core.otel` import explicitly collected finished spans from one trace. An optional origin makes times trial-relative; without one, times are omitted. They order parents first, detach missing parents, and ignore resources, events, and links. `@trialkit/core/ai-sdk` converts completed AI SDK results without an AI SDK runtime dependency.
- `@trialkit/report-otel` exports recorded spans to an app-owned telemetry pipeline. Test collection stays separate from production tracing.
- Trajectory checks use recorded order: `toolPolicy` / `tool_policy` require an active restriction and can allow or forbid tools, limit calls, and reject repeated identical calls; `trajectoryJudge` / `trajectory_judge` uses `trajectory.v1` only when the caller chooses to send captured messages and tool content. Missing spans are misuse. Recorded order does not prove that a tool result was used semantically.
- `toolCalls` / `tool_calls` compare JSON results only with `results: 'equal'` or `'subset'` (`results="equal"` or `"subset"` in Python). The default is `ignore`, independent of argument matching. Every expected call needs a result when results are compared. Missing recorded results and error-status spans never match; null is a result, and strings are not parsed. Each list may have at most 2000 calls, and at most 256 with the order `any`, whose search for an assignment grows with the cube of the lists. The matching compares every pair of calls and blocks until it ends: about 0.5 s in TypeScript and 2 s in Python for two lists of 2000 calls. The scorer is at version `3`.

### Comparability and case files

The test form identifies what it ran without pretending that a test source file is a comparable input.

- At run start, a test-form dataset hash covers declared case ids and marks, not arbitrary `it.for` row values. When the first `run` input is known, `CaseCompleted.inputHash` is `sha256:` plus its canonical SHA-256 hash. Definition-form cases capture their input before the first trial for the same hash. `compare` compares a case only when both hashes match.
- These hashes do not cover expected values or assertions in a test body, body source, direct task inputs outside `run`, task code, prompts, or models. Labels record the latter. Changing a body does not change `assert@1`.
- `readCases` / `read_cases` streams one UTF-8 `.jsonl` or `.csv` file into ordered cases. JSON Lines has one case object per line; CSV requires `id,input`, supports optional `expected,tags`, and uses other columns as string metadata. The reader reports the first bad physical line or row. The loaded cases hash as inline cases and do not include the file path. TypeScript keeps the loader in `@trialkit/core/node`; Python exports its twin from core. See the [TypeScript file reference](../packages/core/README.md#cases-from-a-file) and [shared file contract](../spec/README.md#cases-from-a-file).
- `casesFromRows` / `cases_from_rows` validates rows that an app already has (a database, an API, another parser) with the same case rules, so a case source need not be a file. `source` names where the rows came from, and the optional `lines` give the line of each row. A problem reads `<source>:<line>: <reason>` with lines and `<source>: row <n>: <reason>` without. The function reads no file: TypeScript exports it from the runtime-neutral root, and Python exports it from core. The file readers use the same check for each row. See the [TypeScript reference](../packages/core/README.md#cases-from-rows), the [Python reference](../python/core/README.md#cases-from-rows) and the [shared contract](../spec/README.md#cases-from-rows).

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

### API differences

Both languages give the same function the same name, in `camelCase` or `snake_case`. These names exist in one language only.

| Name                                                        | Language   | Note                                                                                                                                    |
| ----------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `fromStream`                                                | TypeScript | Turns a JavaScript stream into a task. Python has no twin.                                                                              |
| `jsonl(sink)`, `LineSink`                                   | TypeScript | Writes events to any line sink. Python has `jsonl_file` only; Node.js has `jsonlFile` in `@trialkit/core/node`.                         |
| `fromFunction`, `ModelClient` in core                       | TypeScript | Python keeps them in `trialkit.judge` (section 9).                                                                                      |
| `check` option of `readRuns`                                | TypeScript | `read_runs` has `attachments` and `run_ids` only (section 11).                                                                          |
| `spansOf` in `@trialkit/core/ai-sdk`                        | TypeScript | Python has no AI SDK adapter.                                                                                                           |
| `dataset_hash`                                              | Python     | Exported at the root. `datasetHash` is internal in TypeScript, and `RunResult.datasetHash` carries the value.                           |
| `PassRates`                                                 | Python     | Names the result of `pass_rates`. `passRates` returns an inline type.                                                                   |
| `call_in_thread`, `case_row`, `check_paths`, `whole_number` | Python     | In `trialkit.core.util`. JavaScript has no threads and one kind of number, a case there is a row already, and its packages check paths. |

## 7. Trials, outcomes and statistics

Each case runs up to `trials` counted trials, and a verdict rule turns their passes and fails into one case outcome.
For fields and usage, see the [core reference](../packages/core/README.md#trialpolicy), the [Python reference](../python/core/README.md#definitions) and the [guide](guide.md#trial-policies).

- [Outcomes](#outcomes): what counts in a pass rate.
- [Trial policy](#trial-policy): how counted trials become a verdict.
- [When a case stops](#when-a-case-stops): what each cause of a stop does.
- [Statistics](#statistics): intervals and the counts that reports share.
- [Set checks](#set-checks): rate checks that never pass or fail over a subset.

### Outcomes

Only `pass` and `fail` count in pass rates; an `error` says nothing about quality.

- **`pass`, `fail`:** the scorers decided (definition form), or the body did (test form: it returned, or it threw). A thrown value is a `fail` unless it is about infrastructure (section 6). So a parser error on the reply of the model, an app `TypeError` and a failed assertion lower the pass rate.
- **`error`:** not a quality result. The task, a scorer, the test body or a judge threw an infrastructure value (section 6), or trialkit was misused. A case also ends in `error` when its counted trials did not decide the verdict and no more trial starts ([When a case stops](#when-a-case-stops)).
- **`skip`:** the case did not run to a verdict. A `skip` mark, `filter`, an aborted run or case, the token budget, a run guard or `ctx.skip(reason)` caused it.
- **`xfail`, `xpass`:** a known-failure mark turns a decided `fail` into `xfail` (it failed as expected) and a decided `pass` into `xpass` (remove the mark).

### Trial policy

Four fields set how many trials count and how they decide a case. They sit at the top level of a definition and of the options of `describeEval`, with no `policy` key (section 6).

| Field          | Default | Meaning                                                                                                                                                                                       |
| -------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trials`       | `1`     | Most trials per case that count toward the verdict. A `pass` or a `fail` counts; an `error` trial never does.                                                                                 |
| `verdict`      | `'all'` | Passes a case needs. `'all'`: `trials`. `'majority'`: more than half of `trials`, `floor(trials / 2) + 1`. `{ atLeast: n }`: `n`, an integer from 1 to `trials` (section 6 lists the errors). |
| `earlyStop`    | `true`  | Stop when the remaining trials cannot change the verdict.                                                                                                                                     |
| `errorRetries` | `0`     | Extra trials for `error` trials. They do not count toward `trials`.                                                                                                                           |

- `earlyStop: false` gives a fixed number of trials per case, unless errors end the case first (with `errorRetries: 0`, one `error` trial does). Use it to measure pass rates and to compare two versions with intervals; set `errorRetries` for flaky infrastructure.
- `errorRetries` retries only `error` trials (an outage, a rate limit, a judge reply that does not read), and the case stops when they outnumber it. A `fail` counts toward `trials`, so it is never retried. Another trial is what `trials` is for.
- Transport retries (429, 5xx, a reset connection) belong in the model client or the task. They are not trials, and core does not record them (not built).
- A majority verdict per case is a smoke signal, not a measurement: at a true pass rate of 70%, a majority of 3 passes in 78% of runs (the [guide](guide.md#what-a-majority-verdict-tells-you) has the table).

### When a case stops

A decided verdict stands, whatever ends the case later (error trials, a guard, an abort, `finish()` or `ctx.skip`). With `verdict: 'all'`, `trials: 3` and `earlyStop: false`, a `fail` followed by an `error` is a `fail`. One exception: a runner feature that core refuses ends the case in `error` after a decided verdict too (section 10).

An open verdict (the counted trials have not decided it) takes its outcome from the cause:

| Cause                                                                                           | Outcome | Reason                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The `error` trials outnumber `errorRetries`, even when a guard also fired                       | `error` | The error of the last trial, `<name>: <message>`. An abort that ended the last retry shows as `AbortError: ...`.                                                                       |
| A run guard (`runTimeoutMs`, `maxErrors`) or the token budget keeps another trial from starting | `skip`  | `<cause> before the verdict`: the cause is `run timed out after <n> ms`, `error limit of <n> reached` or `token budget of <n> reached`. A case that did not start has the cause alone. |
| The run signal aborts                                                                           | `error` | `run aborted before the verdict` (`stoppedBy` is `'signal'`).                                                                                                                          |
| The signal of `runCase` aborts                                                                  | `error` | `case aborted before the verdict` (no `stoppedBy`).                                                                                                                                    |
| `finish()` ends the run while the case runs                                                     | `error` | `run finished before the verdict`. Nobody records that result.                                                                                                                         |
| A trial calls `ctx.skip(reason)` (`pytest.skip(reason)` in pytest)                              | `skip`  | The reason of the call.                                                                                                                                                                |

- `; last error: <name>: <message>` follows an abort or `finish()` reason only when the last recorded trial ended in `error`. A trial that failed adds none. An error that a later trial superseded is not in the reason: an `error` trial, a `pass` trial, then an abort gives the cause alone.
- A `skip` after some trials keeps their counts (`passes`, `failures` and `errors` can be more than 0). The trial that called `ctx.skip` is not counted, has no `TrialCompleted` event and starts no later trial. Its tokens count toward `summary.usage` and `tokenBudget`. It never sets `stoppedBy` and is never an `error` trial.
- The scenario fixtures `run-timeout.json`, `max-errors.json` and `skip-after-verdict.json` pin these rules in both languages (section 13).

### Statistics

Core computes 95% intervals and pass counts with three functions (Python: `wilson`, `rate_difference`, `pass_rates`). `wilson` and `rateDifference` throw a `RangeError` (Python: `ValueError`) for counts that are not whole numbers with `0 <= passes <= n`, and `rateDifference` also throws for a rate with `n = 0`.

- `wilson(passes, n)` returns `{ low, high }`, the 95% Wilson interval of a pass rate. 19 of 20 gives 76% to 99%. With `n = 0` it is `[0, 1]`.
- `rateDifference(a, b)` returns `{ difference, low, high }`: `a - b` for two rates `{ passes, n }`, with a 95% Newcombe interval.
- `rateDifference` takes `sqrt(x*x + y*y)` where the method has a root of two squares, not `Math.hypot`. **Why:** `Math.hypot` and `math.hypot` of Python round differently in the last bit. Basic operations give Python's `rate_difference` the same bits (`spec/fixtures/rate-difference.json`, block `exact`).
- `passRates(results)` returns `{ cases, trials }`, each a `{ passes, n }` rate. `cases` is the `pass` cases out of the `pass` and `fail` cases. `trials` is the passing trials out of the counted trials of those cases. A case that ended in `error`, `skip`, `xfail` or `xpass` is in neither count, and neither are its trials. `rate()`, `trialkit report`, `trialkit compare` and the MLflow reporter count this way, so a set check and a report give the same numbers.

### Set checks

A set check turns the cases of a slice, or of the whole eval, into one outcome, and it never passes or fails over a subset.

- `rate({ name, where?, over? }).atLeast(threshold)` builds a `SetCheck`, for example `rate({ name: 'no false blocks', where: tag('regression') }).atLeast(1)`. The threshold is from 0 to 1; the [core reference](../packages/core/README.md#set-checks) lists the options.
- A custom `SetCheck` has a `name`, an optional `where` (default: all cases) and `evaluate(results)`, which returns `{ value, pass, reason?, data? }`.
- `over: 'cases'` (default) rates passing cases. `over: 'trials'` rates all counted trials: use it with a fixed number of trials per case (`earlyStop: false`).
- Set a threshold from the low bound of a baseline, not from the rate of one run.

A check runs after all cases of its eval. Core decides these outcomes before it calls `evaluate`, and the first row that applies wins:

| Situation                                                                                                                                                                                                                | Outcome and reason                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| No case is covered: none matches `where`, or every match has a `skip` mark (left out by design)                                                                                                                          | `error`, `no cases match`: a misconfigured check, not a quality result                                                             |
| A covered case has no result or ended in `skip` (a name filter such as `-t <case id>`, a shard, a runner skip, `filter`, `ctx.skip`, the token budget or, in Jest and node:test, random order that runs the check first) | `skip` by default, or `fail` with `partialChecks: 'fail'`, for a CI job that requires every check; `partial: <k> of <n> cases ran` |
| A covered case ended in `error`                                                                                                                                                                                          | `error`: its quality is unknown                                                                                                    |
| Every covered case ended in `xfail` or `xpass`                                                                                                                                                                           | `skip`                                                                                                                             |

- Otherwise `evaluate` gets the covered `pass` and `fail` cases (`xfail` and `xpass` do not count in a rate: their status is known and reported per case).
- A `where` that throws, or an `evaluate` that throws an infrastructure value, ends the check in `error` (`the check threw: <message>`). Any other value that `evaluate` throws is a `fail`, with its message as the reason.
- In a runner adapter, an eval's set checks are one test, `set checks`, declared after the case tests (section 10). It is never a hook. **Why:** some reporters copy hook output to every test of the file.
- A check does not depend on test order. It reads the case results that the adapter recorded in the same process, so a check that runs too early is `skip` (partial).

## 8. Judges

A judge is a scorer that asks a `ModelClient` (section 9) to grade an output. An unreadable reply or a failed model call ends the trial in `error`, never in a verdict.
Built in `@trialkit/judge` and `trialkit-judge`. For options and examples, see the [TypeScript](../packages/judge/README.md) and [Python](../python/judge/README.md) references and the [guide](guide.md#judges-for-free-text-with-a-calibration).

- [Judge scorers](#judge-scorers): the four judges.
- [Prompt templates](#prompt-templates): prompts as data.
- [What a judge sends](#what-a-judge-sends): pickers, context and temperature.
- [Model calls and replies](#model-calls-and-replies): strict replies and errors.
- [Scores and comparability](#scores-and-comparability): what a score records.
- [Trajectory judge](#trajectory-judge): grading recorded spans.
- [Case generation](#case-generation): drafting cases for review.
- [Calibration](#calibration): agreement with human labels.
- [Metric recipes](#metric-recipes): opt-in semantic rules and selected evidence.

### Judge scorers

Each judge is a core `Scorer`, and `reason` always comes from the reply. Three judges take your rubric; `metricJudge` asks one fixed, built-in question about typed evidence.

| Judge                                  | Decides                                                              | Score                                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `rubricJudge` / `rubric_judge`         | Whether the output meets the rubric                                  | `value` is 1 for a pass, 0 for a fail; `pass` is the `pass` of the reply                                    |
| `classifierJudge` / `classifier_judge` | Which label of `choices` fits the output                             | `value` is the score of the label, from 0 to 1; `pass` is `pass(label)`, by default a score of at least 0.5 |
| `trajectoryJudge` / `trajectory_judge` | Whether the recorded spans meet the rubric                           | As the rubric judge                                                                                         |
| `metricJudge` / `metric_judge`         | Whether the evidence meets one built-in metric (`faithfulnessV2`, …) | As the rubric judge for a verdict metric; as the classifier for a label metric (`contextSufficiencyV2`)     |

- Use a judge for free text only. For a class, extracted fields or numbers, use deterministic scorers.
- In the test form (section 6), `await score(judge, output, expected?)` runs a judge. Its pickers see the latest `run` input and the `expected` argument. A judge decides `pass` itself, so there is no threshold argument.
- Python: `pass_label` is the classifier callback. `calibrate` takes `trial_timeout_ms` and has no `signal`: cancel the awaiting asyncio task.
- `metricJudge(metric, options)` takes a `Metric`: a template with the types of its evidence fields (`request`, `answer`, `sources`, `reference`, `tools`, `successCriteria`, `plan`, `planSpanId`, `conversation` and the optional `target`) and, for a label metric, of its labels. The metric fixes the evidence, its text in the prompt and the reply, so there is no template, `input`, `output`, `context` or `expected` option. Without `evidence`, the output is the evidence: in the test form, the `output` argument of `score`, whose type is the output type of the scorer and can differ from the output of the task. With it, a function of the case and the output of the task returns the evidence. Its fields are checked before the model call, and a bad field is misuse. A metric of the agent process also grades the spans that the trial recorded, which no evidence field names: a trial that recorded none is misuse. `rubric` is an addendum that a metric can require, `pass` (`pass_label`) is for a label metric only, and the other judges refuse a metric template. TypeScript infers the evidence type from the metric: annotate the parameters of `evidence`, because `defineEval` types its scorers before it reads the task. The score records `evidence: "fields@1"`, the rules that make the evidence text, so `settingsHash` covers them. The [template contract](../spec/judge-templates/README.md#metric-templates) and `spec/fixtures/metric-evidence.json` pin the rules in both languages.
- Classifier labels keep insertion order; canonical unsigned decimal labels are refused in both languages, and so is a label that core cannot write as JSON (for example a lone surrogate). A classifier checks all other options first. Then it resolves the pass callback once per label at creation and rejects a thrown error or non-boolean result.

### Prompt templates

A prompt is versioned data that both languages load. The [template contract](../spec/judge-templates/README.md) defines every field and rule.

- **Files.** `spec/judge-templates/<id>.v<version>.json`: generic rubric, classifier and trajectory templates, and the version 2 [metric templates](#metric-recipes). The generator assembles a version 2 file from shared text (`parts.json`) and one definition (`metrics/<id>.json`); it never rewrites a released file, and a test fails when the newest version of a metric differs from its assembly, so a changed part needs a new version of each metric that uses it.
- **Versions.** A released version never changes; new text is a new version. **Why:** a changed prompt changes verdicts, so runs that used the old text must stay comparable.
- **Copies.** `@trialkit/judge` ships the files as code, because an installed package cannot read `spec/`; `trialkit-judge` ships the JSON in its wheel. In each language, a test fails when a copy differs from `spec/`, and another checks the assembled prompts against `spec/fixtures/judge-prompts/`.
- **Fields.** `output` is `verdict` (a pass or fail reply) or `choice` (a label reply), and `schema` describes exactly that reply. Optional `requires: ["expected"]` requires a nonblank reference; optional `labels` fixes classifier labels and order. A metric template also declares `evidence` (its fields: `request`, `answer`, `sources`, `reference`, `tools`, `successCriteria`, `plan`, `planSpanId`, `conversation`, `target` and `spans`; `target` is optional and follows `conversation`), `rubric` (`optional` or `required`) and, for `choice`, `choices` (the score of each label). `system` holds the rubric and labels; `user` holds case evidence. Built-in templates are deeply immutable.
- **Placeholders.** `{{input}}`, `{{output}}`, `{{expected}}`, `{{rubric}}`, `{{context}}` and, in a `choice` template, `{{choices}}`. A metric template has exactly its declared placeholders instead: one per evidence field in `user`, and `{{rubric}}` (and `{{choices}}`) in `system`. Rendering is one pass of text replacement, with no logic.
- **Your own template.** `loadTemplate(data)` (`load_template`) checks parsed JSON and returns the template. It throws a `TypeError` for a bad field or an unknown placeholder, and a judge throws for a template whose `output` kind does not fit it.
- Not built: a template that matches promptfoo's llm-rubric prompt and verdict rules, for teams that leave promptfoo. It waits for the license question (section 14): a template that copies another tool's prompt keeps the source's license notice.

### What a judge sends

A judge sends only what you name, because it calls a paid model.

- **Pickers.** The `input`, `output` and `expected` pickers each take one value, not the case; the `context` picker takes the case and the output. A picker returns text; without one, a non-string `input` or `output` becomes canonical JSON. Null, undefined or an unrenderable value is misuse and requires an explicit picker. `@trialkit/scorers` uses the same picker words.
- **Reference answer.** `expected` is a fixed string for every case, or a picker that is not called for a case without `expected` (`null` included). By default the judge sends only a string case reference; other values show as `(none)`. Templates that declare `requires: ["expected"]` refuse a blank fixed reference at creation and a missing or blank per-case reference before a model call. An `expected` option without its placeholder is refused at creation.
- **Context.** The `context` picker puts text, such as retrieved sources, in a `<context>` tag of the user prompt, apart from the output, so the judge does not grade it. It selects version 2 of the default template (`rubric.v2`, `classifier.v2`: version 1 plus `<context>` and `{{context}}`); without it, the judge uses version 1, with the same prompt and hash as before. The score records `rubric@2`, and the version 2 system prompt names the context, so its hash differs. `context` and a template with `{{context}}` must go together, or creating the judge throws a `TypeError`.
- **Temperature.** The default is none: the request has no `temperature` field, and the model uses its own. A number from 0 to 2 sets one; any other value, `null` included, throws a `RangeError` when you create the judge. **Why:** a fixed temperature lowers the variance of verdicts, but some models reject one (the OpenAI gpt-5 models answer `temperature: 0` with HTTP 400). Set it only for a model that accepts it, and calibrate and compare with the same setting.

### Model calls and replies

A judge accepts only a reply that matches the template exactly, and it never turns a failure into a verdict.

- **Strict reply.** The judge reads `reply.json` when it is an object. Otherwise it parses `reply.text` as JSON, after it removes one surrounding ` ```json ` fence. The object must have exactly the fields of the template's `output` kind: `reason` (a string) and `pass` (a boolean) for `verdict`, or `reason` and `label` (one of the `choices`, with the same case) for `choice`.

| Failure                                                                                                                               | Outcome                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Prose around the JSON, another fence, a missing or extra field, `"true"` for `pass`, an unlisted label, or JSON that is not an object | `infrastructureError('judge reply unreadable: ...')`: the trial ends in `error`, never in `pass` or `fail`. `errorRetries` retries it.       |
| A rejected model call: an HTTP error, an abort, or a plain `Error` from a custom `ModelClient`                                        | `infrastructureError('judge model call failed: <message>', { cause })`: `error`, whatever the shape of the error. `errorRetries` retries it. |
| A picker that throws                                                                                                                  | A failed score (section 6): it is the user's code, not a model call.                                                                         |
| A picker that returns a non-string, or default evidence that cannot be rendered                                                       | Misuse: the trial ends in `error` before the model call.                                                                                     |

- **Why:** a lenient parser can turn an unreadable reply into a pass, and a model that is down must never lower a pass rate (core would count a plain `Error` as a `fail`).
- **Usage.** Each call adds the token usage of the reply to the trial (`ctx.addUsage`), also when the reply is unreadable, so `usage` and `tokenBudget` count it.
- **No cache.** Each trial calls the model again, so repeated trials also measure the variance of the judge; a cache would hide it. A cache for scorer development would need an explicit option; none exists.

### Scores and comparability

A score records which judge made it, so a changed judge cannot pass as the same measurement.

| Field                                          | Meaning                                                                                            |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `version`, `data.judge.template`               | `<template id>@<template version>`, for example `rubric@1`.                                        |
| `data.judge.model`                             | The `id` of the `ModelClient`.                                                                     |
| `data.judge.replyModel`                        | The model that answered.                                                                           |
| `data.judge.promptHash`                        | `sha256:` plus the lowercase hex SHA-256 of the rendered `system` prompt.                          |
| `data.judge.temperature`                       | Supplied number, or null when unset.                                                               |
| `data.judge.evidence`                          | How a non-string input or output becomes text when there is no picker: `canonical-json`.           |
| `data.judge.choices`, `data.judge.passByLabel` | Classifier scores, and whether each label passes (resolved once, at creation).                     |
| `data.judge.settingsHash`                      | SHA-256 of canonical JSON of temperature, evidence and, for a classifier, choices and passByLabel. |
| `data.label`                                   | The label that a classifier chose.                                                                 |

A change of `template`, `model`, `promptHash` or `settingsHash` makes verdicts not comparable, and `trialkit compare` warns about it (section 11). Runs recorded before the `evidence` setting existed are not comparable with later runs: they wrote a non-string input or output as JSON in insertion order, and their `settingsHash` is missing or does not cover `evidence`. Treat the first run after the change as a new baseline.

### Trajectory judge

The trajectory judge grades the spans that a trial recorded, not the task's output.

- `trajectoryJudge({ model, rubric, name?, template?, input?, expected?, temperature? })` and `trajectory_judge(...)` take only these options. The default name is `trajectory`; `template` defaults to `trajectoryV1` / `trajectory_v1`, with scorer version `trajectory@1`. A selected template must have verdict output and no context placeholder, and a metric template is refused: the agent-process metrics grade recorded spans through `metricJudge`. `input` can narrow the case input; there is no output or context picker. It reuses the rubric judge's reply parser, model-call errors and usage attribution.
- The judge sends canonical JSON in record order: each span's name, ids and status, and selected GenAI operation, model, message and tool-call attributes ([the list](../python/judge/README.md#trajectory-judge)). It omits times and other attributes. The template treats the transcript as untrusted data.
- Missing, empty or unrenderable spans are misuse: the trial ends in `error` before any model call.
- **Privacy:** captured messages, tool arguments and tool results go to the judge model. Redact before recording spans.

### Case generation

`generateCases` (`generate_cases`) asks a model once for new cases and returns them as rows. A person reviews a draft file before the cases join a dataset. There is no CLI command: an app script passes its own model client. The contract is in [`spec/generation-templates`](../spec/generation-templates/README.md) and the [shared fixtures](../spec/README.md#generated-cases); the [guide](guide.md#draft-cases-with-a-model) shows the use.

- **Source.** Exactly one of seed cases, documents or a description. The model sees only the `input` and `expected` of a seed case, the id and text of a document, or the description. `existing` cases are compared here and never sent. A prompt of more than 64 KiB is refused before the call, with a `RangeError` (a `ValueError` in Python): use a shorter source.
- **One call, no refill.** One `model.generate` call, with `maxOutputTokens` (default 4096) and a deadline (`requestTimeoutMs`, default 120 s). No retries, batches, concurrency, cache or critic. `count` asks for candidates: a candidate that repeats an existing case, a seed case or an earlier candidate is dropped (`discarded`), and a reply with no new case is an error. **Why:** a refill loop hides how much the model repeats, and a retry spends money again.
- **Strict reply.** The reply is `{ "cases": [{ "input", "expected" }] }` with exactly `count` items, read as a judge reads a verdict: the structured output, else JSON or one `json` fence. One invalid candidate, a reply text or a structured output of more than 64 KiB (each is checked on its own), or a case nested deeper than a YAML case file allows (64 levels) rejects the whole reply with an infrastructure error. **Why:** a repaired reply would put text in a dataset that nobody wrote. The reply schema allows text, numbers, booleans, null and arrays of these, because strict structured output cannot express a free-form object; the reader accepts any JSON value that a case can hold.
- **Ids and provenance.** The id is `generated-` and the SHA-256 of the canonical JSON of the input, so a case keeps its id across runs and a repeat is found by id. Each row has the tag `generated` and the metadata `generated`, `generation.model`, `generation.replyModel`, `generation.template` (`cases@1`), `generation.seed`, `generation.sourceHash` and `generation.promptHash`. They record origin, not approval, and no time. The seed is a nonce in the prompt, not a seed for the model, so identical inputs make identical requests and ids, and live replies can differ.
- **Files.** `writeCases` (`@trialkit/cases/node`, async) and `write_cases` write UTF-8 YAML or canonical JSON Lines to a new path. They check the rows again, refuse to overwrite or append, and delete only the file that a failed write created. A draft that is gone already is no failure; when the delete fails for another reason, the error names the draft that stays, with the write error as its cause. Generated references are not ground truth: edit the draft, then copy the approved rows into the maintained dataset.
- **Cost.** The usage is the one that the reply reports; it is absent, never zero, when unknown. The limits are not a hard cap, and a failed call can cost money.
- Not built: evolutions, critic loops, embeddings or chunking, PDF parsing, conversation simulation, red-team inputs, hosted datasets, and a check of inputs and references against a schema (no caller needs one yet).

### Metric recipes

The twenty-one grounding, output-quality, agent-process and conversation metrics are version 2 [`Metric` constants](../packages/judge/README.md#metric-judges) for `metricJudge` (Python: `snake_case_v2` names for `metric_judge`). Each selects an independent semantic rule, not a composite quality score, and none is enabled by default. The [template contract](../spec/judge-templates/README.md#metric-templates) defines their evidence and decisions. Version 2 replaces the version 1 templates of the ten grounding and output-quality metrics, whose ids lose the `rag-` prefix, of the five agent-process metrics, whose ids lose the `agent-` prefix, and of the conversation recipes: six ids lose the `conversation-` prefix, and the two single-reply recipes became the optional `target` of knowledge retention and role adherence. The first run of a version 2 metric is a new baseline.

- RAG faithfulness checks source entailment; relevance checks the topic and material subquestions without assessing truth. Context sufficiency grades sources, never the answer: ordered labels are `sufficient` (1), `insufficient` (0), `conflicting` (0), with unresolved material contradictions first. It is not reference-based recall or retrieval ranking precision.
- Context relevance checks every substantive retrieved statement for relevance or necessary background, without requiring full answerability. Context ranking requires a relevant passage and no irrelevant-before-relevant inversion against the factual reference. Reference coverage requires every reference assertion to be supported without unresolved contradiction. All three grade retrieved passages, not the answer.
- Context alignment checks the answer for contradictions against curated ideal contexts, not retrieved passages; unsupported noncontradicting additions can pass. Citation grounding requires every factual answer claim to be supported and each standalone `[N]` citation to support its attached claim; supported uncited claims can pass.
- Task completion requires observed proof for every success criterion. Tool appropriateness checks ordered decisions against the request and explicit tool names, descriptions and input schemas. Justified no-tool execution can pass. Missing proof fails; missing spans are misuse errors.
- Step efficiency checks justified substantive recorded steps, including justified retries, separately from completion. A model-only run can pass; opaque evidence and avoidable repetition fail. Record order shows the order of recording, not elapsed time or causality.
- Plan quality assesses a public plan against the request and the listed tools, without execution results or hidden reasoning. Plan adherence grades the recorded execution against the one public planner response in the caller-designated pre-execution `planSpanId` span. Missing or blank plans fail. Equivalent implementations and supported conditional branches can pass; replanning has no automatic exemption. A bad plan faithfully followed can pass adherence.
- Six conversation metrics grade knowledge retention, role adherence, turn relevance, dialogue completeness, topic adherence and goal accuracy. The first four take an optional `target`: without it they grade every assistant reply, and with it only that reply, with every earlier turn as context and no later turn sent. Each decision uses its full preceding prefix; tool turns are evidence, not user goals or policy. A later correction cannot erase an earlier violation. Only explicit cancellation removes a pending request; topic changes do not. Dialogue resolution is separate from proved goal achievement.
- Summary quality requires both source grounding and material coverage, over the whole source unless the request narrows the scope. Instruction following requires every applicable numbered trusted instruction under explicit precedence; an empty answer fails unless an applicable instruction explicitly requires silence. Neither uses `expected`.

Executing an explicitly cancelled action afterward fails conversation completeness. An acknowledged stop request with observed cessation can be resolved.

Goal accuracy requires visible proof for active goals; a success claim cannot prove an external action. Corrections replace affected goals. Cancellations remove obligations but prohibit later execution. A recovered tool error can pass.

`retrievalTurns` (`retrieval_turns`) and `toolDecisions` (`tool_decisions`) make the evidence of each assistant decision for the metrics that grade one decision. A retrieval turn is an assistant turn with a `retrievedContexts` snapshot, also an empty one. Its evidence has the full prior dialogue as `request`, the turn's own snapshot as `sources`, its answer and any per-turn factual reference, without future evidence or pooled retrieval. A tool decision, including a no-call decision, has the current menu and only the mapped call and result spans. A conversation that is invalid, has no retrieval turn or lacks a reference, menu or mapping, and a call whose span does not match, are misuse. Each decision has its own verdict; the calibration example keeps the decision that a case names as a child case that retains the parent and turn IDs. `spec/fixtures/conversation-projection.json` pins both helpers.

The shared `Conversation` / `ConversationTurn` wire shape records ordered user, assistant and tool turns, with explicit call IDs, per-decision retrieval/menu snapshots and optional span IDs. The completed transcript in `output.conversation` preserves the seed `input.conversation` prefix exactly. A metric judge validates the `conversation` evidence and shows each turn as canonical JSON with its `id`, `role`, `content`, calls and results, and its 1-based number, without menus, snapshots or span IDs. Empty transcripts, no assistant decision and missing prior user context are misuse. No window or automatic retrieval pooling is provided.

Definitions, label meanings and rubric stay in the system prompt. Pickers send only the named request, answer, source and conversation fields as tagged untrusted data; the agent-process metrics also send success criteria or tool definitions, the public plan or its span ID, and the recorded spans. Only ranking and reference coverage send the factual `expected.referenceAnswer`, not a human label. Validate the nonblank reference before calibration because absent `expected` bypasses its picker. The five retrieval recipes number contexts in original order as canonical JSON; preserve blanks and duplicates. The caller sets its own size limit and refuses a longer list before the call; it never trims, deduplicates or renumbers it. trialkit has no model context-window setting. Normalize other citation formats to standalone `[N]` markers while preserving attachment and targets. There is no top-k or `maxContexts` option. The templates request concise evidence with source/turn/span IDs, not hidden reasoning or outside knowledge. Redact evidence before sending it. Released text stays immutable; compare template, prompt hash and model. These are trialkit definitions, not DeepEval-compatible numbers. Red teaming, safety suites, monitoring and learned scores remain outside this feature.


### Calibration

Calibration measures how well a judge agrees with people. Treat a judge with no calibration result as advisory. The [reference](../packages/judge/README.md#calibrate) lists the options; the [guide](guide.md#calibrate-before-you-trust-a-judge) shows the practice.

- `calibrate(judge, labeled, { concurrency?, signal?, trialTimeoutMs? })` runs the judge on items `{ evalCase, output, label, spans? }`. The `label` is the human decision: a boolean for a rubric judge (does the output pass?) or a string for a classifier. (`expected` is the reference value of a case; the human decision has its own word.) Optional `spans` (`Sequence[Span] | None` in Python) are recorded through `ctx.span` in order before scoring, with the same validation and snapshots as a task. Existing calls remain unchanged.
- It runs on `runEval`, so the cases must be JSON values with unique ids, and there must be at least one. Each judge call has a trial timeout (`trialTimeoutMs`, default 120 s), and `concurrency` defaults to 4.
- The report has `judge`, `n` (the cases that were scored), `agreement`, `agreementInterval`, Cohen's `kappa`, `confusion[human][judge]`, `results` (the human and judge label of every scored case, in the order of the input), `disagreements` (the results with different labels, with the reason of the judge), `errors` and `usage`. Python names the interval `agreement_interval`, and its `judge` is a `JudgeIdentity` with `prompt_hash` and `settings_hash`.
- `agreementInterval` is the 95% Wilson interval of `agreement` over the `n` cases, from core's `wilson`: 6 of 6 agree gives 0.61 to 1. **Why:** 6 of 6 is a small-sample result. The interval shows how little it rules out, and a gate on the low bound passes only when enough cases ran. An error is in neither `n` nor the interval, as it is in neither `agreement`.
- `judge` is `{ template, model, promptHash, settingsHash }`, read from `data.judge` of the scores of the `n` verdicts, so that a person can check that the scores of an eval came from the calibrated configuration. A change of the rubric, the label rule, the temperature, the template or the model changes it; the model that replied does not. It is `null` when no case has a verdict, and when the scorer records no judge. **Why:** `calibrate` takes any scorer, and the scores are the only record of the configuration that gave the verdicts.

| Case                                                                                                                       | Result                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The judge threw, timed out, called `ctx.skip`, or set no `data.label` for a string label                                   | It is in `errors` with its `caseId` and a message, and not in `n`. This includes a throw that is not about infrastructure: a judge that threw gave no verdict.                                                                                                                                           |
| Judge and human used one label for every case                                                                              | `kappa` is `NaN`.                                                                                                                                                                                                                                                                                        |
| `signal` aborts                                                                                                            | `calibrate` rejects with the reason of the signal, because a report over the cases that the abort cut short would mislead.                                                                                                                                                                               |
| The scores of the verdicts differ in `template`, `model`, `promptHash` or `settingsHash`, or only some record `data.judge` | `calibrate` rejects with a `TypeError` that names the first field that differs and the two cases. **Why:** a report over two configurations calibrates neither, and a `judge` field that showed one of them would hide the other. A case without a verdict is not compared. The check follows the calls. |
| No case has a verdict (every case is in `errors`)                                                                          | `n` is 0, `agreement` and `kappa` are `NaN`, `judge` is `null` and `agreementInterval` is 0 to 1, so a gate on its low bound fails.                                                                                                                                                                      |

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
- Python's `openai_model` calls OpenAI-compatible Chat Completions with `urllib`. It takes `base_url`, `api_key` and `model`, with a finite total request deadline of 120 seconds by default, and follows no redirects. It retries connection errors and HTTP 408, 409, 429 and 5xx twice, honoring `Retry-After` up to 60 seconds, otherwise using bounded exponential backoff. It does not retry reply parsing or quality verdicts. Cancellation stops backoff and new attempts. It hides the key in `repr`. Python cannot force-stop a blocked daemon worker; the socket timeout limits inactivity rather than that thread's lifetime.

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

Runner adapters put the two eval forms of section 6 in a native test runner. Core owns trials, verdicts and records; each adapter maps runner selection, results and lifecycle to core.
For usage and options, see the [shared test form](../packages/vitest/README.md#the-tests), [Jest](../packages/jest/README.md), [node:test](../packages/node-test/README.md), [pytest](../python/pytest/README.md) and the [adapter author contract](../packages/core/README.md#runner-adapters).

- [Forms and adapter boundary](#forms-and-adapter-boundary): declarations, validation and shared code.
- [Runner differences](#runner-differences): runner capabilities and their limits.
- [Selection and ordering](#selection-and-ordering): set checks, look-ahead and sharding.
- [Trial features and matchers](#trial-features-and-matchers): incompatible runner features and scoring.
- [Outcomes and closing](#outcomes-and-closing): test results, diagnostics and incomplete runs.
- [Contract coverage](#contract-coverage): the shared runner and Python checks.

### Forms and adapter boundary

Both forms use one runner-independent suite contract and make one test per case.

- `@trialkit/vitest`, `@trialkit/jest` and `@trialkit/node-test` expose `describeEval` for test bodies and `evalSuite` for a shared definition. `pytest-trialkit` exposes `describe_eval` and `eval_suite`. Each eval is one run.
- `describeEval` supplies its own `it`: core runs the body once per trial, with a new context. `it.for` uses `(row, ctx)` in every TypeScript adapter. pytest marks a module or class and uses its test functions and parametrization as cases.
- **Why:** a runner normally calls a test body once. Its retries cannot express majority or `atLeast` verdicts while keeping infrastructure errors apart from quality failures. The supplied `it` works across Vitest 4 and 5 without a runner-specific harness.
- `@trialkit/core/adapter` supplies `createSuite` and `createTestSuite`. An adapter declares their ordered tests, supplies selected names when known, maps each `TestReport`, and closes the suite after the tests. Python uses `create_suite`, `eval_settings` and `create_eval_suite` in `trialkit.core.adapter`.
- Declaration validates options, case ids and non-empty suites before a test runs. Case ids are unique and cannot be `set checks` when checks exist. In one file, both forms reject the same eval name with value-equal labels; label order, display name and config do not distinguish it. pytest checks before name filtering and creates fresh run state for each session.
- Vitest 4 and 5 share one ESM adapter. It uses the public `vitest` entry and detects a feature rather than comparing version strings; its declarations do not depend on Vitest types. pytest 9 uses the top-level `pytest_trialkit` plugin, which avoids an assertion-rewrite warning caused by a plugin inside the `trialkit` namespace.

### Runner differences

The adapters map the same core result through the capabilities of each runner.

| Contract               | Vitest 4, 5                                                    | Jest                                                    | node:test                                               | pytest                                                                                                          |
| ---------------------- | -------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Test and hook timeout  | `0`                                                            | `2147483647` ms                                         | `2147483647` ms                                         | No built-in timeout; the plugin marks eval tests `timeout(0)` for pytest-timeout unless an explicit mark exists |
| Cancellation           | Passes `ctx.signal`                                            | No test signal                                          | Passes `t.signal`                                       | No test signal; Ctrl+C cancels the case and records `stoppedBy: 'signal'`                                       |
| Name-filtered tests    | Reported as skipped                                            | Reported as skipped                                     | Omitted                                                 | Deselected                                                                                                      |
| Running skip / warning | `ctx.skip` / warning annotation                                | Passes with a `console.info` skip note / `console.warn` | `t.skip` / diagnostic                                   | `pytest.skip` / `pytest.PytestWarning`                                                                          |
| Order                  | Disables concurrency and shuffle                               | File order; no `--randomize`                            | Sequential; no `--test-randomize`                       | Moves `set checks` after the last selected case; leaves other tests in order                                    |
| Runner retries         | Disabled, as are repeats                                       | Reuses the first result                                 | No runner retries                                       | Retry plugins reuse the first result                                                                            |
| Sharding               | By file                                                        | By file                                                 | By file                                                 | Each xdist worker has a separate run; use `--dist loadfile`                                                     |
| Refused features       | Failed `expect.soft`, assertion counts, snapshots, fake timers | Assertion counts, snapshots, modern fake timers         | No test-context snapshots; mock timers are not detected | `pytest.mark.xfail` on a test-form case                                                                         |
| Trial counts           | `trials` annotation                                            | `console.info` line                                     | `t.diagnostic`                                          | Verbose pass word and JUnit `trials` property; failures show counts in their message                            |
| Closing error          | Fails the suite in `afterAll`                                  | Fails the file in `afterAll`                            | Fails the suite in `after`                              | Session summary and exit status; existing nonzero status is kept                                                |

Failed or errored cases show bounded logs through Vitest annotations, Jest's once-only console output, node:test diagnostics or pytest report sections. Passing-case logs stay in the reporters and history report.

Core bounds each trial with `trialTimeoutMs` / `trial_timeout_ms`, which defaults to 120 seconds. Node.js 22.23.4 also applies `--test-timeout` to the whole file, which the adapter cannot override. An explicit pytest timeout mark can terminate the process before closing.

### Selection and ordering

Selection controls which cases run, while the final set-check test closes the run.

- `set checks` follows all cases and fails if any check fails or errors. It skips if all checks skip; a mix of passes and skips passes with a warning. A case that runs after it fails with an order error.
- Runner selection, including `it.only`, `it.skip` and pytest deselection, can make a check partial. `partialChecks` / `partial_checks` chooses skip or fail. A case's `skip` mark intentionally excludes it from checks; a runtime skip or a core `filter` is different. If no test is selected, no run starts.
- Definition-form `concurrency` (default 1) starts selected cases ahead only after the first selected case starts. Tests and each case's trials remain sequential; results and check inputs retain dataset order while events may interleave. A thrown callback or cancelled test aborts in-flight cases. A token budget may overshoot by about one trial per active case.
- Vitest and pytest supply selected tests. Jest reads its runner state and disables look-ahead for name patterns, focused tests or unavailable selection state. node:test disables it for CLI name filters; for programmatic filters, use `concurrency: 1`. A pytest-xdist worker uses look-ahead only with `--dist loadfile`. Ahead-started work cannot rely on its own test's `beforeEach`.
- Keep each set check with its cases when files run in parallel. A split pytest-xdist eval has partial set checks; `--dist loadscope` also keeps a class eval together. The controller reports worker closing errors. Use separate files and distinct eval names for parallel test-form blocks.
- Import the production code in component evals so change selection can find them. Vitest has `--changed`, Jest has `--changedSince` and `--findRelatedTests`, and Nx or Turborepo can select projects. node:test and Mocha have no built-in change selection.

### Trial features and matchers

Runner features must not change a trial's verdict or stop its only deadline.

- In Vitest and Jest, the refused features in the table end a case in `error`; pytest rejects its `xfail` mark during collection. Soft failures do not throw, assertion counts span all trials, and snapshots change with the number of trials. A snapshot file already written remains on disk. Use ordinary assertions and trialkit's `xfail` mark.
- Fake timers can stop the trial timeout. A detected modern fake timer at trial start prevents that trial from running; a call-through spy on the real `setTimeout` is allowed, including when excluded from faking. Jest hides the marker when it spies on a fake timeout, so detection then needs another method exposing that fake clock. Manually replacing timers while a fake clock is active also makes detection unreliable. The trial captures its timer and clock, so a body that installs fake timers cannot leak the real timer or make its duration negative. Fake clocks hidden on every other method, Jest legacy timers and node:test mock timers are not reliably detected; do not use fake timers in evals.
- Runner hooks and function-scoped fixtures run once per case, not per trial. Make mutable per-trial state in the body. The test form does not offer concurrent tests or runner `fails` / `failing` options.
- In pytest, a synchronous body runs in a worker thread and an async body runs on the suite's event loop, without an asyncio plugin. Loop-bound fixtures from pytest-asyncio may belong to another loop. A thread started by the body must propagate its context to use `run` or `score`.
- `score` is the primary scorer API. Vitest and Jest also offer opt-in `evalMatchers`: the app registers and types `toPass`, without trialkit patching `expect`. It uses the same score pipeline and rejects `.not`, calls outside an active trial and late calls.
- The matcher binds to the trial with adapter-owned `AsyncLocalStorage`, so a timed-out continuation cannot score a later trial. Import it and `describeEval` from the same adapter copy. Always await `toPass`: the runner consumes its promise, so core cannot detect a discarded one. Use `score` for strict unawaited-call detection.

### Outcomes and closing

The adapters preserve core outcomes and fail the run when no test can report an incomplete result.

- `pass` passes; `fail` and `error` fail; `skip` and `xfail` skip with a reason; `xpass` passes with a warning. The table shows Jest's runtime-skip exception. In pytest, `-W error` can turn an `xpass` warning into a failure.
- Counts are `<passes>/<counted trials> trials passed`, with an error count when needed. A failure starts with counts and verdict. A test-form failure retains the last failing error's stack and assertion diff, and lists other failed or errored trials. A definition score or set-check failure without a user throw uses the suite declaration stack.
- An infrastructure `error` reports `InfrastructureError` with the last errored trial's stack and cause; a misuse keeps its own class and call frame. If a case ends in `error` after a non-error trial, TypeScript uses the declaration frame, not an earlier, superseded error. Its error has a non-enumerable symbol brand; pytest hides its internal frames and chains the last trial error.
- Adapters send events directly to suite reporters. An omitted `reporters` option writes `eval-results/<slug>.<run id>.jsonl`; supplied reporters replace it, and `reporters: []` records nothing. `runEval` and `startRun` have no default file. Separate runs and workers write separate files.
- The closing hook finishes each started run, evaluates checks not already run, emits `RunCompleted` and closes reporters whose queues settle. TypeScript bounds the wait for each reporter. It reports a filtered-out failed or errored check without repeating a check already reported by its test. It does nothing for an unstarted run.
- Closing reports reporter or close errors, a stopped run, checks made partial by cases that skipped while running, and a token budget with trials but no reported token usage. It also reports cases that ran without a verdict when no case or check in that run already failed. Runner-excluded cases alone do not fail closing; selecting only `set checks` does not create a no-verdict error. Case tests keep their own outcomes.

### Contract coverage

Shared fixtures pin the behavior that every adapter must preserve.

- [Definitions](../fixtures/contract/definitions.ts) and [expected results](../fixtures/contract/expected.mjs) cover both TypeScript forms, outcomes, counts, errors and user frames, validation, checks, filters, timeouts, budgets, reporters, matchers and refused features. The capability table records runner differences; every JSON Lines event is checked against the schema.
- Runner harnesses exercise full runs, name filters, focused and skipped tests, shards and runner-specific modes. Vitest and node:test also exercise cancellation. The matrix covers Vitest 4.1.12, 5.0.3 and current 5.x, the floors and current releases of Jest 29 and 30, and node:test on the CI Node versions.
- pytester tests cover the Python forms, hooks and plugins; shared Python and TypeScript fixtures pin core parity (section 13). [Migration notes](migrating.md#from-vitest-evals) map the vitest-evals test shape to trialkit.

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

- The dataset id defaults to the eval name. `configHash` is the SHA-256 of the canonical config and is present when `config` is. `CaseCompleted.inputHash` is absent when the case input is unknown. The `run` attachment holds a copy of a task call's input and its output; when the task threw and its input is no longer JSON, the input is the text `not JSON: <reason>`. An `undefined` attachment value becomes `null`.
- `TrialCompleted.spans` contains recorded spans in order, with parents before children (section 6). `usageBy` separates task and scorer usage. `RunSummary` requires `usage` in TypeScript, while the event schema permits its absence.
- Logs use ordinary `Attachment` events with the convention `trialkit.log.v1`; the name is not reserved. Logs before a skip or interruption remain in JSONL even without a trial completion. Logs have no inferred span parent, and offsets do not establish a total order with spans.
- `stoppedBy` is `tokenBudget`, `runTimeout`, `maxErrors`, `signal` or `error`; the first cause that stopped work wins. Schema version 1 also covers these additive fields and `inputHash` and `spans`. Bump it for a breaking change, not an added optional field; readers ignore unknown fields.
- `RunStarted` comes first and `RunCompleted` last. A running case emits `CaseStarted`, then `TrialStarted`, attachments and `TrialCompleted` for each trial, then `CaseCompleted`. Checks follow the last case. Events of concurrent cases can interleave, including in definition suites.
- A trial that calls `ctx.skip` has no `TrialCompleted` or span list; its usage still enters the run summary. A case skipped before starting emits only `CaseCompleted`. A case whose `filter` throws emits nothing and stops the run with `error`.
- TypeScript uses `performance.timeOrigin + performance.now()` for event time. Python captures a wall-time origin and uses `perf_counter_ns`. Moving or freezing the calendar clock does not reorder events.

### Reporters and JSON Lines

Reporters consume events, and JSON Lines records them for any runtime.

- A reporter gets events in order without blocking the run. A reporter that throws gets no more events, is closed, and contributes at most one error to `RunResult.reporterErrors`; it never changes an outcome. TypeScript waits at most `trialTimeoutMs`, and at least 120 s, for queued events and `close()` after the run finishes: a short trial limit says nothing about how long a file or network reporter needs. A timed-out event queue is not closed later, because its events have not finished. Check `reporterErrors` as well as `summary.ok`.
- The console reporter and `jsonlFile` keep state per run and can be shared. When called, `jsonl(sink).close()` closes its sink once per run. Use a sink whose close is safe for each run, or a separate sink per run.
- With a directory, `jsonlFile` creates `<slug>.<run id>.jsonl` for each run. The slug replaces each run of characters other than Unicode letters and digits, `_`, `.` and `-` with `-`. With a path, it creates the file exclusively and fails if it exists. Runner adapters default to `eval-results` when reporters are not supplied (section 10).
- Python's `console_reporter` and `jsonl_file` validate their options and follow the same file naming and exclusive-creation rules. This also keeps pytest-xdist workers' files separate. The [TypeScript reporter reference](../packages/core/README.md#events-and-reporters), [file options](../packages/core/README.md#node-files) and [Python reference](../python/core/README.md#events-and-reporters) define the APIs.
- The verbose console includes bounded logs. JUnit adds escaped per-trial logs to `system-out`. OpenTelemetry adds timed `trialkit.log` events to the trial span; MLflow ignores logs. JSONL remains the canonical complete record.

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
- HTML is one self-contained file. Its run pages show the source JSONL path, config, case and trial details, scores, judge metadata, a collapsed span tree, logs and errors. Missing evidence says not recorded; invalid span graphs and malformed logs produce warnings and are omitted. The selected-run read also warns about gaps in log sequence numbers. Span record order is authoritative. No log parents or missing prompts are inferred. A trial without completion keeps its logs and has no invented verdict.
- HTML values preview 300 characters and expand to at most 4 KiB. Trace and log fragments are capped at 256 KiB per trial and evidence shares a 10 MiB budget. If the full HTML would exceed 10 MiB, a notice replaces it and asks the reader to filter the history or use the source JSONL. Markdown puts eval tables before details and evidence, uses at most 20 spans and 20 logs per trial, 300 characters per value and 64 KiB per report, and omits source lines that do not fit. Both escape recorded content. Collapsing is not redaction.
- Filters bound the trial details. A date is UTC, a date-time without a zone uses local time, and an invalid calendar date is an argument error. See the [report reference](../packages/cli/README.md#report) for options and formats.

### Comparing runs

Comparison pairs runs and cases by identity before it computes changes.

- `trialkit compare` reads a file or directory for each side. A series is an eval plus the selected label, `config` hash or `config.<path>` values; the default key is `model`. `--by=` pairs by eval name only. Missing values display as `-`, but missing, empty and literal `-` remain distinct; numbers, strings and `null` also remain distinct. The output disambiguates values or hashes that would otherwise display alike.
- For each shared series, select the latest completed run by start time on each side. When both sides have a completed run but one side has several and none has any selected value, selection is ambiguous and fails without output, except with `--by=`. Base and head must have different run ids.
- Config selectors choose each side by hash or field value. JSON field values retain their types; other values are strings, and a displayed short hash can select a long text. A selector removes whole `config` from the pairing key but keeps `config.<path>`. See the [compare reference](../packages/cli/README.md#compare) for selector syntax.
- Compare cases present on both sides. List cases present on one side only. If both input hashes exist and differ, list the changed input and exclude that case from flips, rates and gates; a missing hash does not prevent comparison.
- Case and trial pass rates, overall and per tag, include only cases that passed or failed on both sides (section 7). List excluded cases and show the head-minus-base change with its 95% Newcombe interval. This keeps both rates on the same case set.
- List outcome and set-check changes. A gated `pass` to `fail` or `error` is a `regression`; another `pass` or `fail` to `error` is `errored`, and an ungated `pass` to `fail` is `flipped`. A `fail` or `error` to `pass` is an `improvement`; other changes are `change`.
- List differences in dataset hash, policy, scorer version, judge template, prompt hash, settings hash and model, config fields and labels. Warn for dataset, policy, scorer and judge changes; config and label changes are information. Still compute the comparison. Long or multiline config text displays as a short hash, unless full values are needed to distinguish them. Show token, cost and metric-mean deltas too.
- A series is `notCompared` when a side has no completed run, or when the completed runs have no input-matched cases that both passed or failed and no gate condition applies. A head series with runs but no completion fails the regression gate. A series absent from one side does not fail by itself. The [regression rule](../packages/cli/README.md#the-regression-rule) specifies all gate conditions.

### Regression gate

The [CLI regression rule](../packages/cli/README.md#the-regression-rule) defines the gate, including missing verdicts, incomplete heads and cost limits. Other `pass` to `fail` flips are shown without failing the gate by themselves. Prefer the rate interval over a majority case verdict, and set check thresholds from a baseline's low bound (section 7).

The CLI writes text, Markdown or JSON and names the reasons. Exit 1 covers an enabled regression gate, an enabled cost gate, nothing compared, a side with no completed run, ambiguous selection or an operational error; invalid arguments exit 2. It writes the comparison before exiting for a regression or nothing compared. `--allow-missing-base` permits a missing base path or a base with no matching run, but not a missing head or a base with only incomplete runs.

### JUnit and OpenTelemetry

These reporters map the same events to CI test reports and traces.

- [JUnit XML](../packages/report-junit/README.md#output) writes one suite per completed run and one test case per case or set check. It maps `fail` to `<failure>`, `error` to `<error>`, `skip` and `xfail` to `<skipped>`, and `xpass` to a pass with a note. Properties carry the run id, verdict, optional stop and config hash, dataset hash and `label.<key>` labels. A stopped run adds a failing testcase with a distinct classname; checks have no duration.
- [OpenTelemetry](../packages/report-otel/README.md#spans) writes run, case and trial spans with event times, outcomes, scores, tokens, config hash and the task trace id. It adds checks as run-span events and marks errored cases and trials as ERROR. Recorded spans remain trial descendants with their parent relationships and nanosecond-precision relative timing.
- The OpenTelemetry reporter uses the app's tracer and never registers a provider. Datadog can consume these traces, and CI can consume JUnit; separate Datadog and Allure reporters are not built. Braintrust and LangSmith JSON Lines uploaders are not built. JUnit does not export config contents, usage, cost or trial metrics; OpenTelemetry does not export config contents, run usage or cost, cached or reasoning tokens, or trial metrics.

### MLflow

The live reporter and JSON Lines uploader use one mapping for open-source MLflow and Databricks-managed MLflow.

- The TypeScript and Python implementations call the REST API without an MLflow SDK or global tracer provider (section 2). The app provides the server, authentication and experiment; a missing named experiment is created. Requests have a deadline that includes the reply body. The reporter does not retry; TypeScript `fetch` and Python `transport` are hooks for retries or a proxy.
- One trialkit run becomes one MLflow run. Tags record identity, dataset, optional config hash, labels, `ok` and any stop; params record the policy, library and judge identity. Metrics include outcome counts, tokens, cached and reasoning tokens, cost, and overall and per-tag case and trial pass rates with Wilson bounds. Non-verdict cases are excluded, and a rate over nothing is not logged.
- The reporter sanitizes and shortens user-derived metric, param and tag keys to MLflow's limits, disambiguates collisions where needed, and splits batches. The [mapping reference](../packages/report-mlflow/README.md#mlflow-mapping) specifies keys, metrics and limits.
- The app creates and exports traces, then supplies `ctx.traceId`. After the MLflow run is `FINISHED`, each score of a traced trial becomes an assessment: `CODE` for a deterministic scorer or `LLM_JUDGE` for a judge. A traced error trial gets `trialkit_error` without a value. A trial without a trace id still contributes metrics.
- A failed assessment leaves the run `FINISHED`. The reporter attempts other assessments after an HTTP failure, then reports one aggregate error; a timeout or no reply stops further attempts and counts them as unsent. Flush tracing before the task returns, or upload after the trace arrives. A failure after MLflow run creation but before completion marks that run `FAILED`.
- The uploader sends only complete runs. It returns sent and skipped records with reasons; a missing path, invalid option or failed request rejects. Uploading the same file twice creates two runs (section 14).
- `loadPrompt` / `load_prompt` reads an open-source Prompt Registry version or alias and returns the template, resolved version and URI for run config. MLflow stores prompts as registered models; the loader checks the prompt tags. A non-prompt or missing template is a normal error; a failed request is an infrastructure error.
- Python sends the same requests for the same events; the shared `spec/fixtures/mlflow/` and `spec/fixtures/mlflow-prompts.json` pin parity. Its HTTP work does not block the event loop, and assessment failures use an `ExceptionGroup`. See the [TypeScript](../packages/report-mlflow/README.md) and [Python](../python/report-mlflow/README.md) references for options and mapping details.
- Not built: config contents, trial metrics, a JSON Lines run artifact, expected-value assessments, Unity Catalog trace assessments and Unity Catalog prompts. Events do not carry expected values. CI uses REST fakes that enforce server limits; a person checks real servers by hand.

## 12. Guidance: unit tests, component evals and black-box evals

The practical guide, with code, is [guide.md](guide.md). It covers the unit test (the model is mocked), the component eval (one step of the production code, with a real model, in the app's own test runner) and the black-box eval (the public interface of the product, in a test environment). Migration notes from OpenAI Evals, vitest-evals, promptfoo and a hand-written judge are in [migrating.md](migrating.md). The rules that shape the design:

- The runner selects what to run (section 10). Evals import the production code, so the runner's change selection finds them. A test-only route, or a debug field in a production response, to reach a step is wrong: import the step.
- A task throws only for infrastructure problems. A wrong answer is an assertion that fails (test form) or a return value that a scorer fails (definition form). An infrastructure error is `error`, never a quality failure (section 7).
- Required CI calls no model and no other paid API. Mock at the HTTP boundary (a fake `fetch` given to the app's real SDK client), so the app's request builder, SDK and parser still run. To run the whole eval in CI, record the real HTTP replies once and replay them with `@trialkit/replay` (`recordingFetch` and `replayFetch`), including SSE and chunked JSON formats such as NDJSON. To add one case, `recordingFetch` with `mode: 'auto'` replays a hit and records a miss. Label replayed runs (`model=replay:<model>`) so they never mix with real runs. `examples/minimal` and `examples/support-triage` use the package. Real-model runs happen only on demand or in a separate, opt-in job.
- Give the model key only to the jobs that run evals, and set a budget per run (`tokenBudget`, section 6).

## 13. Testing the library

Tests cover core logic, integrations, shared language contracts, package consumers and example apps.
No library or CI test calls a model or another paid API; live checks are a release task.
The [check table](../CONTRIBUTING.md#checks) lists the gate and its commands.

- [Test layers](#test-layers): what each layer exercises and where.
- [Exhaustive and generated tests](#exhaustive-and-generated-tests): verdict and comparison properties.
- [Shared language contracts](#shared-language-contracts): fixtures, event validation and parity.
- [Release checks](#release-checks): checks that need a person and live services.

### Test layers

Each layer checks a different boundary, from inferred types to an app using the published packages.

| Layer                       | What it checks                                                                                                                                                                                                                                                                                                                                                                                                                       | Where                                                                                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core and types              | Core uses fake tasks and model clients. Type tests use `defineEval` without generics for core, scorers and judge; core also checks that `createTestSuite` infers `run` and `score` from `task`. Replay's returned functions fit an SDK client's `fetch` option. `tsc` checks these tests.                                                                                                                                            | [Core](../packages/core/test/infer.test.ts), [scorers](../packages/scorers/test/infer.test.ts), [judge](../packages/judge/test/infer.test.ts), [replay](../packages/replay/test/infer.test.ts)                  |
| Judges and models           | Fake models include unreadable replies, and judge templates must match `spec/judge-templates/`. The model adapters run real `openai` 6 and 7 clients on a fake `fetch`, and `ai` 6 and 7 with mock language models, without network calls.                                                                                                                                                                                           | [Template tests](../packages/judge/test/templates.test.ts), [OpenAI tests](../packages/judge/test/openai.test.ts), [AI SDK suite](../packages/judge/test/ai-sdk-suite.ts)                                       |
| Runner adapters             | The contract fails if a set check passes or fails over a subset, runner timeouts remain on, an empty suite is not rejected at declaration, a budget-stopped run does not fail its suite, or cross-realm JSON is refused as non-plain. The test form also checks trial counts, fail locations and error text. Fake-runner unit tests cover what the contract cannot drive; pytester covers both Python forms.                         | [Contract definitions](../fixtures/contract/definitions.ts), [expected results](../fixtures/contract/expected.mjs), [pytest test form](../python/pytest/tests/test_form.py); section 10                         |
| Shared adapters and readers | `createSuite` tests validation, one execution per test, the random-order guard and `close()` failures for reporter errors and `stoppedBy`. `readRuns` tests damaged `jsonlFile` output and checks required fields against the schema. Core and CLI tests also pass cross-realm values through plain-object and error handling, labels and the CLI error path. Python mirrors the adapter and reader tests, including real-run cases. | [Adapter](../packages/core/test/adapter.test.ts), [reader](../packages/core/test/node-read.test.ts), [Python adapter](../python/core/tests/test_adapter.py), [Python reader](../python/core/tests/test_read.py) |
| Reporters                   | Scripted evals check JSON Lines, JUnit XML and OpenTelemetry spans via an in-memory exporter; every JSON Lines event is checked against the schema. The MLflow reporter and uploader use a fake that enforces batch limits, key rules, duplicate or changed params and missing traces. Python also uses shared request fixtures, tests ported from TypeScript and an in-process HTTP server for its default transport.               | [MLflow fake](../packages/report-mlflow/test/fake-mlflow.ts), [Python request fixtures](../python/report-mlflow/tests/test_fixtures.py); section 11                                                             |
| Packaging                   | Smoke tests load core and its `/node`, `/util` and `/adapter` entries, scorers, judge and `/openai`, replay and MLflow through `import` and `require` in Node.js, Bun and Deno. Packed tarballs install in scratch projects and compile against supported TypeScript versions and module resolutions.                                                                                                                                | [Smoke](../scripts/smoke.mjs), [packed consumers](../scripts/install-test.mjs); section 5                                                                                                                       |
| Examples                    | Minimal replays a test-form eval with exact checks and a rubric judge. Support-triage tests units, a component eval with deterministic scorers and a rubric judge, judge calibration against human labels and a black-box HTTP eval. CI uses a fake backend and replays the component recordings for the in-process service. The guide's examples type-check, and the changed-test check asserts Vitest's selection.                 | [Minimal](../examples/minimal/README.md), [support-triage](../examples/support-triage/README.md), [guide](guide.md), [changed-test check](../scripts/changed-check.mjs)                                         |

### Exhaustive and generated tests

These tests pin properties of trial verdicts and comparisons, not just selected examples.

- **Exhaustive:** for each verdict rule and every pass/fail sequence up to five trials, early stop gives the full-run verdict. Wilson intervals contain the observed rate and narrow as the sample grows, for every sample size up to 200. Removing error steps changes a case outcome only to or from `error`; an error trial never becomes a fail.
- **Generated core runs:** [fast-check](../packages/core/test/properties.test.ts) and [Hypothesis](../python/core/tests/test_properties.py) run policies of up to eight trials and three error retries with every kind of scripted step. Early stop preserves the outcome and stops at the deciding trial; errors within the retry limit do not change pass or failure counts or the outcome, and never become passes or failures. Verdicts depend on pass count, and more passes never lose a pass.
- **Generated histories:** [CLI properties](../packages/cli/test/properties.test.ts) compare each history with itself through `compareRuns` and `trialkit compare`: no flips or differences, and no regression unless a run stopped early. Property tests use fixed seeds and run counts for reproducible failures; each has been checked against a change that breaks its rule.

### Shared language contracts

The two cores implement the same contracts; a behavior found in one core but not the other is a bug.

- Both cores run every [scenario](../spec/README.md#scenario-files). Scripts distinguish infrastructure `error` from a quality `throw`, and pin policy, options, case outcomes, reasons and counts, check results, summary, dataset hash and event order. They also cover config hashes, 16-of-20 verdicts with and without early stop, skip after verdict and null marks. Expected values came from TypeScript and were checked by hand. Pin behavior in a scenario, or in a test in each language when the harness cannot script it, such as a throwing filter.
- The [fixture index](../spec/README.md) specifies dataset and config hashes, canonical JSON and numbers, Wilson and bit-identical rate-difference intervals, event values and errors, value descriptions, validation, case rows and error classification. Test-form fixtures also pin input hashes, `run` attachments, trial outcomes and count text. Dataset fixtures include absent and null fields, invalid datasets and test-form datasets.
- The shared [odd-file corpus](../spec/README.md#the-corpus-of-odd-files) and [folder fixtures](../spec/README.md#folders-that-a-reader-reads) cover cut lines, BOMs, Windows line endings, duplicate runs, unknown versions, unreadable files, missing fields, oversized integers, UTF-16 filename order and links. Both languages also write and read the deepest permitted value; fixtures pin the 500-level limit and error precedence.
- Every event in Python tests is checked against the event schema by a validator that rejects unknown schema keywords. TypeScript reads and schema-checks the Python-written `python-run.jsonl`; Python reads and rewrites it, comparing apart from run id, times, durations and stack traces.
- [Generated parity](../scripts/parity.mjs) asks both cores the same questions, including cases not listed in fixtures. Its first run found null marks, oversized integers, folder links and filename order differences; each became a shared fixture.
- Metric recipes have twelve original fictional MIT examples per recipe, with label rationales: six development and six holdout, balanced boolean labels or two of each classifier label per split. Independent annotation reviews covered the initial 144 labels, including the 60 retrieval examples; an independent review agreed with all 36 process example labels. Both languages pin exact rendered prompts, schemas, selected transcripts and references, versions and hashes, including literal placeholders and apparent closing tags. Fake models exercise all labels, disagreements, unreadable replies, call exceptions, usage and span replay; errors leave agreement, not become failures. Fake agreement proves plumbing, not judge accuracy.
- Shared conversation and projection fixtures pin validation, ordered IDs, tool-result links, per-turn snapshots and canonical bytes; the projection fixture also holds the evidence that `retrievalTurns` and `toolDecisions` return in both languages, and every refusal. Both calibration CLIs check both splits before freeze or calls, with the exact seed prefix, and refuse a request over 65,536 bytes.
- Summary and instruction fixtures add 24 fictional labels across development and holdout. Both languages pin their exact prompts, field selection and preflight limits; fake model agreement is not semantic accuracy.
- A non-author reviewed the 60 whole-conversation labels and rationales against their templates; the completeness cancellation and stop sentences were added before freeze. A non-author also reviewed the 72 labels and rationales of goal accuracy and the five turn applications of other metrics; all labels agreed, and the goal-accuracy refusal sentence and the tool-use rubric were clarified before freeze. Knowledge retention and role adherence merge a single-reply and a whole-conversation definition. These reviews covered the version 1 definitions and the labels of the four fixtures that the merge touches, and none of those labels changed. A non-author re-checked all 48 labels of the four merged conversation fixtures against the version 2 templates, blind, with a three-model panel; all agreed. This does not establish live judge accuracy.
- A non-author reviewed the 24 summary-quality and instruction-following labels and rationales with a blind two-model panel; both models agreed with all labels. This is smoke evidence, not a judge accuracy claim.

### Release checks

Live checks cover integrations that fakes and recordings cannot prove.

- Before a release, a person checks the rubric judge through OpenAI and Databricks Unity Gateway; both TypeScript and Python MLflow reporters and uploaders against open-source MLflow and Databricks; the Python judge and model client against a real model; and support-triage on real models and a real environment. The [OpenRouter recording](../examples/support-triage/README.md#output) agrees with 13 of 14 human labels (kappa 0.857) and is replayed in CI.
- Metric recipe calibration is opt-in and person-run through [TypeScript or Python](../examples/metric-recipes/README.md), never CI. Freeze the model, settings, templates, the hash of the requests that the judges send and the fixture bytes before holdout. Require full `n` and zero errors. Save the judge, agreement with its interval, kappa, confusion, one result for each case, disagreements, usage, model/settings and those hashes; inspect every disagreement. This small corpus is smoke calibration, not population-level validity. Use application-held-out data before gating. No live metric recipe accuracy report is claimed.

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

## 15. Studio (alpha, parked)

The studio is a local page for the inner loop: change the model, the prompt or another config value, edit cases, run trials of a few cases, compare with the saved config, and save a candidate. It is the part that hosted eval platforms sell, without the platform: the app's own files or store keep the config and the cases, and trialkit stores nothing. Status: alpha, parked. It is built in `packages/studio` and tested in `pnpm check`, but it gets no new features until its use is clear, and it may change or be removed. Open gap: viewing the traces and logs of a trial beyond the step summary. The [package README](../packages/studio/README.md) lists the options and defaults, and [`examples/config-from-db`](../examples/config-from-db) shows a studio file.

- [Contract](#contract): the studio file that a user writes.
- [Runtime](#runtime): the child process, its protocol and runs.
- [Comparing with the saved config](#comparing-with-the-saved-config): reuse or run the saved side, and what a comparison may claim.
- [Trajectories](#trajectories): the steps of a trial on the page.
- [Test files](#test-files): a studio over a `describeEval` file.
- [The page](#the-page): what it shows and does.
- [Security](#security): who can reach it and what it can write.
- [Package and limits](#package-and-limits): dependencies and what is not in it.

### Contract

A studio file connects functions that an app already has. It works with the definition form (section 6).

```ts
// evals/triage.studio.ts
import { studio } from '@trialkit/studio';

export default studio({
  eval: (config: Config) => triageEval(client, config), // an EvalDefinition
  runOptions: (config) => ({ labels: { model: config.model }, tokenBudget: 200_000 }),
  config: {
    load: () => readConfig('candidate'),
    save: (next, { loaded }) => writeConfig('candidate', next, { expect: loaded }),
  },
  cases: { load: () => loadTickets(), save: (next, { loaded }) => storeTickets(next, loaded) }, // optional
});
```

| Part                          | Rule                                                                                                                                                                                                                                                                                                                                |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eval(config)`                | Builds the eval for one config; the task reads the config from this argument. A run replaces `dataset.cases` with the cases on the page and `trials` with the trial count on the page, then validates the result before any model call (an empty selection, or a `verdict` that the trial count cannot reach, is refused).          |
| `runOptions(config)`          | Optional. A subset of core's run options: `labels`, `tokenBudget`, `maxErrors`, `runTimeoutMs`, `concurrency`. The studio adds the label `studio: 'true'`, and `maxErrors: 10` and `runTimeoutMs: 600000` when `runOptions` leaves them out.                                                                                        |
| `config.load` / `config.save` | A JSON object in and out. `save` gets the next value and the value it replaces (`{ loaded }`), so a store can refuse a stale write.                                                                                                                                                                                                 |
| `cases.load` / `cases.save`   | Optional. Without `cases`, the studio shows the definition's own dataset, read-only; without `cases.save`, it shows the loaded cases, read-only. Loaded rows go through the shared case validator (`casesFromRows`, section 6), so a database or an API is a case source like a file; map extra columns before you return the rows. |

- **Save a candidate, not production.** `save` writes where the app keeps candidates (a file in a branch, a `candidate` row, an MLflow alias that the app does not serve). Promotion stays with the existing gate: `trialkit compare` in CI or a promotion script.
- **The test form.** A studio file can also point at a `describeEval` test file instead of `eval` (see [Test files](#test-files)).
- **Why functions, not paths:** the data stays where the app keeps it, so the studio does not become a second store. `@trialkit/cases` covers files.

### Runtime

A small server renders the page; each action runs the user's code in a fresh child process.

- `trialkit-studio evals/triage.studio.ts` starts the server and prints the page address. Each action (load, run, save) starts a child that imports the studio file again, so a code edit applies to the next action, and a crash or a hang in user code cannot stop the server.
- The child runs with the server's Node.js flags and environment, so the app's own loader works (`node --import tsx node_modules/@trialkit/studio/dist/esm/bin.js …`, or `NODE_OPTIONS='--import tsx'`). Without one, Node.js 22.23.4 strips types natively: imports need their `.ts` extension, type-only imports need `import type`, and `enum`, namespaces, parameter properties, decorators and `paths` aliases need a loader. The page shows the child's stderr and exit code when it fails.
- **Protocol** (in `spec/` before the code; a Python child can serve the same page later):
  - The request is the first stdin line: the action, the config, the cases and the trial count. A later `abort` line, or stdin closing, aborts the run's signal; after a grace period the server ends the child's process tree. Core is unchanged: an abort ends a running trial in `error` (the run is not ok and has no `stoppedBy`), and `stoppedBy: 'signal'` appears only when the abort kept work from starting.
  - The child writes JSON Lines to stdout: a run first announces its resolved `runTimeoutMs` as one `timeout` line (`{"type":"timeout","ms":600000}`), then the run's events (section 11), then one result line. Only JSON objects with `type: "timeout"`, `type: "event"` or `type: "result"` are protocol lines. The server retains other stdout with stderr, including output from a loader before the child redirects stdout. The child exits after its result line, so an open database pool does not keep it alive.
  - The server caps a line at 2 MiB (a trial at core's 1 MiB span limit fits) and the events that it keeps at 16 MiB. A larger line (a big attachment, a `load` result with very large rows) fails the action with a message that names the cap.
  - Stop aborts a load, run or save. Load and save children have a 60-second deadline. A run has 10 minutes from the start of its child, which bounds the import of the studio file and `runOptions`. When the child announces its `runTimeoutMs` (10 minutes by default), the deadline becomes that limit plus 5 seconds, counted from the announcement. Core's own run limit starts inside the child, so it ends the run first: the run stays in `eval-studio/` with `stoppedBy: 'runTimeout'`, and the page says that the run time limit stopped it. The server's deadline is the backstop for a child that does not stop. After Stop or a deadline, the server sends an abort and kills a process tree that remains alive after the grace period. The page shows the error and lets the user retry; a draft survives a stopped or timed-out save.
- A run writes its events to `eval-studio/` under the server's working directory, with the label `studio: 'true'`. No documented gate reads that folder, so a studio run never becomes the head of a pull-request comparison. `trialkit report eval-studio --by config.model` reads them.
- **Cost control:** before Run, the page shows the most model calls that the run can make: cases x trials x (1 + `errorRetries`), labeled as based on the saved config's policy, because a config change can change the policy and scorers and judges can make more calls. One run at a time. `tokenBudget` from `runOptions` stops the run; when no trial reports usage, the page says that the budget is not enforced.

### Comparing with the saved config

The page calls the editable values "your changes". The main action, "Run and compare", runs your changes and compares them with the saved config; "Run without comparing" runs only your changes.

- **Reuse a saved run when it fits.** A run in `eval-studio/` stands for the saved config when it is complete, has no `stoppedBy` and no case in `error`, has the same eval name, a config canonically equal to the saved config (`canonicalJson`), the same trial count, ran every selected case with the same `inputHash` as the selected row, and none of the selected cases is edited or new against the loaded rows. The page says "Saved config: reused the run from <time>".
- **Otherwise run it now.** The studio snapshots the selected rows (edited or not), the trial count, the saved config and your changes, runs the saved side and then your changes as two ordinary runs in `eval-studio/`, one child at a time, and says "Saved config: ran now". Stop aborts the running side and the other does not start. The estimate shows both: "About N calls (2N with the saved config)".
- **Comparison:** `compareRuns([saved], [changes], { by: [] })` of exactly those two runs. Edited cases are comparable, because both sides ran the same rows. A selection, or rows that differ from the loaded ones, get flips and rates but no verdict. If the saved side fails, stops, has an `error` case, or reports another eval name, there is no comparison; the page never falls back to another run.
- Save needs a completed run of the current changes; either action counts.

### Trajectories

A trial's recorded spans (`ctx.span`, `spansOf`, `spansOfResult`) are its trajectory; the studio shows them without a new event field.

- Each grid cell shows the number of model calls and the first five steps in record order: a tool step shows its name, short arguments and its result or error; a model step shows the model; another span shows its name. A duration shows only when the span has both times.
- A trial without spans says "No trajectory recorded" (not "no tool calls").
- "All steps" opens a panel through an authenticated request, 16 steps per page, each value clipped to 1 KiB, the response capped at 64 KiB. All text goes through the escaping helper.

### Test files

A studio file can run an existing `describeEval` test file in the app's own runner, so runner config, setup files, hooks, fixtures and assertions apply.

```ts
// evals/triage.studio.ts
export default studio({
  test: { runner: 'vitest', file: './triage.eval.test.ts', args: ['--project', 'evals'] },
  config: {
    load: () => readConfig('candidate'),
    save: (next, { loaded }) => writeConfig('candidate', next, loaded),
  },
  cases: { load: () => loadTickets(), save: (next, { loaded }) => storeTickets(next, loaded) },
});
```

```ts
// evals/triage.eval.test.ts
import { studioDraft } from '@trialkit/studio/draft';
const draft = studioDraft(process.env.TRIALKIT_STUDIO_DRAFT); // undefined outside the studio
const config = draft?.config ?? readConfigSync('production');
const cases = draft?.cases ?? readTicketsSync();
describeEval(
  'triage',
  { task: (input: string) => triage(client, config, input), trials: 3, ...draft?.options, config },
  (it) => {
    it.for(cases)('$id', async ({ input, expected }, { run }) =>
      expect(await run(input)).toBe(expected),
    );
  },
);
```

- `test` and `eval` are exclusive. `runner` is `vitest`, `jest` or `node-test`; `file` is relative to the studio file's folder; `args` go to the runner as they are. The runner runs in the server's working folder (where `trialkit-studio` started, normally the package root), from the app's own installed runner.
- **Selection by id, not by name.** Runners join test names differently (Vitest 4 with a space, Vitest 5 with `>`, Jest with a space and case-insensitively), so the studio does not build `-t` patterns. The runner runs the whole file, and `draft.options.filter` selects the case ids: the other cases end in `skip` without calling the task, and a set check over them is partial.
- **The draft.** `studioDraft(path)` returns `undefined` for `undefined`, throws for a path it cannot read, and otherwise returns `{ config, cases, options }`. `cases` are rows as `casesFromRows` returns them. `options` holds only `describeEval` options and no `undefined` value: `trials`, `labels` (the file's labels are replaced, since the spread is shallow; the draft's include `studio: 'true'` and the studio file's `runOptions` labels), `maxErrors`, `runTimeoutMs`, `tokenBudget`, `filter` and `reporters` (one `jsonlFile` at an absolute path that the child does not create). `runOptions` may not return `concurrency` with `test`. The function is synchronous, so Jest CommonJS can call it at declaration time; the `./draft` subpath ships ESM and CommonJS.
- **The environment.** The child starts the runner with the server's environment plus `TRIALKIT_STUDIO_DRAFT`, the path of the draft file. This is the one place where a trialkit package builds an environment, and only for a process that it starts; no package reads a variable's value. The test file reads the variable.
- **Checks on the run.** The child forwards the run's events from the JSON Lines file as they arrive, then requires exactly one run of the eval with `RunCompleted`. A runner exit code 1 with recorded failures is a completed run, and so is exit code 1 after a limit (`tokenBudget`, `maxErrors` or `runTimeoutMs`) stopped the run; a crash, no run, exit code 1 with no recorded failure and no such stop, or a selected case missing from the events is an error. Each selected case's `inputHash` must equal the hash of its row's input; otherwise the run is an error that says the test file did not run the draft cases (the test-form dataset hash leaves out inputs, so the page uses its snapshot, not the hash, to tell edited rows). In a run that one of these limits stopped, a selected case that did not start is `skip` and has no hash, and the check accepts it. The runner has a cleanup deadline of `runTimeoutMs` plus one second from its first `RunStarted` event, where core starts the limit; before that event, the deadline of the server bounds the start of the runner. Stop signals the runner and ends its process tree after the grace period.
- The page loads config and cases from `config.load` and `cases.load`, and the policy from the first run. Without `cases`, the case list is read-only and comes from the last run.
- Limit: edited and new cases run only when the test body is row-driven (`it.for(cases)` that passes the row's input to `run`); the studio cannot change a hard-coded `it('case', ...)`.

### The page

One screen in two columns, rendered by the server as HTML fragments that htmx swaps in; below 900 px wide it is one column.

| Area       | Does                                                                                                                                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Action bar | Sticky: selected cases, trial count, the call estimate, "Run and compare", "Run without comparing", Stop, and a status line (`aria-live`) for every action's result. The run buttons are disabled when no case is selected or a value is invalid. |
| Config     | Left column. A form that follows the value types (text, number, boolean); a string with a line break gets a text area; arrays, objects and `null` use a JSON text area.                                                                           |
| Cases      | Left column. A row per case: checkbox, id and a short input; `<details>` opens the editor when `cases.save` exists. Strings are edited as text, other values as JSON.                                                                             |
| Trials     | Right column. Cases by trials: outcome and scores first, then output and trajectory in `<details>`, clipped. A label says when your changes differ from the run shown.                                                                            |
| Compare    | Right column. "No gate regression" or the reasons, flips first, then rates; a partial comparison says why there is no verdict.                                                                                                                    |
| Save       | Right column. Changed lines only, or "No changes"; Save is disabled when nothing changed; a saved message after a save.                                                                                                                           |

- The grid polls only while a run is active, and an open `<details>` stays open across polls. The status line keeps one live region and changes its content.
- Drafts live in the server's memory until a save; a restart loses them. **Why htmx:** the server renders the page, so the logic stays in tested TypeScript and the page has no state to keep in sync. **Why polling:** it needs no second vendored file, no resume logic and no proxy settings.

### Security

The server is reachable only from the local machine, and only the page that it served can use it.

- It binds to `127.0.0.1` and refuses a request whose `Host` is not its own. The address has a random token. Only a GET of the page takes it from the URL query (a reload works); the page then sends it as a header on every request, compared in constant time. A POST also needs a matching `Origin` and `Sec-Fetch-Site: same-origin`. No cookie: a cookie on `127.0.0.1` is shared across ports.
- Two kinds of request need no token. The static files are an exact list, served for GET only, with the `Host` check. A trial report opens through a random one-use id that an authenticated request issues.
- Model output is untrusted. Every fragment escapes through one tested helper; responses send `Content-Security-Policy: script-src 'self'`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`, and htmx runs with `allowEval` and `allowScriptTags` off. Tests render hostile output (`<script>`, `hx-get` attributes).
- The page sends data, never code or file paths. Writes go only through the user's `save` functions; runs go to `eval-studio/`. The config is shown and recorded in each run, so it must not hold secrets (section 6); `eval(config)` validates what it uses, since a config field can name an endpoint or a tool.
- **Remote use:** forward the port (`ssh -L` or a dev container) and keep the server on `127.0.0.1`. Each person runs their own studio, for example on a development machine in the team's network. A shared, multi-user server is not in this design: it needs sign-in, per-user drafts and a run lock, which belong to a platform.
- **Why:** Vitest's UI server had critical advisories for reading and running files when it was reachable; the studio must not repeat that.

### Package and limits

`@trialkit/studio` is an opt-in development tool with no npm dependencies.

- Peers: `@trialkit/core` and `trialkit` (`compareRuns`, `renderReport`). Server: `node:http`. The page: static files in the package, with htmx 2.0.11 (0BSD, with its license file). A test pins the SHA-256 of the file, and Biome excludes it so that the vendored bytes stay exact.
- `@trialkit/studio/draft` exports `studioDraft(path)` for test files, in ESM and CommonJS; it imports `@trialkit/core/node` (`jsonlFile`) and nothing of the server.
- No other package imports it (section 5). Python serves the same page later through a Python child; the server picks the child command by the file extension.
- Not in it: a shared server, sign-in or roles, editing code, a store of its own, run history beyond the files, running in CI, and promotion. The test runner and `trialkit compare` stay the gate.
