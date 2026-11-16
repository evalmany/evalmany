# trialkit: design

Why trialkit works the way it does. The [README](../README.md) and the [guide](guide.md) show how to use it. This page keeps decisions and their reasons; each contract lives in one README or in [`spec/`](../spec/README.md), and a link says which. It is a living document.

- Name: `trialkit`. npm packages `@trialkit/*`; PyPI distributions `trialkit-*`, imported as `trialkit.*`. (`evalkit` is taken on npm and PyPI, and someone else published `@evalkit/core`.)

## 1. Problem

Teams write their own judge and repeat loop, adopt an eval runner, or run evals inside the app's tests. Tools that bundle a runner, a dataset store and a UI bring these problems:

- **A second runner** next to the test framework: its loader often cannot import the app's code (decorators, path aliases), and the test runner's change selection cannot find its evals.
- **Dependency trees to audit,** with a second copy of an SDK that the app already has.
- **History on a platform:** a run without an upload keeps no local history to trend or compare.
- **Python-first evaluation:** a TypeScript app is reached only through its public interface.

Other tools already offer repeated trials, local results and in-runner integrations; the [comparison](https://lzehrung.github.io/trialkit/comparison/) records which, with a source and a date for each fact. trialkit adds:

- **A verdict rule** for each case, with early stop.
- **The `error` outcome:** a timeout or a 5xx is never a wrong answer, and never a pass.
- **Set checks safe on a partial run:** a rate over a filtered, sharded or stopped run is `skip`, never a pass or a fail over a subset.
- **An offline record:** one JSON Lines format for TypeScript and Python, which a CLI turns into trends with intervals and into pull request gates.

## 2. Prior art

trialkit keeps ideas from other tools and avoids their couplings. The [comparison](https://lzehrung.github.io/trialkit/comparison/) holds the facts about each tool's current behavior. Some lessons here come from one private TypeScript monorepo (hoisting churn, a duplicate SDK identity, a judge cache, lenient reply parsing, a judge outage that failed cases): they motivate the design and do not describe any tool today. A measurement that nobody outside can repeat stays out of public copy.

**Kept:** scorers as plain functions, a dataset, task and scorer shape with a repeat count, evals as ordinary tests in the app's runner, and results linked to traces.

**Avoided:** a second copy of a shared SDK, hoisting churn, a constrained test framework, a second telemetry SDK, native binaries, servers and bundlers in a test dependency, vendor SDKs and agent frameworks that the app does not use, a high Node.js floor (the [dependency policy](#dependency-policy) answers each); a judge cache on by default, lenient reply parsing, a 100% pass-rate threshold for a nondeterministic task, a fixed prompt for each named scorer, and reporting from hooks.

## 3. Goals and non-goals

**Goals**

- A core with no runtime dependencies.
- Any model provider (one small port), test framework (thin adapters; the core also runs without one), results backend (reporters on one event stream) and app framework (the task is a plain async function).
- Evals as ordinary tests: one runner test is one case, and a component eval imports the production code and runs in the app's own runner.
- Explicit nondeterminism and comparable results: trials, intervals, early stop, and outcomes that keep errors apart from quality failures. Each result records the dataset hash, the input hash of each case, the judge model and prompt version, and the library version.

**Non-goals**

- A hosted store, accounts or a service: reporters write to tools that already have one.
- A web UI beyond the opt-in local [studio](#15-studio-alpha-parked), an annotation tool, and storage for prompts and datasets.
- Red-team input generators (a possible plugin later).
- Choosing which evals to run for a change: the runner does that, and evals import the production code so that its change selection finds them.

## 4. Concepts

In the **test form** (`describeEval`, or `describe_eval` in pytest), one runner test is one case, and its body runs once for each **trial**. The **definition form** is an `EvalDefinition`, for `runEval`, `evalSuite` and `calibrate`. The **trial policy** is `trials`, `verdict`, `earlyStop` and `errorRetries`.

## 5. Architecture

TypeScript and Python packages provide the same core contracts, with separate integrations for runners, model clients and backends. An application installs only the integrations that it uses, and files in `spec/` keep the two implementations aligned.

### Package layout

Each integration covers one technology and all of its supported majors. Every package takes core as a peer (Python: a bounded requirement).

| Package                 | Role                                                             |
| ----------------------- | ---------------------------------------------------------------- |
| @trialkit/core          | Engine and model port; `/node`, `/util` and `/adapter` subpaths  |
| @trialkit/scorers       | Deterministic scorers                                            |
| @trialkit/judge         | Judges, templates, calibration; optional peers: SDKs and `cases` |
| @trialkit/vitest        | Vitest adapter                                                   |
| @trialkit/jest          | Jest adapter                                                     |
| @trialkit/node-test     | `node:test` adapter                                              |
| @trialkit/replay        | Record and replay HTTP                                           |
| @trialkit/cases         | YAML and TOML case files                                         |
| @trialkit/report-junit  | JUnit XML reporter                                               |
| @trialkit/report-otel   | OpenTelemetry reporter                                           |
| @trialkit/report-mlflow | MLflow reporter and uploader                                     |
| trialkit                | CLI: `report` and `compare`                                      |
| @trialkit/studio        | The local page of [§15](#15-studio-alpha-parked)                 |
| trialkit-core           | Python engine, readers and reporters                             |
| trialkit-scorers        | Python scorers                                                   |
| trialkit-cases          | Python case files                                                |
| trialkit-judge          | Python judges and an OpenAI-compatible client                    |
| pytest-trialkit         | pytest plugin                                                    |
| trialkit-report-mlflow  | Python MLflow reporter                                           |

Not built: `@trialkit/judge/anthropic` (the AI SDK client reaches Anthropic); `@trialkit/report-allure` and `@trialkit/report-datadog` (JUnit and OpenTelemetry cover CI reports and Datadog traces); one `trialkit-model-*` or `trialkit-report-*` distribution for each other provider or backend.

### Dependency policy

Packages declare integrations without bringing a second copy of an app's technology.

- TypeScript packages have no runtime, optional or bundled dependencies: SDKs, test frameworks and other integrations are peers. Python has no peers: a requirement or an extra names a trialkit distribution or its integration, with bounds. **Why:** peer-only integrations avoid duplicate packages.
- A peer range lists every tested major, with no exact pin and no open range such as `>=4`. It starts at the lowest version in its major with the APIs we use and no known security advisory.
- An adapter imports no other adapter and re-exports no peer, except a core type that its API returns (scorers and judge export `Scorer`). **Why:** pnpm links core only into the package that lists it, so an app emits declarations for a returned core type only through that package.
- The one import of an adapter by another is `@trialkit/judge/yaml`, which reads a template file or a prompt file through `readYamlMapping` of `@trialkit/cases`, an optional peer of judge (Python: the extra `trialkit-judge[yaml]`). An app that reads neither loads neither. **Why:** the YAML rules stay in one reader that the case files, the template files and the prompt files share, and core cannot hold the parser, because core has no peers.
- Packages ship no native modules, binaries, install scripts, HTTP server, bundler or TypeScript loader. The one exception is `@trialkit/studio`, an opt-in development tool that no other package imports.

### Package format and resolution

ESM is built for every package and CommonJS where `tsconfig.cjs.json` exists; `@trialkit/vitest` and the CLI are ESM only. **Why:** Jest has only experimental ESM support, so a CommonJS Jest project needs CommonJS dependencies. [`scripts/install-test.mjs`](../scripts/install-test.mjs) checks each TypeScript resolution mode. Both builds can load in one process, so classification uses value signals and run state belongs to a run.

### Runtimes and state

Runtime-neutral packages (`core`, `scorers`, `judge`, `replay`, `report-mlflow`, `report-otel`) use only ECMAScript and shared web APIs (Node.js, Bun, Deno, browsers, edge workers); Node.js code lives in `src/node/` subpaths. No package reads an environment variable, patches a global or registers a tracer provider: the app passes settings and supplies its own provider.

The Node.js floor ([requirements](../README.md#requirements-and-install)) is the same in every package, in the root manifest and on the lowest CI leg. It does not come from a library need: the docs site's Astro 7 requires it, and CI runs the whole workspace on one lowest Node.js. Vitest 5, the strictest runner peer, accepts 22.12, and a lower library floor is untested ([§14](#14-open-questions)). The package verifier checks that `engines.node` exists, not its value.

### Versions and metadata

The npm packages and Python distributions release together under one version, from `0.1.0`. The core peer range accepts `0.1.x` only, so a new core minor needs a release of every package. [`verify-packages`](../scripts/verify-packages.mjs) checks the metadata.

### CI and package verification

[CONTRIBUTING.md](../CONTRIBUTING.md#checks) lists the steps of the gate, and the [workflow](../.github/workflows/check.yml) holds versions and limits. Tools have exact versions, so a release cannot change a run that nobody touched, and CI fails, not skips, when a tool is missing. Packed consumers install the adapters with strict peer checks, because `--legacy-peer-deps` proves declarations only. No test, gate script or unattended job calls a paid API.

### Shared contracts and parity

Both languages implement the contracts in `spec/` instead of sharing code: change a contract in `spec/` first, then both implementations in the same commit. [The parity tool](../scripts/parity.mjs) sends generated inputs to the built TypeScript core and a Python oracle, and a difference fails with the seed and the smallest case. **Why:** a behavior that only one core has is a bug, and fixtures cannot list every case.

## 6. Core API

Core runs a task against cases, repeats trials, separates quality results from outages, and emits a runner-neutral record. Members and options are in the [TypeScript](../packages/core/README.md#api-reference) and [Python](../python/core/README.md#definitions) references.

### Forms

One engine runs both forms, so policy, early stop, verdicts, filters, budgets, reporters and events cannot differ, and a reader treats a test-form run like a definition-form run. `describeEval` is the primary way to write an eval in a runner. Its shape follows vitest-evals 0.17, with a plain function as the task and the output from `run`. The trial fields sit at the top level of both, with no `policy` key (a `policy` key throws, like any unknown key).

### Test form

Core owns trials, timeouts and outcome rules. The runner owns selection, ordering and display. A thrown value follows the shared classifier, which does not depend on an assertion-error class, so it works across realms and package copies, and a body that catches an infrastructure error cannot turn it into a pass. The first `run` input fixes the case input, so a comparison pairs the case by it. The contracts are in the [Vitest](../packages/vitest/README.md#the-tests) and [pytest](../python/pytest/README.md#the-test-form-describe_eval) references and in [`spec/`](../spec/test-form.md#trial-outcomes-of-the-test-form).

### Values and validation

Core validates before work starts or an event is written, so a typo cannot silently change an eval and a reporter never receives an invalid value ([value rules](../spec/values.md#values-in-events)). **Config is data, not state.** A run takes `config`, a JSON object that `RunStarted` records with a hash and that the CLI groups and compares by. trialkit records, groups, diffs and gates configs but does not store them, so a team keeps its config where it already does.

### Execution and stopping

`trialTimeoutMs` has a finite default ([reference](../packages/core/README.md#running-and-options)) because adapters turn off the runner's own timeouts, and a body that returns after its deadline times out, even if it blocked the timer. A reporter gets at least that default to finish, because a short trial limit says nothing about how long a file or network reporter needs. A guard, the token budget or a signal stops new work, and `stoppedBy` records the first cause, only when it changed what ran. Running trials finish, so a budget can overshoot by about one trial per active case.

### Spans and trajectories

Core records finished agent operations as data. It imports no OpenTelemetry and reads no global tracer, so test collection stays apart from production tracing and core keeps no dependency. Agent traces use the span list in core, not a new case type or package. The `toolCalls` scorer caps its lists because its search under order `any` grows with their cube. A missing span list is misuse, not zero calls, and recorded order does not prove that a model used a tool result ([spans](../spec/agent-spans.md#agent-spans), [logs](../spec/trial-logs.md#trial-logs)).

### Comparability and case files

The test form stays comparable through the input that `run` gets (`CaseCompleted.inputHash`), not through a hash of a test's source code. Labels record what no hash covers: expected values, assertions, task code, prompts and models. Cases come from inline data, `readCases` or `casesFromRows`, so a case source need not be a file ([files](../spec/cases.md#cases-from-a-file), [rows](../spec/cases.md#cases-from-rows)). YAML and TOML files are in `@trialkit/cases` with the parsers as optional peers, so core keeps no dependency.

### Errors

One bounded classifier keeps unavailable infrastructure out of quality rates. An infrastructure value is an `error`: it leaves pass rates and may use `errorRetries`. Any other throw from a task, scorer, set check or test body is a quality `fail`, so a parser error on a model reply or an app `TypeError` lowers the pass rate. A 401 or a 404 is no answer of the model, so it is an `error`. Misuse is an `error` too, but not an infrastructure error. The TypeScript classifier reads structural names, not `instanceof` or SDK imports, so it works across realms and package copies; the [shared rule](../spec/errors.md#error-classification) lists the signals.

### API differences

Both languages give a function the same name, in `camelCase` or `snake_case`. A few names exist in one language only, because of the language: Python has `call_in_thread` (JavaScript has no threads) and `whole_number` (JavaScript has one kind of number), and TypeScript has `fromStream` and the AI SDK converter `spansOfAiSdk`. Both provide an OpenTelemetry span converter.

## 7. Trials, outcomes and statistics

Each case runs up to `trials` counted trials, and a verdict rule turns their passes and fails into one case outcome ([reference](../packages/core/README.md#trialpolicy), [guide](guide.md#trial-policies)).

### Outcomes

Only `pass` and `fail` count in pass rates. An `error` says nothing about quality, so it is in no rate. A thrown value is a `fail` unless it is about infrastructure ([Errors](#errors)). A case also ends in `error` when its counted trials did not decide the verdict and no more trial starts. A `skip` did not run to a verdict. A known-failure mark turns a decided `fail` into `xfail` and a decided `pass` into `xpass`, which says to remove the mark.

### Trial policy

A default pass-rate threshold of 100% for a nondeterministic task makes a red exit code mean little, so the policy is explicit: `trials`, `verdict`, `earlyStop` and `errorRetries`.

- `earlyStop: false` gives a fixed number of trials per case, to measure pass rates and to compare versions with intervals.
- `errorRetries` retries only `error` trials (an outage, a rate limit, an unreadable judge reply). A `fail` counts toward `trials` and is never retried: another trial is what `trials` is for.
- Transport retries (429, 5xx, a reset connection) belong in the model client or the task, and core does not record them.
- A majority verdict for one case is a smoke signal, not a measurement: at a true pass rate of 70%, a majority of 3 passes in 78% of runs ([guide](guide.md#what-a-majority-verdict-tells-you)).

### When a case stops

A decided verdict stands, whatever ends the case later, except that a runner feature that core refuses ends the case in `error` after a decided verdict too. An open verdict takes its outcome and reason from the cause: the [core reference](../packages/core/README.md#when-a-case-stops) has the table, and shared scenarios pin it in both languages.

### Statistics

`wilson` gives the 95% interval of one pass rate, `rateDifference` the Newcombe interval of the change between two rates, and `passRates` the counts that `rate()`, the CLI and the MLflow reporter share, so a set check and a report give the same numbers ([reference](../packages/core/README.md#statistics)). `rateDifference` computes `sqrt(x*x + y*y)` itself and does not call `Math.hypot`. **Why:** `Math.hypot` and Python's `math.hypot` round differently in the last bit, and plain operations give both languages the same bits.

### Set checks

A set check turns the cases of a slice into one outcome, and it never passes or fails over a subset: a filtered, sharded or stopped run would pass on the cases that happened to run. A check that covers no case is an `error` (it is misconfigured). A covered case that did not run makes the check `skip`, or `fail` with `partialChecks: 'fail'` for a CI job that requires every check. A covered case in `error` makes it `error`, because its quality is unknown ([table](../packages/core/README.md#set-checks)). Set a threshold from the low bound of a baseline, not from one run.

In a runner adapter, an eval's set checks are one test, `set checks`, declared after the cases and never a hook. **Why:** some reporters copy hook output to every test of the file. The check reads the results recorded in the same process, so it does not depend on test order: one that runs too early is `skip`.

## 8. Judges

A judge is a scorer that asks a `ModelClient` ([§9](#9-model-port)) to grade an output. An unreadable reply or a failed model call ends the trial in `error`, never in a verdict. Options and examples are in the [TypeScript](../packages/judge/README.md) and [Python](../python/judge/README.md) references.

### Judge scorers

Each judge is a core `Scorer`. It calls the model once, returns one verdict or label, and takes `reason` from the reply. `rubricJudge`, `classifierJudge` and `trajectoryJudge` take your rubric; `metricJudge` asks one fixed, built-in question about typed evidence, and its `prompt` option replaces the text of that question. A judge decides `pass` itself, so it has no threshold argument. Judges are optional and for free text only: expected values and reference-based scorers come first, because a reference-free metric cannot see a wrong total that the context supports.

### Prompt templates

A prompt is versioned data that both languages load ([template contract](../spec/judge-templates/README.md)). A released version never changes. **Why:** a changed prompt changes verdicts, so runs that used the old text must stay comparable. Both packages ship copies of the files, and a test fails when a copy differs from `spec/`. Not built: a template that matches promptfoo's llm-rubric prompt, for teams that leave promptfoo. It waits for the license question ([§14](#14-open-questions)), because a template that copies another tool's prompt keeps the source's license notice.

An app writes its own template as a YAML file, and `readTemplate` (`read_template`) reads it and checks it with `loadTemplate`. To change only the text of a built-in metric, the app writes a file with the keys `system` and `user`, and `readPrompt` (`read_prompt`) reads it for the `prompt` option. A template file, a prompt file and a case file refuse the same things: all go through `readYamlMapping` (`read_yaml_mapping`), so a copy of the YAML rules cannot drift. [Template files](../packages/judge/README.md#template-files) and [Replace the prompt](../packages/judge/README.md#replace-the-prompt) in the judge reference have the examples.

### What a judge sends

A judge sends only what you name, because it calls a paid model: a picker chooses each of `input`, `output`, `expected` and `context`. The `context` picker puts text such as retrieved sources in a `<context>` tag apart from the output, so the judge does not grade it. The default temperature is none. **Why:** a fixed temperature lowers the variance of verdicts, but some models reject one (the OpenAI gpt-5 models answer `temperature: 0` with HTTP 400). Set it only for a model that accepts it, and calibrate and compare with the same setting.

### Model calls and replies

A judge accepts only a reply that matches the template exactly, and it never turns a failure into a verdict. An unreadable reply and a rejected model call are infrastructure errors: the trial ends in `error`, and `errorRetries` retries it. **Why:** a lenient parser can turn an unreadable reply into a pass, and a model that is down must never lower a pass rate (core would count a plain `Error` as a `fail`). There is no cache: each trial calls the model again, so repeated trials also measure the variance of the judge, and a cache would hide it.

### Scores and comparability

A score records which judge made it (template and version, model, prompt hash, prompt source, temperature, evidence mode and settings hash), so a changed judge cannot pass as the same measurement ([what a judge records](../spec/judge-templates/README.md#what-a-judge-records)). A change of `template`, `model`, `promptHash`, `settingsHash` or `promptSource` makes verdicts not comparable, and `trialkit compare` warns.

A `metricJudge` with a `prompt` records `promptSource: 'override'`, and `template` stays the metric ([rules](../spec/metric-evidence.md#prompt-override)). **Why:** the metric still decides the evidence and the reply, so the score keeps its name and version, and the prompt hash and the source tell the text apart. The source is its own field and not part of `settingsHash`: the settings hash of every existing history stays valid, and a prompt that has the text of the template still differs from the built-in judge by its source. The prompt hash covers the system prompt only, and a built-in template fixes its user text, so an override also records the hash of its user text (`userTemplateHash`) in the settings: two overrides that differ in `user` alone have another `settingsHash`, and `compare` and `calibrate` tell them apart. A built-in judge records none, so no existing hash changes. A history from before the field is `built-in`.

### Trajectory judge

The trajectory judge grades the spans that a trial recorded, not the task's output. It sends canonical JSON in record order: span names, ids and status and selected GenAI attributes, without times or other attributes. It treats the transcript as untrusted data. Missing spans are misuse: the trial ends in `error` before any model call. **Privacy:** captured messages and tool results go to the judge model, so redact before recording spans.

### Case generation

`generateCases` asks a model once for new cases and returns rows; a person reviews a draft file before the cases join a dataset ([options](../packages/judge/README.md#generate-cases)). It makes one call, with no retry, batch, cache or critic, and it drops a candidate that repeats an existing case. **Why:** a refill loop hides how much the model repeats, and a retry spends money again. One invalid candidate rejects the whole reply. **Why:** a repaired reply would put text in a dataset that nobody wrote. Each row has the tag `generated` and metadata that record its origin, not its approval, and `writeCases` never overwrites a file. A generated reference is not ground truth. Not built: evolutions, critic loops, embeddings or chunking, PDF parsing, conversation simulation, red-team inputs and hosted datasets.

### Metric recipes

The twenty-one grounding, output-quality, agent-process and conversation metrics are version 2 `Metric` constants for `metricJudge` ([reference](../packages/judge/README.md#metric-judges), [contract](../spec/judge-templates/README.md#metric-templates)). Each selects one independent semantic rule, not a composite quality score, and none is enabled by default. Definitions stay in the system prompt, and the named evidence goes in the user prompt as tagged untrusted data. The caller bounds the evidence, and trialkit never trims, deduplicates or renumbers it. Each assistant decision gets its own verdict from its own prefix, so do not average them.

### Calibration

Calibration measures how well a judge agrees with people; treat a judge with no calibration result as advisory ([reference](../packages/judge/README.md#calibrate), [guide](guide.md#calibrate-before-you-trust-a-judge)). `agreementInterval` is the 95% Wilson interval of `agreement`: 6 of 6 agree gives 0.61 to 1. **Why:** 6 of 6 is a small-sample result, and a gate on the interval's low bound passes only when enough cases ran. The report's `judge` identity comes from the scores of the verdicts. **Why:** `calibrate` takes any scorer, and the scores are the only record of the configuration that gave the verdicts. `calibrate` rejects a mix of configurations, because a report over two of them calibrates neither. A judge that threw gave no verdict: it is in `errors`, not in `n`.

## 9. Model port

`ModelClient` is the small port between judges and a model provider: an `id` (`<provider>:<model>`, recorded in every judge score), `generate(request, signal?)`, and `fromFunction` for any other client or a test fake ([reference](../packages/core/README.md#model-port)). The port carries text only: a message `content` is a string, so a judge cannot inspect pixels or audio, and media support would need a media-aware port first. Only judges and model-based scorers use the port. The task calls the app's own client, so the eval tests the app's real call path.

- `openaiModel` and `aiSdkModel` are subpaths of `@trialkit/judge`, not packages. Each takes the app's SDK as an optional peer and adds no retries and no streaming, because the SDK owns transport retries. A judge wraps an SDK error, so the trial ends in `error`.
- Databricks Unity Gateway needs no package. It is OpenAI-compatible, so `openaiModel` reaches it with an `openai` client whose `baseURL` is the gateway ([setup](../packages/judge/README.md#databricks-unity-gateway)). The app gives the token to the client, and the adapter reads no `DATABRICKS_TOKEN`. CI runs this path against a fake `fetch`; a person checks a live workspace before a release.
- Python's OpenAI-compatible client lives in `trialkit-judge` and uses the standard library, so it covers the gateway without a separate distribution.
- Not built: the OpenAI Responses API in `@trialkit/judge/openai`, and `@trialkit/judge/anthropic`.

## 10. Runner adapters

Runner adapters put the two eval forms in a native test runner. Core owns trials, verdicts and records, and each adapter maps runner selection, results and lifecycle to core. The references are [Vitest](../packages/vitest/README.md#the-tests), [Jest](../packages/jest/README.md), [node:test](../packages/node-test/README.md), [pytest](../python/pytest/README.md) and the [adapter contract](../packages/core/README.md#runner-adapters).

### Forms and adapter boundary

- `describeEval` supplies its own `it`, and core runs the body once for each trial. **Why:** a runner calls a test body once, and its retries cannot express `majority` or `atLeast` verdicts while keeping infrastructure errors apart from quality failures. The supplied `it` also works across Vitest 4 and 5 without a runner-specific harness.
- Vitest 4 and 5 share one adapter that uses the public `vitest` entry and detects a feature instead of comparing version strings.
- pytest uses the top-level `pytest_trialkit` plugin. **Why:** in a plugin inside the `trialkit` namespace package, pytest strips `trialkit/` and tries to rewrite the real `pytest` module, so non-editable installs warned on every run.

### Selection and ordering

- A case that runs after `set checks` fails with an order error, so random test order is not supported in Jest and node:test. Vitest pins the order with `shuffle: false`, and pytest moves `set checks` after the last selected case.
- Runner selection (`it.only`, `it.skip`, name filters, deselection) can make a check partial, and `partialChecks` chooses `skip` or `fail`. A `skip` mark excludes a case from checks on purpose; a runtime skip or a core `filter` does not.

### Trial features and matchers

Runner features must not change a trial's verdict or stop its only deadline.

- A failed `expect.soft` does not throw, assertion counts span all trials, and snapshots change with the number of trials, so the adapters refuse them and the case ends in `error`. Use ordinary assertions and trialkit's `xfail` mark.
- Fake timers can stop the trial timeout, the only deadline left once adapters turn off the runner's. A detected modern fake timer ends the case in `error`. Detection is not reliable for every fake (Jest legacy timers, a clock hidden on every method, node:test mock timers), so do not use fake timers in evals.
- `score` is the primary scorer API. Vitest and Jest also offer the opt-in `toPass` matcher: the app registers it, and trialkit patches no `expect`. The runner consumes a discarded matcher promise, so core cannot detect it: always await `toPass`, or use `score`.

### Outcomes and closing

The adapters preserve core outcomes and fail the run when no test can report an incomplete result. Every case test shows its trial counts in the runner's own output. The closing hook finishes each started run and fails the suite when a result is incomplete (a reporter error, a stopped run, a partial check, cases without a verdict). The Python adapter does this in a session hook, as a section of the terminal summary and exit status 1; no test fails for it.

### Contract coverage

The [contract fixtures](../fixtures/contract/expected.mjs) run against each runner version, with a capability table for the points where runners differ, so every other result stays shared. [Migration notes](migrating.md#from-vitest-evals) map the vitest-evals test shape to trialkit.

## 11. Events, results and backends

Events are the versioned record of a run. JSON Lines is the canonical history; reporters and backends derive other views from it, and reports and comparisons need no backend. Gates compare matched evidence and do not treat infrastructure errors as quality failures.

### Event stream

Every event has `type`, `schemaVersion`, `runId` and an ISO 8601 `time`. The [event schema](../spec/schemas/events.schema.json) lists every field and the order of events in a run.

| Event            | Marks                                                 |
| ---------------- | ----------------------------------------------------- |
| `RunStarted`     | The eval, dataset, policy, labels and optional config |
| `CaseStarted`    | A case begins                                         |
| `TrialStarted`   | A trial begins                                        |
| `TrialCompleted` | A trial's outcome, scores, usage, error and spans     |
| `Attachment`     | A value that a trial attached: the `run` call, logs   |
| `CaseCompleted`  | A case's outcome, counts, reason and input hash       |
| `CheckCompleted` | A set check's outcome                                 |
| `RunCompleted`   | The summary, with the first `stoppedBy` cause         |

Schema version 1 covers additive fields: bump it for a breaking change, not for an added optional field, and readers ignore unknown fields. Event times come from a monotonic clock anchored at one wall-time origin, so changing the calendar clock cannot reorder events.

### Reporters and JSON Lines

A reporter gets events in order without blocking the run. A reporter that throws gets no more events and adds at most one error to `RunResult.reporterErrors`; it never changes an outcome, so check `reporterErrors` as well as `summary.ok`. Each run writes its own file, created exclusively, so concurrent runs and pytest-xdist workers never share one. JSON Lines is the complete record; the other reporters carry less.

### Reading histories

The TypeScript and Python readers apply the same file and event rules, so the TypeScript CLI reads a file that Python wrote. Each consumer decides what a problem means. Reports and comparisons warn and continue, and the MLflow uploader skips a whole file that has an invalid event line, because a run could miss that line. The rules are in the [TypeScript](../packages/core/README.md#reading-json-lines-files) and [Python](../python/core/README.md#reading-json-lines-files) references and the [shared corpus](../spec/run-files.md#the-corpus-of-odd-files).

### Reports and history

A dataset hash or trial-policy change marks a run as not comparable to the previous completed run in its series, so use the same `trials` and `earlyStop: false` for comparable rates. A report never invents evidence: missing evidence says not recorded, and a trial without completion keeps its logs and gets no verdict ([CLI reference](../packages/cli/README.md#report)).

### Comparing runs

Comparison pairs runs and cases by identity before it computes changes ([reference](../packages/cli/README.md#compare)).

- A series is an eval plus the selected label, `config` hash or `config.<path>` values, by default `model`, and `compare` pairs the latest completed run of each series. **Why:** a matrix eval (one run per model) compared by eval name alone paired different models.
- A case is left out only when both runs have an input hash for it and the hashes differ, so the first comparison after an upgrade, and a case that did not start, still count for the gate.
- Rates count only cases that passed or failed on both sides. **Why:** rates over different case sets make a new hard case look like a regression.
- Changes in dataset, policy, scorer version, judge or model warn. Config and label changes inform.

### Regression gate

The [regression rule](../packages/cli/README.md#the-regression-rule) defines the gate. A flip of a case without a gating tag does not fail it (`--gate-flips` and `--no-gate-rate` change the rule). **Why:** a gate that fails on any single flip fails an unchanged prompt often, because a few cases flip by chance. The gate fails on tagged cases, set checks, a lost verdict and the rate interval, and it lists other flips as noise. Set check thresholds from the low bound of a baseline.

### JUnit and OpenTelemetry

These reporters map the same events to CI test reports and traces ([JUnit](../packages/report-junit/README.md#output), [OpenTelemetry](../packages/report-otel/README.md#spans)). The OpenTelemetry reporter uses the app's tracer and never registers a provider. Datadog can consume these traces and CI can consume JUnit, so separate Datadog and Allure reporters are not built, and neither are Braintrust and LangSmith uploaders.

### MLflow

The live reporter and the uploader use one mapping for open-source MLflow and Databricks ([TypeScript](../packages/report-mlflow/README.md), [Python](../python/report-mlflow/README.md)). Both languages call the REST API without an MLflow SDK or a global tracer provider. The app provides the server, authentication and experiment, and the reporter does not retry (`fetch` and `transport` are hooks for retries or a proxy). The reporter sanitizes user-derived keys to MLflow's limits. **Why:** MLflow rejects a bad key, and one bad key fails a whole batch. Uploading a file twice creates two runs ([§14](#14-open-questions)). Not built: config contents, trial metrics, a run artifact, expected-value assessments, Unity Catalog trace assessments and prompts.

## 12. Guidance: unit tests, component evals and black-box evals

The [guide](guide.md) has the practice with code, and [migrating.md](migrating.md) the move from other tools. Two rules shape the design. Evals import the production code, so the runner's change selection finds them: a test-only route, or a debug field in a production response, to reach a step is wrong, so import the step. A task throws only for infrastructure problems: a wrong answer is a failed assertion (test form) or a return value that a scorer fails (definition form).

## 13. Testing the library

Tests cover core logic, integrations, shared language contracts, package consumers and example apps. No library or CI test calls a model or another paid API, and live checks are a release task. [CONTRIBUTING.md](../CONTRIBUTING.md#checks) lists the gate, and its [test layers](../CONTRIBUTING.md#test-layers) map each layer to its files. The TypeScript blocks of the READMEs and docs compile against the built packages ([`scripts/check-doc-code.mjs`](../scripts/check-doc-code.mjs)), and the Python blocks pass `mypy --strict` against the local packages ([`scripts/check-doc-code-python.mjs`](../scripts/check-doc-code-python.mjs)). **Why:** a README snippet that nobody compiled kept a type error (`unknown` is not `string` for the `prompt` option) while its behavior was right.

### Exhaustive and generated tests

Property tests pin properties of trial verdicts and comparisons, not selected examples: early stop gives the full-run verdict, an error never becomes a pass or a fail, and a history compared with itself shows no difference. [fast-check](../packages/core/test/properties.test.ts) and [Hypothesis](../python/core/tests/test_properties.py) generate policies with every kind of scripted step, and exhaustive tests run every pass and fail sequence up to five trials.

### Shared language contracts

The two cores implement the same contracts, and a behavior found in one core but not the other is a bug. Pin it in a [scenario](../spec/scenarios.md#scenario-files), or in a test in each language when the harness cannot script it (a throwing filter). [Generated parity](../scripts/parity.mjs) asks both cores the same questions, including cases that no fixture lists, and compares each event in full. It replaces only a run id, a timestamp, a duration, the offset of a log line, an error stack and the package name of the core. When concurrency is above 1, it groups events of cases that ran together by case, and it keeps the order of events within a case. A serial run keeps the event order. Its first run found null marks, oversized integers, folder links and filename order differences, and each became a shared fixture. Fake models exercise every label, disagreement and unreadable reply, so fake agreement proves plumbing, not judge accuracy ([recipe reviews](../spec/calibration.md#metric-recipe-calibration)).

### Release checks

Live checks cover integrations that fakes and recordings cannot prove. Before a release, a person checks the rubric judge through OpenAI and Databricks Unity Gateway; both TypeScript and Python MLflow reporters and uploaders against open-source MLflow and Databricks; the Python judge and model client against a real model; and support-triage on real models and a real environment. The [OpenRouter recording](../examples/support-triage/README.md#output) agrees with 13 of 14 human labels (kappa 0.857) and replays in CI.

## 14. Open questions

- The npm scope `@trialkit`: register the org before the first publish.
- The Node.js floor: keep it in every package, or set each package's floor from what its own contract and smoke legs prove ([§5](#runtimes-and-state))?
- MLflow evaluation datasets (Unity Catalog tables on Databricks) as a case source: in `report-mlflow`, or a separate `dataset-mlflow` package?
- Idempotent MLflow upload: `uploadJsonl` does not check whether MLflow already has a run, so a file that you send twice makes two runs. The tag `trialkit.run_id` would let the uploader find and skip a run, at one `runs/search` request for each run and with the permission to search. Always, behind an option, or never?
- Python runner adapters after pytest: none, or unittest?
- The license terms for templates that copy another tool's prompt.
- `run` records the output of every task call, so a history in a Git branch grows with it. Should a reporter leave out the outputs of trials that passed?

## 15. Studio (alpha, parked)

The studio is a local page for the inner loop: change the model, the prompt or another config value, edit cases, run trials of a few cases, compare with the saved config, and save a candidate. It is what hosted eval platforms sell, without the platform: the app keeps the config and the cases, and trialkit stores nothing. Status: alpha, parked. It gets no new features until its use is clear, and it may change or be removed. It has no shared server, sign-in, run history beyond its files, CI mode or promotion: the test runner and `trialkit compare` stay the gate. The [package README](../packages/studio/README.md) holds the contract, and [`examples/config-from-db`](../examples/config-from-db) shows a studio file.

### Contract

A studio file connects functions that an app already has: `eval(config)` builds the eval for one config, `config.load` and `config.save` read and write it, and optional `cases.load` and `cases.save` do the same for cases. **Why functions, not paths:** the data stays where the app keeps it, so the studio does not become a second store. `save` writes a candidate, not production, and promotion stays with the existing gate, `trialkit compare` in CI or a promotion script.

### Runtime

A small server renders the page, and each action runs the user's code in a fresh child process. **Why:** a code edit applies to the next action, and a crash or a hang in user code cannot stop the server. The [protocol](../spec/studio-protocol.md#studio-protocol) between the server and the child is JSON Lines, and it is in `spec/` before the code.

### Comparing with the saved config

"Run and compare" runs your changes and compares them with the saved config. The page reuses a saved run when it fits ([conditions](../packages/studio/README.md#run-and-compare)), and otherwise runs the saved config now, on the same rows. The comparison is `compareRuns` of exactly those two runs, and it claims only what they support: edited cases are comparable, because both sides ran the same rows, while a selection, or rows that differ from the loaded ones, give flips and rates but no verdict. If the saved side fails, stops, has an `error` case or reports another eval name, there is no comparison, and the page never falls back to another run.

### Test files

A studio over a `describeEval` file runs the runner on the whole file and selects cases by id, not by name. **Why:** runners join test names differently (Vitest 4 with a space, Vitest 5 with `>`, Jest with a space and case-insensitively), so the studio builds no `-t` patterns. The child passes the draft in a file that `TRIALKIT_STUDIO_DRAFT` names, and the test file reads it with `studioDraft`. This is the one place where a trialkit package sets an environment variable, and only for a process that it starts.

### The page

One screen in two columns, rendered by the server as HTML fragments that htmx swaps in. **Why htmx:** the server renders the page, so the logic stays in tested TypeScript and the page has no state to keep in sync. **Why polling:** it needs no second vendored file, no resume logic and no proxy settings.

### Security

The server is reachable only from the local machine, and only the page that it served can use it: it binds to `127.0.0.1`, checks `Host`, and needs a random token on every request, with no cookie, because a cookie on `127.0.0.1` is shared across ports. Model output is untrusted and escapes through one tested helper. A shared, multi-user server is not in this design: it needs sign-in, per-user drafts and a run lock, which belong to a platform, so each person runs their own studio and forwards the port. **Why:** [Vitest's API server had a critical advisory](https://github.com/advisories/GHSA-9crc-q9x8-hgqq) for remote code execution from a malicious web page while the server was listening. The studio must not repeat that.
