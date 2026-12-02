# trialkit: design

Decisions and their reasons. The [README](../README.md) and the [guide](guide.md) show how to use trialkit. Each contract lives in one package README or in [`spec/`](../spec/README.md), and a link says which.

- Name: `trialkit`. npm packages `@trialkit/*`; PyPI distributions `trialkit-*`, imported as `trialkit.*`. (`evalkit` is taken on npm and PyPI, and someone else published `@evalkit/core`.)

## 1. Problem

Teams write their own judge and repeat loop, adopt an eval runner, or run evals inside the app's tests. Tools that bundle a runner, a dataset store and a UI bring these problems:

- **A second runner** beside the test framework: its loader often cannot import the app's code (decorators, path aliases), and the test runner's change selection cannot find its evals.
- **Dependency trees to audit,** with a second copy of an SDK that the app already has.
- **History on a platform:** a run without an upload keeps no local history to trend or compare.
- **Python-first evaluation:** a TypeScript app is reached only through its public interface.

Other tools already offer repeated trials, local results and in-runner integrations; the [comparison](https://lzehrung.github.io/trialkit/comparison/) records which, with a source and a date for each fact. trialkit adds:

- **A verdict rule** for each case, with early stop.
- **The `error` outcome:** a timeout or a 5xx is never a wrong answer, and never a pass.
- **Set checks safe on a partial run:** a rate over a filtered, sharded or stopped run is `skip`, never a pass or a fail over a subset.
- **An offline record:** one JSON Lines format for TypeScript and Python, which a CLI turns into trends with intervals and into pull request gates.

## 2. Prior art

trialkit keeps ideas from other tools and avoids their couplings; the [comparison](https://lzehrung.github.io/trialkit/comparison/) holds the facts about each tool. Lessons from one private TypeScript monorepo (hoisting churn, a duplicate SDK identity, a judge cache, lenient reply parsing, a judge outage that failed cases) motivate the design and describe no tool today. A measurement that nobody outside can repeat stays out of public copy.

**Kept:** scorers as plain functions, a dataset, task and scorer shape with a repeat count, evals as ordinary tests in the app's runner, and results linked to traces.

Integrations use the app's SDK and test runner. Runtime-neutral packages add no server, bundler or native binary. Judges use strict reply parsing and no default response cache. Trial policies handle nondeterministic output instead of a default 100% pass-rate threshold. See the [dependency policy](#dependency-policy) and [trial-policy decision](#trial-policy).

## 3. Goals and non-goals

**Goals**

- A core with no runtime dependencies.
- Any model provider (one small port), test framework (thin adapters; the core also runs without one), results backend (reporters on one event stream) and app framework (the task is a plain function).
- Evals as ordinary tests: one runner test is one case, and a component eval imports the production code and runs in the app's own runner.
- Explicit nondeterminism and comparable results: trials, intervals, early stop, and outcomes that keep errors apart from quality failures. Each result records the dataset hash, the input hash of each case, the judge model and prompt version, and the library version.

**Non-goals**

- A hosted store, accounts or a service: reporters write to tools that already have one.
- A web UI beyond the opt-in local [studio](#15-studio-alpha-parked), an annotation tool, and storage for prompts and datasets.
- Red-team input generators (a possible plugin later).
- Conversation simulation and generation pipelines beyond one reviewed draft (evolutions, critic loops, embeddings, chunking and PDF parsing).
- Choosing which evals to run for a change: the runner does that, and evals import the production code so that its change selection finds them.

## 4. Concepts

In the **test form** (`describeEval`, or `describe_eval` in pytest), one runner test is one case, and its body runs once for each **trial**. The **definition form** is an `EvalDefinition`, for `runEval` and `evalSuite`. The **trial policy** is `trials`, `verdict`, `earlyStop` and `errorRetries`.

## 5. Architecture

### Package layout

Each integration covers one technology and all of its supported majors. Every other package takes core as a peer (Python: a bounded requirement).

| Package                 | Role                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------- |
| @trialkit/core          | Engine and model port; subpaths `/node`, `/util`, `/adapter`, `/ai-sdk`, `/otel`        |
| @trialkit/scorers       | Deterministic scorers                                                                   |
| @trialkit/judge         | Judges, templates, calibration; optional peers: SDKs and `cases`                        |
| @trialkit/vitest        | Vitest adapter                                                                          |
| @trialkit/jest          | Jest adapter                                                                            |
| @trialkit/node-test     | `node:test` adapter                                                                     |
| @trialkit/replay        | Record and replay HTTP                                                                  |
| @trialkit/cases         | YAML and TOML case readers; `/write` drafts case files                                  |
| @trialkit/report-junit  | JUnit XML reporter                                                                      |
| @trialkit/report-otel   | OpenTelemetry reporter                                                                  |
| @trialkit/report-mlflow | MLflow reporter and uploader                                                            |
| trialkit                | CLI: `report`, `compare`, `init`, `cases from-traces`                                   |
| @trialkit/studio        | The local page of [§15](#15-studio-alpha-parked)                                        |
| trialkit-core           | Python engine, readers and reporters                                                    |
| trialkit (Python)       | Python CLI: init, Markdown/JSON reports and comparisons                                 |
| trialkit-scorers        | Python scorers                                                                          |
| trialkit-cases          | Python case files                                                                       |
| trialkit-judge          | Python judges and an OpenAI-compatible client                                           |
| trialkit-replay         | Python HTTP record and replay: httpx2, classic httpx and the model-client byte protocol |
| pytest-trialkit         | pytest plugin                                                                           |
| trialkit-report-mlflow  | Python MLflow reporter                                                                  |
| trialkit-report-otel    | Python OpenTelemetry reporter                                                           |

### Dependency policy

- TypeScript packages have no runtime, optional or bundled dependencies: SDKs, test frameworks and other integrations are peers. Python has no peers: a requirement or an extra names a trialkit distribution or its integration, with bounds. **Why:** peer-only integrations avoid a second copy of an app's technology.
- A peer range lists every tested major, with no exact pin and no open range such as `>=4`. It starts at the lowest version in its major with the APIs we use and no known security advisory.
- An adapter imports no other adapter and re-exports no peer, except a core type that its API returns (scorers and judge export `Scorer`). **Why:** pnpm links core only into the package that lists it, so an app emits declarations for a returned core type only through that package.
- `@trialkit/judge/yaml` reads template files and prompt files through `readYamlMapping` of `@trialkit/cases`, an optional peer of judge (Python: `trialkit-judge[yaml]`). Python's `trialkit-replay[judge]` uses the public `trialkit.judge.http` byte protocol. **Why:** YAML rules and model HTTP policy each stay in one owner; replay only records or returns bytes.
- Packages ship no native modules, binaries, install scripts, HTTP server, bundler or TypeScript loader. The one exception is `@trialkit/studio`, an opt-in development tool that no other package imports.

### Package format and resolution

ESM is built for every package and CommonJS where `tsconfig.cjs.json` exists; `@trialkit/vitest` and the CLI are ESM only. **Why:** Jest has only experimental ESM support, so a CommonJS Jest project needs CommonJS dependencies. [`scripts/install-test.mjs`](../scripts/install-test.mjs) checks each TypeScript resolution mode. Both builds can load in one process, so classification uses value signals and run state belongs to a run.

### Runtimes and state

Runtime-neutral packages (`core`, `scorers`, `judge`, `replay`, `report-mlflow`, `report-otel`) use only ECMAScript and shared web APIs (Node.js, Bun, Deno, browsers, edge workers); Node.js code lives in `src/node/` subpaths. Library packages do not read environment variables, patch globals or register tracer providers: the app passes settings and supplies its own provider. CLI entry points read the package-manager launcher variables `npm_config_user_agent` (TypeScript) and `UV` (Python).

Every package has the same Node.js floor, `>=22.23.4` ([requirements](../README.md#requirements-and-install)), in the root manifest and on the lowest CI leg. **Why:** releases below it have known security advisories. The package verifier checks that each `engines.node` equals the root floor.

### Versions and metadata

The npm packages and Python distributions release together under one version, from `0.1.0`. The core peer range accepts `0.1.x` only, so a new core minor needs a release of every package. [`verify-packages`](../scripts/verify-packages.mjs) checks the metadata.

### CI and package verification

[CONTRIBUTING.md](../CONTRIBUTING.md#checks) lists the steps of the gate, and the [workflow](../.github/workflows/check.yml) holds versions and limits. Tools have exact versions, so a release cannot change a run that nobody touched, and CI fails, not skips, when a tool is missing. Packed consumers install the adapters with strict peer checks, because `--legacy-peer-deps` proves declarations only.
The gate checks the generated init goldens, and each packed runner consumer initializes and runs its fake eval offline before comparing two distinct runs.
The Python replay SDK matrix runs in `pnpm check` through `pnpm test:replay-sdks`: real OpenAI and Anthropic sync/async clients record and replay fake upstream replies. Each lane also checks buffered stream bytes, close behavior, and header octets on its transport. The floor pins must equal the lower bounds in the public extras of `python/replay/pyproject.toml`, currently httpx2 2.12 and classic httpx 0.28.1. The current httpx2 lane tests 2.16.2. Neither SDK is a replay requirement. `pnpm sync:replay-sdks` fills uv's cache; the matrix runs offline and fails rather than skipping a missing generation or cache.

### Shared contracts and parity

Both languages implement the contracts in `spec/` instead of sharing code: change a contract in `spec/` first, then both implementations in the same commit. [The parity tool](../scripts/parity.mjs) sends generated inputs to the built TypeScript core and a Python oracle, and a difference fails with the seed and the smallest case. **Why:** a behavior that only one core has is a bug, and fixtures cannot list every case.

## 6. Core API

Members and options are in the [TypeScript](../packages/core/README.md#api-reference) and [Python](../python/core/README.md#definitions) references.

### Forms

One engine runs both forms, so policy, early stop, verdicts, filters, budgets, reporters and events cannot differ, and a reader treats a test-form run like a definition-form run. `describeEval` is the primary way to write an eval in a runner; its shape follows vitest-evals 0.17, with a plain function as the task and the output from `run`. Both forms take the trial fields at the top level.

### Test form

Core owns trials, timeouts and outcome rules. The runner owns selection, ordering and display. A thrown value follows the shared classifier, which does not depend on an assertion-error class, so it works across realms and package copies. A scorer's infrastructure error, and a `run` or `score` call that core refuses, end the trial in `error` even when the body catches them. The first `run` input fixes the case input, so a comparison pairs the case by it ([contract](../spec/test-form.md#trial-outcomes-of-the-test-form)).

### Values and validation

Each started run resolves a case ID to its registered dataset row. Replacement fields cannot change the answer key or marks under the recorded dataset hash.

The fixed-trial safeguard follows the rate evaluator across ESM and CommonJS package instances, not module-local identity.

JSONL file reporters complete each UTF-8 event line before the next event. A short byte write is not a completed line.

Usage aggregation distinguishes an absent contribution from an explicit zero-token call. Only a contributing call can make optional cost and token details unknown.

Usage pickers cannot discard asynchronous results: construction rejects async functions and invocation refuses returned awaitables as misuse.

A decided case verdict does not prove a complete trial-rate sample. A built-in trial-rate gate requires every requested counted observation; skips and exhausted retries make it partial, not a low quality score.

Partial case checks retain the covered runtime skips. Unrelated skips cannot turn deliberate selection into an incomplete run.

Completed verdicts and counts are immutable evidence. Callers and custom checks cannot rewrite a case before later checks or the summary read it.
TypeScript seals scores before returning them to a test body. Reporter policy and summary records are separate from the policy in use and the result returned to the caller.

Python keeps JSON dict and list values in results. It detaches custom-check and reporter evidence from stored results instead of relying on subclasses to prevent writes.

Scheduling work is not permission to start it later. Every task and scorer dispatch checks the effective deadline and stop state again.

Python set-check callback cancellation is a callback result, not cancellation of finalization. It still writes `CheckCompleted` and `RunCompleted` and closes each reporter.

Synchronous callback contracts reject both async declarations and returned awaitables. TypeScript observes their rejections instead of leaving a dropped promise.

Usage acceptance is one transaction across totals, source attribution and missing-detail flags. Budget counters read only accepted totals.

Validation and recording use the same materialized values. Stateful member access cannot substitute unchecked score or attachment data after validation.

Config hashes cover the checked object snapshot. TypeScript materializes hooks once and refuses a scalar root before reporters or task work start.

Text scorer boolean options reject strings and containers at creation. Valid true/false scoring behavior and recorded scorer versions are unchanged.

Policy counts must fit the finite-double range of the event format. Creation rejects an unencodable Python integer before reporters open or task work starts.

Reporter close hooks are validated at creation, not after evaluation work. An optional asynchronous close remains a valid teardown operation.

History discovery inspects file types before opening directory entries. It ignores pipes and other nonregular targets, while retaining diagnostics for broken or unreadable targets.

Directory walking shares one destination list instead of copying descendant listings or expanding them as call arguments. Final sorting and real-path deduplication remain unchanged.

The JavaScript JSONL file reporter does not require Node globals. Its UTF-8 byte-write contract also holds in Deno.

Requested measurement counts include only eligible `pass`/`fail` cases and obey the same finite-double event boundary as policy fields. Cases ending in `xfail` or `xpass` are excluded, and a check covering only them skips. Overflow is check misuse, not a partial result with invalid numeric data.

The definition and test forms share callback-entry guards. Queued bodies and scorers must recheck the deadline where user code actually starts, not only where the program was scheduled. Python checks again before awaiting returned work: it closes refused native coroutines, cancels and observes refused Tasks/Futures, and leaves other awaitables unawaited.

Config validation takes an independent, bounded snapshot before later user-data inspection. Dataset hashing cannot mutate aliased config containers between validation and recording.

Core validates before work starts or an event is written, so a typo cannot silently change an eval and a reporter never gets an invalid value ([value rules](../spec/values.md#values-in-events)). **Config is data, not state.** A run takes `config`, a JSON object that `RunStarted` records with a hash. The CLI groups, compares and gates by it. trialkit does not store configs: a team keeps its config where it already does.

### Execution and stopping

`trialTimeoutMs` has a finite default ([reference](../packages/core/README.md#running-and-options)) because adapters turn off the runner's own timeouts. A body that returns after its deadline times out, even if it blocked the timer. A reporter gets at least that default to finish, because a short trial limit says nothing about how long a file or network reporter needs.

### Spans and trajectories

Core records finished agent operations as data. It imports no OpenTelemetry and reads no global tracer, so test collection stays apart from production tracing and core keeps no dependency. Agent traces use the span list, not a new case type or package. The `toolCalls` scorer caps its lists because its search under order `any` grows with their cube. `toolPolicy` and `trajectoryJudge` treat a missing or empty span list as misuse, not as zero calls ([spans](../spec/agent-spans.md#agent-spans), [logs](../spec/trial-logs.md#trial-logs)).

### Comparability and case files

The test form stays comparable through the input that `run` gets (`CaseCompleted.inputHash`), not through a hash of a test's source code. Labels record what no hash covers: expected values, assertions, task code, prompts and models. A case source need not be a file: cases come from inline data, `readCases` or `casesFromRows`, and the YAML and TOML readers live in `@trialkit/cases`, so core keeps no parser dependency ([cases](../spec/cases.md)).

### Errors

One bounded classifier keeps unavailable infrastructure out of quality rates. An infrastructure value is an `error`: it leaves pass rates and may use `errorRetries`. Any other throw from a task, scorer, set check or test body is a quality `fail`, so a parser error on a model reply or an app `TypeError` lowers the pass rate. A 401 or a 404 is no answer of the model, so it is an `error`. Misuse is an `error` too, but not an infrastructure error. The classifier reads structural names, not `instanceof` or SDK imports, so it works across realms and package copies ([shared rule](../spec/errors.md#error-classification)).

### API differences

Both languages give a function the same name, in `camelCase` or `snake_case`. A few names exist in one language only, because of the language: Python has `call_in_thread` (JavaScript has no threads) and `whole_number` (JavaScript has one kind of number); TypeScript has `fromStream` and the AI SDK converter `spansOfAiSdk`. Both provide an OpenTelemetry span converter.

The [TypeScript](../packages/core/README.md#reading-json-lines-files) and [Python](../python/core/README.md#reading-json-lines-files) JSON Lines readers expose raw `ReadEvent` envelopes, not the types used by live reporters. Narrow the payload before using it: even a complete run only guarantees a terminal tag, not a valid summary.

| Topic                       | TypeScript                                                                               | Python                                                                                                                                                |
| --------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Score verdict               | `pass`                                                                                   | `passed`                                                                                                                                              |
| Misuse and infrastructure   | `misuseError`, `infrastructureError`                                                     | `misuse`, `InfrastructureError`                                                                                                                       |
| Events                      | `TrialkitEvent`                                                                          | `Event`; `ErrorEvent` and `ScoreEvent` are explicit types                                                                                             |
| Model port                  | `@trialkit/core`; `@trialkit/judge/anthropic` re-exports the `ModelClient` type          | `trialkit.core`, also re-exported by `trialkit.judge`                                                                                                 |
| Reporters and readers       | `jsonlSink`, `LineSink`; `readRuns` has a `check` callback                               | `jsonl_file`; no sink. `read_runs` has a `check` callback. A reporter may implement `close`, though the `Reporter` protocol declares `on_event` only. |
| Statistics and declarations | `passRates` returns the two rates                                                        | `PassRates`, `AtLeast`, `PartialChecks` and the `scorer` decorator have no TypeScript type or value twin. `dataset_hash` is Python-only.              |
| Judge typing                | `Scorer`, `Span`, `Interval`, and case-generation option types are exported by the judge | The judge re-exports `Scorer`; it does not export the generation option types or re-export `Span` and `Interval`.                                     |
| Cancellation                | `TrialContext`, `calibrate` and `generateCases` expose `signal`                          | asyncio task cancellation is authoritative; these APIs have no `signal`.                                                                              |
| Model transport retries     | The app's SDK owns retries; the adapters add none                                        | Standard-library clients retry connection errors and HTTP 408, 409, 429 and 5xx twice, subject to `x-should-retry` and the request deadline.          |
| MLflow                      | Inject a `fetch`; upload results contain arrays of objects                               | Inject a `transport`; upload results contain tuples of dataclasses.                                                                                   |

The MLflow and case-generation request deadlines use `requestTimeoutMs`; calibration bounds a trial with `trialTimeoutMs`. Python uses `request_timeout_ms` and `trial_timeout_ms`. Python MLflow accepts an integer or `None` for its request timeout, while its OpenAI client accepts a float. Add the missing parity APIs when a caller needs them.

Both MLflow clients count token lookup against the request budget. TypeScript enforces it through receipt of the complete body. Python gives its transport the remaining time as a timeout budget and awaits its result without a second timer.

## 7. Trials, outcomes and statistics

Each case runs up to `trials` counted trials, and a verdict rule turns their passes and fails into one case outcome ([reference](../packages/core/README.md#trialpolicy), [guide](guide.md#trial-policies)).

### Outcomes

Only `pass` and `fail` count in pass rates: an `error` says nothing about quality. An undecided case ends in `error` when error trials exhaust `errorRetries`, or when an abort or `finish()` keeps a wanted trial from starting. A run guard or the token budget makes it `skip` instead, unless error retries are already exhausted. A known-failure mark turns a decided `fail` into `xfail` and a decided `pass` into `xpass`, which says to remove the mark.

### Trial policy

A default pass-rate threshold of 100% for a nondeterministic task makes a red exit code mean little, so the policy is explicit.

- `earlyStop: false` gives a fixed number of trials per case, to measure pass rates and to compare versions with intervals.
- `errorRetries` retries only `error` trials (an outage, a rate limit, an unreadable judge reply). A `fail` counts toward `trials` and is never retried: another trial is what `trials` is for.
- Transport retries (429, 5xx, a reset connection) belong in the model client or the task, and core does not record them.
- A majority verdict for one case is a smoke signal, not a measurement: at a true pass rate of 70%, a majority of 3 passes in 78% of runs ([guide](guide.md#what-a-majority-verdict-tells-you)).

### When a case stops

A decided verdict stands, whatever ends the case later, except that a runner feature that core refuses ends the case in `error`. An open verdict takes its outcome and reason from the cause: the [core reference](../packages/core/README.md#when-a-case-stops) has the table, and shared scenarios pin it in both languages.

### Statistics

`wilson`, `rateDifference` (Newcombe) and `passRates` give a set check, the CLI and the MLflow reporter the same numbers ([reference](../packages/core/README.md#statistics)). `rateDifference` computes `sqrt(x*x + y*y)` itself and does not call `Math.hypot`. **Why:** `Math.hypot` and Python's `math.hypot` round differently in the last bit, and plain operations give both languages the same bits.

`passAtK` and `passHatK` estimate pass@k and pass^k from the n trials and c passes of a case, with the unbiased product forms of `1 - C(n-c, k)/C(n, k)` and `C(c, k)/C(n, k)`; a parity property pins them bit for bit. The CLI shows them only for fixed trials. **Why:** with early stop, where a case stops depends on its outcomes, so the trials that remain are a biased sample (at a true pass rate of 0.7 with 5 trials and `verdict: 'all'`, pass^3 comes out 0.454 instead of 0.343). They are not a gate: at k = `trials` the verdicts `'all'` and `{ atLeast: 1 }` already are pass^k and pass@k, and a set check gates their rates.

### Set checks

A set check turns the cases of a slice into one outcome, and it never passes or fails over a subset: a filtered, sharded or stopped run would pass on the cases that happened to run. A check that covers no case is an `error` (it is misconfigured). A covered case that did not run makes the check `skip`, or `fail` with `partialChecks: 'fail'` for a CI job that requires every check. A covered case in `error` makes it `error`, because its quality is unknown ([table](../packages/core/README.md#set-checks)). For a baseline, `notWorseThan` compares the two rates with a Newcombe interval. A threshold from the baseline's lower bound alone ignores noise in the new run.

Trial-rate checks also require every counted trial from each decided case. Missing observations make the run non-OK even when the public check reason describes a separate case that did not run.

In a runner adapter, an eval's set checks are one test, `set checks`, declared after the cases and never a hook. **Why:** some reporters copy hook output to every test of the file. The check reads the results recorded in the same process, so a check that runs too early is `skip`.

## 8. Judges

A judge is a scorer that asks a `ModelClient` ([§9](#9-model-port)) to grade an output ([TypeScript](../packages/judge/README.md), [Python](../python/judge/README.md)). An unreadable reply or a failed model call ends the trial in `error`, never in a verdict.

### Judge scorers

A judge is a core `Scorer` that takes `reason` from the reply. Rubric, classifier and text-metric judges normally make one model call. Pairwise judges make two. Decision graphs call only the selected nodes. Decision and steps judges apply a score threshold. Use deterministic scorers before model-based judges: a reference-free metric cannot see a wrong total that the context supports.
In TypeScript, a decision graph checks a late model reply's envelope and usage before propagating the abort reason. It does not read `json` after abort.

### Prompt templates

A prompt is versioned data that both languages load ([template contract](../spec/judge-templates/README.md)). A released version never changes. **Why:** a changed prompt changes verdicts, so runs that used the old text must stay comparable. Both packages ship copies of the files, and a test fails when a copy differs from `spec/`. An app's own template and prompt files (`readTemplate`, `readPrompt` of `@trialkit/judge/yaml`) go through the same YAML reader as case files. Not built: a template that matches promptfoo's llm-rubric prompt, for teams that leave promptfoo. It waits for the license question ([§14](#14-open-questions)), because a template that copies another tool's prompt keeps the source's license notice.

Every built-in metric family needs an active YAML definition. Older template and question-set pairs stay in the catalog.

### What a judge sends

A judge sends only what a picker names (`input`, `output`, `expected`, `context`), because it calls a paid model. The `context` goes in a `<context>` tag apart from the output, so the judge does not grade it. The default temperature is none. **Why:** a fixed temperature lowers the variance of verdicts, but some models reject one (the OpenAI gpt-5 models answer `temperature: 0` with HTTP 400). Set it only for a model that accepts it, and calibrate and compare with the same setting.

### Model calls and replies

A judge accepts only a reply that matches the template exactly, and it never turns a failure into a verdict. An unreadable reply and a rejected model call are infrastructure errors: the trial ends in `error`, and `errorRetries` retries it. **Why:** a lenient parser can turn an unreadable reply into a pass, and a model that is down must never lower a pass rate (core would count a plain `Error` as a `fail`). There is no cache: each trial calls the model again, so repeated trials also measure the variance of the judge, and a cache would hide it.

### Scores and comparability

A score records which judge made it (template and version, model, prompt hash, prompt source, temperature, evidence mode and settings hash), so a changed judge cannot pass as the same measurement ([what a judge records](../spec/judge-templates/README.md#what-a-judge-records)). `trialkit compare` warns when `template`, `model`, `promptHash`, `settingsHash` or `promptSource` changes.

A `metricJudge` with a `prompt` records `promptSource: 'override'`, and `template` stays the metric ([rules](../spec/metric-evidence.md#prompt-override)). **Why:** the metric still decides the evidence and the reply, so the score keeps its name and version, and the prompt hash and the source tell the text apart. The source is its own field and not part of `settingsHash`, so the settings hash of every existing history stays valid. The prompt hash covers the system prompt only, so an override also records the hash of its user text (`userTemplateHash`) in the settings: two overrides that differ in `user` alone then have another `settingsHash`. A history from before the field is `built-in`.

### Trajectory judge

The trajectory judge grades the spans that a trial recorded, not the task's output. It sends canonical JSON in record order (span names, ids and status, and selected GenAI attributes; no times) and treats the transcript as untrusted data. Missing spans are misuse: the trial ends in `error` before any model call. **Privacy:** captured messages and tool results go to the judge model, so redact before recording spans.

### Pairwise judge

`pairwiseJudge` compares a baseline and a candidate response to one request with the template `preference@1` ([contract](../spec/judge-templates/README.md#pairwise-judge)). It asks twice, with each response in the first position once, and records both answers. When they disagree the result is a tie, and `data.orderConsistent` says so. **Why:** judge models show position bias ([MT-Bench, §3.3](https://arxiv.org/abs/2306.05685)); asking in both orders makes the disagreement visible. The owner chose a tie over a separate `inconsistent` label, so by default an order-flip tie passes and can inflate trial pass rates. Calibrate on labeled pairs before a gate trusts ties. The CLI reports a separate not-worse rate excluding recorded order flips, with case-cluster-adjusted approximate intervals.

### Case generation

`generateCases` asks a model once for new cases and returns rows; a person reviews a draft file before the cases join a dataset ([options](../packages/judge/README.md#generate-cases)). It makes one call, with no retry, batch, cache or critic, and it drops a candidate that repeats an existing case. **Why:** a refill loop hides how much the model repeats, and a retry spends money again. One invalid candidate rejects the whole reply. **Why:** a repaired reply would put text in a dataset that nobody wrote. Each row has the tag `generated` and metadata that record its origin, not its approval, and `writeCases` never overwrites a file. A generated reference is not ground truth. Not built: evolutions, critic loops, embeddings or chunking, PDF parsing, conversation simulation, red-team inputs and hosted datasets.

### Metric recipes

The grounding, output-quality, agent-process and conversation metrics are version 1 `Metric` constants of `@trialkit/judge/metrics` for `metricJudge` ([reference](../packages/judge/README.md#metric-judges), [contract](../spec/judge-templates/README.md#metric-templates)). Each selects one independent semantic rule, not a composite quality score, and none is enabled by default. The caller bounds the evidence, and trialkit never trims, deduplicates or renumbers it. Each assistant decision gets its own verdict from its own prefix, so do not average them.

Behavior classifiers separate what the response did from whether that behavior was right for a case. `expectedLabels` (`expected_labels` in Python) selects acceptable labels from each case's expected value; `passRule: required` makes refusal and escalation refuse creation without it or a static `passLabel`. **Why:** a refusal can be correct for one request and wrong for another. Abstention does the same: `abstained` and `answered` both score 1, and the case says which one passes. The model sees no per-case target label, the label score stays unchanged, and the settings hash records the pass source rather than the selected labels, so calibration compares one judge across cases. Scope adherence reuses topic adherence: the verdict catches over-deflection as well as out-of-scope answers.

### Calibration

Calibration measures judge agreement with human labels. Agreement alone can favor an always-pass judge, so the report also includes kappa. Its interval maps the agreement interval with observed label shares held fixed. The [calibration contract](../spec/calibration.md#calibration-report) records the formula and simulation results. Calibration excludes calls that gave no verdict and rejects mixed judge identities. Repeats hold outputs fixed to distinguish judge variance from task variance. Use the [calibration procedure](guide.md#calibrate-before-you-trust-a-judge) before trusting a judge in a gate.

Decision calibration requires string question hashes and reply models. A null question hash is an invalid record, not text-judge identity.
Text-model DAG paths share an identity. Decision DAG paths share one only when their visited decision-node and reply-model pairs match.
DAG nodes that stop before a call propagate cancellation rather than reporting a failed model call.

## 9. Model port

`ModelClient` is the small port between judges and a model provider: an `id` (`<provider>:<model>`, recorded in every judge score), `generate(request, signal?)`, and `fromFunction` for any other client or a test fake ([reference](../packages/core/README.md#model-port)). The port carries text only: a message `content` is a string, so a judge cannot inspect pixels or audio, and media support would need a media-aware port first. Only judges and model-based scorers use the port. The task calls the app's own client, so the eval tests the app's real call path.

`DecisionClient` is a separate provider-neutral port for bounded probability answers. `decisionJudge` scores one request with TypeSafe Jev or OpenAI Decisions, and records the questions and model identity for calibration. Built-in metrics have versioned decision question sets ([contract](../spec/decisions.md#built-in-metric-questions)). A hybrid extract-then-decide mode is not offered: text-metric templates ask for a verdict in one call, not an extract/decide pipeline.

OpenAI decision score indexes use JSON numeric values, not their spelling: `1.0` and `1` select the same level in both languages.
HTTP envelopes must be JSON in both languages; non-JSON constants cannot become scores, even when the field is unused.

- `openaiModel`, `anthropicModel` and `aiSdkModel` are subpaths of `@trialkit/judge`, not packages. OpenAI and Anthropic use structural clients; Anthropic has an optional SDK peer from 0.91.1 and for 1.x. None adds retries or streaming; the SDK owns transport retries. A judge wraps an SDK error, so the trial ends in `error`.
- Python bounds each HTTP attempt by the remaining request deadline, including app-owned byte transports.
- Decision clients accept a complete HTTP error body through 64 KiB, inclusive, and discard provider details above that limit. Error parsing retains no more than that bound.
- SDK-free decision clients own two transient retries and one configurable 120-second request deadline in both languages. Body reads and retry delays share that deadline. Only transport-native connection failures permit transport-error retries, without a cross-realm, subclass or constructor-name fallback in TypeScript. Other injected transport exceptions fail once and keep the original cause, including when error inspection throws.
- OpenAI defaults to Chat Completions. `api: 'responses'` needs `openai` 4.87.0 and always sends `store: false`: Responses otherwise stores replies by default. Anthropic Messages uses native strict JSON output and joins leading system messages. The port maps cached and reasoning tokens as stated in [model clients](../spec/model-clients.md).
- Each client rejects a cut, refused, filtered, failed or empty reply as infrastructure, even when it contains partial text. **Why:** a model-based scorer must not treat half an answer as an answer.
- Model replies preserve absent token counts as unknown (`None` in Python), not measured zero. Trial and run totals still zero-fill missing input and output counts.
- Databricks Unity Gateway needs no package. It is OpenAI-compatible, so `openaiModel` reaches it with an `openai` client whose `baseURL` is the gateway ([setup](../packages/judge/README.md#databricks-unity-gateway)). The app gives the token to the client, and the adapter reads no `DATABRICKS_TOKEN`. CI runs this path against a fake `fetch`; a person checks a live workspace before a release.
- Python's OpenAI and Anthropic clients live in `trialkit-judge` and use the standard library. They retry connection errors and transient HTTP errors twice, subject to the server's retry hint and the request deadline ([transport rules](../python/judge/README.md#model-clients)). Both languages reject Anthropic temperature settings before a request ([model-client contract](../spec/model-clients.md)).
- Not built: media inputs, streaming, batches, provider reasoning settings, and one `trialkit-model-*` distribution for each provider.

## 10. Runner adapters

Core owns trials, verdicts and records; each adapter maps runner selection, results and lifecycle to core. The references are [Vitest](../packages/vitest/README.md#the-tests), [Jest](../packages/jest/README.md), [node:test](../packages/node-test/README.md), [pytest](../python/pytest/README.md#the-test-form-describe_eval) and the [adapter contract](../packages/core/README.md#runner-adapters).

### Forms and adapter boundary

- `describeEval` supplies its own `it`, and core runs the body once for each trial. **Why:** a runner calls a test body once, and its retries cannot express `majority` or `atLeast` verdicts while keeping infrastructure errors apart from quality failures. The supplied `it` also works across Vitest 4 and 5 without a runner-specific harness.
- JavaScript `it.for` uses the full expanded name as case identity. String fields keep their text; other fields use the event writer's ordered JSON, not diagnostic text. Pytest uses its native parameter IDs.
- Vitest 4 and 5 share one adapter that uses the public `vitest` entry and detects a feature instead of comparing version strings.
- pytest uses the top-level `pytest_trialkit` plugin. **Why:** in a plugin inside the `trialkit` namespace package, pytest strips `trialkit/` and tries to rewrite the real `pytest` module, so non-editable installs warned on every run.
- JavaScript runners give the adapter the collecting file. The adapter checks suite identity when it enumerates the tests, not from a diagnostic stack. A runner without files uses one shared scope owned by its adapter. The dual-mode adapters use one implementation when loaded by `import` and `require`.
- The Python test form captures config and its matching hash, and labels, at suite registration. Fresh sessions reuse that identity and the checked cases.
- Python test-form registration and run start both check the clocks. Unreadable case metadata fails collection of its eval. Pytest runs no tests after a collection error by default; use `--continue-on-collection-errors` to run unrelated tests. An explicit `pytest.exit()` still stops the session.

### Selection and ordering

- A case that runs after `set checks` fails with an order error, so random test order is not supported in Jest and node:test. Vitest pins the order with `shuffle: false`, and pytest moves `set checks` after the last selected case.
- Runner selection (`it.only`, `it.skip`, name filters, deselection) can make a check partial, and `partialChecks` chooses `skip` or `fail`. A `skip` mark excludes a case from checks on purpose; a runtime skip or a core `filter` does not.

### Trial features and matchers

Runner features must not change a trial's verdict or stop its only deadline.

- A failed `expect.soft` does not throw, assertion counts span all trials, and snapshots change with the number of trials, so the adapters refuse them and the case ends in `error`. Use ordinary assertions and trialkit's `xfail` mark.
- Fake timers can stop the trial timeout, the only deadline left once adapters turn off the runner's. A detected modern fake timer ends the case in `error`. Detection is not reliable for every fake (Jest legacy timers, a clock hidden on every method, node:test mock timers), so do not use fake timers in evals.
- `score` is the primary scorer API. Vitest and Jest also offer the opt-in `toPass` matcher: the app registers it, and trialkit patches no `expect`. The runner consumes a discarded matcher promise, so core cannot detect it: always await `toPass`, or use `score`.

### Outcomes and closing

The adapters preserve core outcomes and show each case's trial counts in the runner's output. A closing hook aborts a trial that still runs (a test that the runner abandoned), finishes each started run and fails the suite when no test can report an incomplete result: a reporter error, a stopped run, a partial check, cases without a verdict. The Python adapter does this in a session hook, as a section of the terminal summary and exit status 1; no test fails for it. The [contract fixtures](../fixtures/contract/expected.mjs) run against each runner version, with a capability table for the points where runners differ, so every other result stays shared.

The node:test adapter throws duplicate declarations before case selection. In CI, use default process isolation and no name or skip filters to keep `set checks` selected. See the [node:test README](../packages/node-test/README.md) for native suite-failure exit behavior by Node.js release.

An `xpass` passes its runner test with a warning to remove the mark. It is not a recorded failure and cannot explain exit code 1 from a test-file runner in Studio.

## 11. Events, results and backends

JSON Lines is the canonical history; reporters and backends derive other views from it, and reports and comparisons need no backend.

### Event stream

Every event has `type`, `schemaVersion`, `runId` and an ISO 8601 `time`. The [event schema](../spec/schemas/events.schema.json) lists every field and the order of events in a run.

| Event             | Marks                                                                     |
| ----------------- | ------------------------------------------------------------------------- |
| `RunStarted`      | The eval, dataset, policy, labels and optional config                     |
| `CaseStarted`     | A case begins                                                             |
| `TrialStarted`    | A trial begins                                                            |
| `TrialCompleted`  | A trial's outcome, scores, usage, error, optional `errorClass`, and spans |
| `AttachmentAdded` | A value that a trial attached: the `run` call, logs                       |
| `CaseCompleted`   | A case's outcome, counts, reason and input hash                           |
| `CheckCompleted`  | A set check's outcome, reason and optional `errorClass`                   |
| `RunCompleted`    | The summary, with the first `stoppedBy` cause                             |

Schema version 1 covers additive fields: bump it for a breaking change, not for an added optional field, and readers ignore unknown fields. Event times come from a monotonic clock anchored at one wall-time origin, so changing the calendar clock cannot reorder events.

An error records its classification as `infrastructure` or `misuse` before serialization drops
brands and status fields. Old histories without the optional class remain unclassified.
Comparisons keep quality regressions, errors, coverage and cost separate, so an outage cannot
be reported as a quality regression.

### Reporters and JSON Lines

A reporter gets events in order. The run does not wait for it. In TypeScript, reporters share the event-loop thread with trials, so a synchronous `onEvent` that blocks it delays trials while their time limits keep running. In Python, synchronous reporter methods run in daemon worker threads; async methods run on the event loop and must not block it. A reporter that throws gets no more events and adds at most one error to `RunResult.reporterErrors` (`reporter_errors` in Python); it never changes an outcome, so check the reporter errors as well as `summary.ok`. Each run writes its own file, created exclusively, so concurrent runs and pytest-xdist workers never share one. JSON Lines is the complete record; the other reporters carry less.

TypeScript passes a run-scoped delivery signal to `onEvent`; a drain timeout aborts it. MLflow stops ordinary requests for that run without closing other runs that share the reporter.

### Reading histories

The TypeScript and Python readers apply the same file and event rules, so the TypeScript CLI reads a file that Python wrote ([TypeScript](../packages/core/README.md#reading-json-lines-files), [Python](../python/core/README.md#reading-json-lines-files), [shared corpus](../spec/run-files.md#the-corpus-of-odd-files)). Each consumer decides what a problem means: reports and comparisons warn and continue, and the MLflow uploader skips a whole file that has an invalid event line, because a run could miss that line.

MLflow upload also checks mapped field types and reconciles summary counts with distinct case and check completions before creating a remote run. It skips inconsistent runs rather than publishing counts and rates from different evidence.

### Reports and history

A dataset hash or trial-policy change marks a run as not comparable to the previous completed run in its series, so use the same `trials` and `earlyStop: false` for comparable rates. A report never invents evidence: missing evidence says not recorded, and a trial without completion keeps its logs and gets no verdict ([CLI reference](../packages/cli/README.md#report)).

Reports construct table rows as needed for their output limits, without formatting every omitted row.

### Comparing runs

Comparison pairs runs and cases by identity before it computes changes ([reference](../packages/cli/README.md#compare)).

- A series is an eval plus the selected label, `config` hash or `config.<path>` values, by default `model`. `compare` pairs the latest completed base run with the newest head run. Base attempts with no completed run and an incomplete newest head fail the gate for coverage. **Why:** a matrix eval (one run per model) compared by eval name alone paired different models, and incomplete preparation must not hide behind another successful run.
- A case is left out only when both runs have an input hash for it and the hashes differ, so the first comparison after an upgrade, and a case that did not start, still count for the gate.
- Rates count only cases that passed or failed on both sides. **Why:** rates over different case sets make a new hard case look like a regression.

### Regression gate

The [regression rule](../packages/cli/README.md#the-regression-rule) owns the gate conditions and exceptions. Tag cases that must keep passing. Ordinary flips remain evidence rather than an automatic veto: nondeterministic output can flip without a code change.

The rate estimate gives each unique case equal weight. Repeated deterministic trials do not create new independent cases. The [rate contract](../spec/usage-and-rates.md#paired-case-change) defines the paired interval and its limits.
Per-tag comparisons use the intersection of each case's tags, in base-case order.

The CLI also bounds pass@k product work before it computes each eligible case. Over-budget
requests exit without a report or verdict.

Coverage is independent of measured quality. A comparison over a small retained subset must not hide lost evidence. Dataset-change acceptance therefore remains explicit and visible in the report.

Comparison error evidence and errored flip records use the same bounded, path-redacted messages
in every format. URL host boundaries use the same Unicode whitespace rule in both languages.
Quality-failure reasons stay unchanged.

### JUnit and OpenTelemetry

These reporters map the same events to CI test reports and traces ([JUnit](../packages/report-junit/README.md#output), [OpenTelemetry](../packages/report-otel/README.md#spans)). The OpenTelemetry reporter uses the app's tracer and never registers a provider. Datadog can consume these traces and CI can consume JUnit, so separate Datadog and Allure reporters are not built, and neither are Braintrust and LangSmith uploaders or one `trialkit-report-*` distribution for each other backend.

JUnit set checks use classname `<eval> [set checks]`. Cases keep `<eval>`, so an arbitrary case id cannot overwrite a check with the same display name.

JUnit testcase identities encode XML-forbidden characters and reserve literal escape spellings instead of stripping them. Diagnostic escaping stays unchanged, so distinct case ids cannot merge in CI.

JUnit writes and closes a same-directory draft before publishing it through a no-replace hard link. Failed writes leave no partial final XML; an existing file or concurrent winner stays unchanged.

JUnit projects each case and set check to its testcase as soon as it completes. It keeps the bounded per-trial log excerpt, not raw logs, trial records or check data.

OpenTelemetry accepts RFC 3339 lowercase `t` and `z` and numeric timezone offsets. Event timestamps truncate to milliseconds; recorded relative offsets keep nanosecond precision.

Both OpenTelemetry reporters repair display text before calling the tracer without changing the recorded events. Keys preserve Unicode scalar identity: Python joins valid native pairs and rejects visible aliases. Scorer keys are checked before applying trial-completion attributes. Omitted and null token measurements do not produce attributes. See the [OpenTelemetry export contract](../spec/reporters.md#opentelemetry-export).

OpenTelemetry exports are subject to the app's SDK limits. Defaults retain only 128 events and 128 span attributes, so accepted logs, checks, scores or labels can be dropped without a reporter error. Configure limits for 1000 trial logs and the app's checks and attributes ([TypeScript](../packages/report-otel/README.md#sdk-limits), [Python](../python/report-otel/README.md#sdk-limits)). The app owns provider flushing; the reporter does not bypass limits.

### MLflow

The live reporter and the uploader use one mapping for open-source MLflow and Databricks ([TypeScript](../packages/report-mlflow/README.md), [Python](../python/report-mlflow/README.md)). Both languages call the REST API without an MLflow SDK or a global tracer provider. The app provides the server, authentication and experiment, and the reporter does not retry (`fetch` and `transport` are hooks for retries or a proxy). The reporter sanitizes user-derived keys to MLflow's limits. **Why:** MLflow rejects a bad key, and one bad key fails a whole batch. Uploading a file twice creates two runs ([§14](#14-open-questions)). Not built: config contents, trial metrics, a run artifact, expected-value assessments, Unity Catalog trace assessments and prompts.

MLflow label and judge dimensions use name-derived SHA-256 suffixes when sanitization or shortening is needed, and reserve that suffix spelling. Their keys stay stable when observation order or sibling names change. Stored sanitized or shortened keys change from the previous first-writer allocation.

JUnit label properties and MLflow run-label tags share JavaScript property order across languages: array-index keys sort numerically before other keys in insertion order.

MLflow trial rates describe observed trials. Under multi-trial early stopping, start tags mark sampling as adaptive and explicitly mark all trial Wilson bounds inappropriate for inference. This does not change case metrics or turn an adaptively weighted trial fraction into an equally sampled rate.

Both clients redact the request token in plain text, decoded JSON strings and percent-encoded forms before displaying an error. Transport errors retain only the redacted diagnostic, not the original cause chain.

Abandoning MLflow delivery leaves a request in flight until it settles or reaches its own deadline. The reporter does not start another ordinary request.

Python bounds the caller's wait for each request, including executor queue time, without cancelling underlying work. The default transport uses socket timeouts and rejects early EOF with a known remaining response length. A valid JSON prefix is not a complete acknowledgement.

MLflow assessment times use protobuf JSON's uppercase separators and nanosecond precision. The mapper keeps the original timezone offset and drops extra fractional digits without rounding.

An omitted or `undefined` TypeScript MLflow token, or `None` in Python, allows anonymous requests. Returning no token from a callback is a validation error. See the [MLflow connection contract](../spec/mlflow.md#connection-and-cancellation).

MLflow host validation rejects query and fragment delimiters even when their components are empty. Encoded delimiters remain valid proxy-path characters.

Prompt loading uses strict JSON in both languages and refuses templates that cannot fit canonical run config. Invalid HTTP JSON is infrastructure; a template that cannot be parsed or recorded is a prompt error.

Prompt responses must match an explicit requested version and any returned name must match the requested prompt. A mismatch is infrastructure, so the loader never returns content with a misleading immutable provenance URI.

MLflow creation and log batches stay within the 1,000,000-byte encoded request limit, including their envelopes. Creation keeps the tag prefix that fits, up to 100 tags; remaining tags go with initial params through bounded log batches. The split enforces entry counts, serializes each entry once and preserves each kind's order in one forward pass.

MLflow uploads reconcile each case's pass/fail/error counts with its observed trial completions before any request, and require a case start unless skipped before starting. Skipped trials can lack completion events; they never supply fabricated votes.

The upload validator checks JSONL structure, not verdict policies: trial events cannot follow their case completion, completed trial numbers are unique within a case, and pass/fail cases need at least one counted trial verdict. Omitted and null usage is unreported, not zero or an invalid count.

MLflow abandonment attempts one short `FAILED` update for a known run that has not acknowledged `FINISHED`. It uses the configured token provider and warns with the MLflow run ID if cleanup does not complete. See the [MLflow cancellation contract](../spec/mlflow.md#connection-and-cancellation).

## 12. Guidance: unit tests, component evals and black-box evals

The [guide](guide.md) has the practice with code, and [migrating.md](migrating.md) the move from other tools. Evals import the production code, so the runner's change selection finds them: a test-only route, or a debug field in a production response, to reach a step is wrong, so import the step. A task throws only for infrastructure problems: a wrong answer is a failed assertion (test form) or a return value that a scorer fails (definition form).

## 13. Testing the library

No library or CI test calls a model or another paid API, and live checks are a release task. [CONTRIBUTING.md](../CONTRIBUTING.md#checks) lists the gate, and its [test layers](../CONTRIBUTING.md#test-layers) map each layer to its files. The TypeScript blocks of the READMEs and docs compile against the built packages ([`scripts/check-doc-code.mjs`](../scripts/check-doc-code.mjs)), and the Python blocks pass `mypy --strict` against the local packages ([`scripts/check-doc-code-python.mjs`](../scripts/check-doc-code-python.mjs)). **Why:** a README snippet that nobody compiled kept a type error (`unknown` is not `string` for the `prompt` option) while its behavior was right.

### Exhaustive and generated tests

Property tests pin properties of trial verdicts and comparisons, not selected examples: early stop gives the full-run verdict, an error never becomes a pass or a fail, and independent runs with identical results and distinct run ids have no result differences. A stopped or partial run still regresses ([comparison properties](../packages/cli/test/properties.test.ts), [fast-check](../packages/core/test/properties.test.ts), [Hypothesis](../python/core/tests/test_properties.py)). Exhaustive tests run every pass and fail sequence up to five trials.

### Shared language contracts

Pin a behavior that both languages share in a [scenario](../spec/scenarios.md#scenario-files), or in a test in each language when the harness cannot script it (a throwing filter). The first run of [generated parity](../scripts/parity.mjs) found null marks, oversized integers, folder links and filename order differences, and each became a shared fixture. Fake models exercise every label, disagreement and unreadable reply, so fake agreement proves plumbing, not judge accuracy ([recipe reviews](../spec/calibration.md#metric-recipe-calibration)).

### Release checks

Live checks cover integrations that fakes and recordings cannot prove. Before a release, a person checks the rubric judge through OpenAI and Databricks Unity Gateway; both TypeScript and Python MLflow reporters and uploaders against open-source MLflow and Databricks; the Python judge and model client against a real model; and support-triage on real models and a real environment.

## 14. Open questions

- The npm scope `@trialkit`: register the org before the first publish.
- MLflow evaluation datasets (Unity Catalog tables on Databricks) as a case source: in `report-mlflow`, or a separate `dataset-mlflow` package?
- Idempotent MLflow upload: `uploadJsonl` does not check whether MLflow already has a run, so a file that you send twice makes two runs. The tag `trialkit.run_id` would let the uploader find and skip a run, at one `runs/search` request for each run and with the permission to search. Always, behind an option, or never?
- Python runner adapters after pytest: none, or unittest?
- The license terms for templates that copy another tool's prompt.
- `run` records the output of every task call, so a history in a Git branch grows with it. Should a reporter leave out the outputs of trials that passed?

## 15. Studio (alpha, parked)

The studio is a local page for the inner loop: edit the config or the cases, run a few trials, compare with the saved config, and save a candidate. It is what hosted eval platforms sell, without the platform: the app keeps the config and the cases, and trialkit stores nothing. Status: alpha, parked. It gets no new features until its use is clear, and it may change or be removed. It has no shared server, sign-in, run history beyond its files, CI mode or promotion: the test runner and `trialkit compare` stay the gate. The [package README](../packages/studio/README.md) holds the contract, and [`examples/config-from-db`](../examples/config-from-db) shows a studio file.

### Contract

A studio file connects functions that an app already has: `eval(config)` builds the eval for one config, `config.load` and `config.save` read and write it, and optional `cases.load` and `cases.save` do the same for cases. **Why functions, not paths:** the data stays where the app keeps it, so the studio does not become a second store. `save` writes a candidate, not production, and promotion stays with the existing gate, `trialkit compare` in CI or a promotion script.

Save covers the current version of each changed or new row, not every row in the editor. A completed subset run can assess config changes, but cannot authorize untested row edits; explicit deletions need no trial.

### Runtime

A small server renders the page, and each action runs the user's code in a fresh child process. **Why:** a code edit applies to the next action, and a crash or a hang in user code cannot stop the server. The [protocol](../spec/studio-protocol.md#studio-protocol) between the server and the child is JSON Lines, and it is in `spec/` before the code.

### Comparing with the saved config

"Run and compare" runs your changes and the saved config on the same rows and compares exactly those two runs with `compareRuns` ([conditions for a reused saved run](../packages/studio/README.md#run-and-compare)). It claims only what they support: edited cases are comparable, because both sides ran the same rows, while a selection, or rows that differ from the loaded ones, give flips and rates but no verdict. If the saved side fails, stops, has an `error` case or reports another eval name, there is no comparison, and the page never falls back to another run.

Saved-run reuse also requires the saved config's current labels, so a changed model, task or prompt revision cannot reuse an older baseline.

### Test files

A studio over a `describeEval` file runs the runner on the whole file and selects cases by id, not by name. **Why:** runners join test names differently (Vitest 4 with a space, Vitest 5 with `>`, Jest with a space and case-insensitively), so the studio builds no `-t` patterns. The child writes the draft into a folder that the server creates and removes, also after a forced stop, and gives the runner its path in `TRIALKIT_STUDIO_DRAFT`. The test file reads it with `studioDraft`. This is the one place where a trialkit package sets an environment variable, and only for a process that it starts.

Read-only test-file discovery keeps the observed first-input hash, including absent input, separately from the attachment shown in the editor. Editable rows still require the hash of their supplied input.

### The page

One screen in two columns, rendered by the server as HTML fragments that htmx swaps in. **Why htmx:** the server renders the page, so the logic stays in tested TypeScript and the page has no state to keep in sync. **Why polling:** it needs no second vendored file, no resume logic and no proxy settings.

Editor posts carry the format of JSON controls. Parsing does not change when a draft changes a value's type while its control stays mounted.
Case-id controls preserve accepted line breaks and retain original CRLF on an unchanged textarea post.
Case rows with null optional fields match rows without those fields, so they do not block Save after a config-only change.
The Trials panel ends pending displays on case completion or a terminal run, without creating a scored trial for a skip.
The estimate bounds attempts if the selected cases run with the loaded saved settings. The draft resolves its own policy, so the page gives no combined bound. Trial attempts do not count provider calls.

### Security

The server is reachable only from the local machine, and only the page that it served can use it: it binds to `127.0.0.1`, checks `Host`, and needs a random token on every request except static files and one-use report links. There is no cookie, because a cookie on `127.0.0.1` is shared across ports. Model output is untrusted and escapes through one tested helper. A shared, multi-user server is not in this design: it needs sign-in, per-user drafts and a run lock, which belong to a platform, so each person runs their own studio and forwards the port. **Why:** [Vitest's API server had a critical advisory](https://github.com/advisories/GHSA-9crc-q9x8-hgqq) for remote code execution from a malicious web page while the server was listening. The studio must not repeat that.
