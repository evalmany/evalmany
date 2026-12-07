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
- **Coverage separate from quality:** A filtered core run can pass when at least one case has a verdict and no case or set check ends in `fail` or `error`. A run stop or a set check made partial by a runtime skip or missing counted trials still prevents a pass. The [comparison gate](../spec/cli.md#comparison-gate) rejects a head with fewer case records than its plan and checks baseline verdict coverage separately.
- **An offline record:** one JSON Lines format for TypeScript and Python, which a CLI turns into trends with intervals and into pull request gates.

## 2. Prior art

trialkit keeps ideas from other tools and avoids their couplings; the [comparison](https://lzehrung.github.io/trialkit/comparison/) holds the facts about each tool. Measurements that cannot be independently reproduced stay out of public copy.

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
- Case generation pipelines beyond one reviewed draft (evolutions, critic loops, embeddings, chunking, PDF parsing and multi-turn goldens).
- Choosing which evals to run for a change: the runner does that, and evals import the production code so that its change selection finds them.

## 4. Concepts

In the **test form** (`describeEval`, or `describe_eval` in pytest), one runner test is one case, and its body runs once for each **trial**. The **definition form** is an `EvalDefinition`, for `runEval` and `evalSuite`. The **trial policy** is `trials`, `verdict`, `earlyStop` and `errorRetries`.

## 5. Architecture

### Package layout

Each integration covers one technology and all of its supported majors. Every other package takes core as a peer (Python: a bounded requirement).

| Package                 | Role                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| @trialkit/core          | Engine, model port; `/node` (files, JUnit), `/util`, `/adapter`, `/ai-sdk`, `/otel`, `/testing`  |
| @trialkit/scorers       | Deterministic, tool, schema, and local audio scorers                                             |
| @trialkit/judge         | Judges, templates, vision, embeddings, calibration; optional peers: SDKs and `cases`             |
| @trialkit/vitest        | Vitest adapter                                                                                   |
| @trialkit/jest          | Jest adapter                                                                                     |
| @trialkit/node-test     | `node:test` adapter                                                                              |
| @trialkit/replay        | Record and replay HTTP                                                                           |
| @trialkit/cases         | YAML and TOML case readers; `/write` drafts case files; `/traces` projects trace exports         |
| @trialkit/report-otel   | OpenTelemetry reporter                                                                           |
| @trialkit/report-mlflow | MLflow reporter and uploader                                                                     |
| trialkit                | CLI: `report`, `compare`, `init`, `cases from-traces`                                            |
| @trialkit/studio        | The local page of [§15](#15-studio-alpha-parked); unpublished                                    |
| trialkit-core           | Python engine, readers, and reporters (including `junit_file`)                                   |
| trialkit (Python)       | Python CLI: init, Markdown/JSON reports, and comparisons                                         |
| trialkit-scorers        | Python deterministic, tool, schema, and local audio scorers                                      |
| trialkit-cases          | Python case files, drafts, and trace-to-case projection                                          |
| trialkit-judge          | Python judges, calibration, OpenAI/Anthropic/decision clients, and case drafts; opt `yaml` extra |
| trialkit-replay         | Python HTTP record and replay: httpx2, classic httpx, and the model-client byte protocol         |
| pytest-trialkit         | pytest plugin                                                                                    |
| trialkit-report-mlflow  | Python MLflow reporter                                                                           |
| trialkit-report-otel    | Python OpenTelemetry reporter                                                                    |

### Dependency policy

- TypeScript packages have no runtime, optional or bundled dependencies: SDKs, test frameworks and other integrations are peers. Python has no peers: a requirement or an extra names a trialkit distribution or its integration, with bounds. **Why:** peer-only integrations avoid a second copy of an app's technology.
- Peer ranges are bounded and start at a supported release without a known security advisory. Tests cover the floor and current version so a developer can upgrade without adopting a second SDK.
- An adapter imports no other adapter and re-exports no peer, except a core type that its API returns (scorers and judge export `Scorer`). **Why:** pnpm links core only into the package that lists it, so an app emits declarations for a returned core type only through that package.
- `@trialkit/judge/yaml` reads template files and prompt files through `readYamlMapping` of `@trialkit/cases`, an optional peer of judge (Python: `trialkit-judge[yaml]`). Python's `trialkit-replay[judge]` uses the public `trialkit.judge.http` byte protocol. **Why:** YAML rules and model HTTP policy each stay in one owner; replay only records or returns bytes.
- Packages ship no native modules, binaries, install scripts, HTTP server, bundler or TypeScript loader. The one exception is `@trialkit/studio`, an unpublished development tool that no other package imports.

### Package format and resolution

ESM is built for every TypeScript package. The Vitest adapter, CLI and Studio root are ESM only; the Studio draft subpath also supports CommonJS. CommonJS entries let Jest projects load trialkit without experimental ESM support. The [packed consumer checks](../CONTRIBUTING.md#test-layers) exercise this boundary.

### Runtimes and state

Runtime-neutral packages (`core`, `scorers`, `judge`, `replay`, `report-mlflow`, `report-otel`) use only ECMAScript and shared web APIs (Node.js, Bun, Deno, browsers, edge workers); Node.js code lives in `src/node/` subpaths. Library packages do not read environment variables, patch globals or register tracer providers: the app passes settings and supplies its own provider. CLI entry points read the package-manager launcher variables `npm_config_user_agent` (TypeScript) and `UV` (Python).

Every package has the same Node.js floor, `>=22.23.4` ([requirements](../README.md#requirements-and-install)), in the root manifest and on the lowest CI leg. **Why:** releases below it have known security advisories. The package verifier checks that each `engines.node` equals the root floor.

### Versions and metadata

The npm packages and Python distributions release together under one version, from `0.1.0`. The core peer range accepts `0.1.x` only, so a new core minor needs a release of every package. [`verify-packages`](../scripts/verify-packages.mjs) checks the metadata.

### CI and package verification

The [contributor checks](../CONTRIBUTING.md#checks) verify packaging and versions. The package verifier skips a private package: `@trialkit/studio` is in development, so nothing packs or installs it. Strict packed installs matter because resolving declarations with `--legacy-peer-deps` does not prove an app can install or run the adapter. Fake transports let the gate test the app's actual SDK without a credential or paid request.

The `check` job uses one Linux runner with current runtimes for each push to `main`. It selects language checks from the changed paths. Shared or unknown paths, an empty diff, or unavailable scope information select both languages. The build, the API snapshot check, the docs check and cross-language parity run for either lane. The [pull-request eval gate](../CONTRIBUTING.md#pull-request-eval-gate) runs only if the workflow enables that trigger.

The manual `check-matrix` runs the full gate on Linux and Windows at the lowest supported and current runtimes. This keeps compatibility coverage without paying for all four jobs on each change. Use the [local merge gate](../CONTRIBUTING.md#development) before merging and the full `pnpm check` before a release.
No hosted workflow runs on macOS; the maintainer runs the local gate on Windows. See [platform coverage](../CONTRIBUTING.md#platform-coverage) for platform-specific tests.

`api/` holds one snapshot of the public API for each published package: for TypeScript, every built declaration file that the `exports` map reaches (the ESM and the CommonJS `types` targets and the files that they import), so a type-only export, a local option type and a CommonJS difference all show; for Python, the stubs that mypy's `stubgen` makes from the source of the public modules and of the modules that they re-export. Both drop comments and blank lines. `pnpm check:api` ([`api-surface`](../scripts/api-surface.mjs)) fails with a diff when a package differs from its snapshot, and `pnpm api:update` writes the snapshots. **Why:** a release promises its exports, so an export change must be a visible choice in a pull request. A path under `api/` selects both languages in the CI scope, because one check reads both.

### Shared contracts and parity

Both languages implement the contracts in `spec/` instead of sharing code: change a contract in `spec/` first, then both implementations in the same commit. [The parity tool](../scripts/parity.mjs) sends generated inputs to the built TypeScript core and a Python oracle, and a difference fails with the seed and the smallest case. **Why:** a behavior that only one core has is a bug, and fixtures cannot list every case.

## 6. Core API

Members and options are in the [TypeScript](../packages/core/README.md#api-reference) and [Python](../python/core/README.md#definitions) references.

### Forms

The test and definition forms share trial policy and the event format. The test form keeps assertions next to the app's other tests; the definition form lets a script or a runner use the same cases and scorers.

### Test form

Core owns trials and verdicts. The runner owns selection, ordering and display. The [test-form contract](../spec/test-form.md) defines the boundary so that passing a test body to a different runner does not change its trial policy.

### Values and validation

Validate before dispatch, so a bad option starts no task and an invalid value does not reach a reporter. The [validation](../spec/validation.md) and [event value](../spec/values.md#values-in-events) contracts define where the checks run.

Capture case identity and policy before dispatch. The dataset hash describes the registered rows at run start: the definition form includes input and expected values; the test form uses case IDs and marks. The hash does not freeze shared payloads. Do not mutate shared inputs or expected values during a run. The config hash describes the config snapshot the run records. **Config is data, not state:** trialkit records and compares settings, but the app applies and stores them. See [run snapshots](../spec/scenarios.md) and [hashes](../spec/hashes.md).
Validate and dispatch the same registered task, scorer list and set-check list, including when a suite starts after declaration.

Give each consumer its own recorded evidence. A custom check or reporter can inspect a result without changing what the next consumer sees. Python keeps ordinary dicts and lists instead of relying on special container subclasses. The [snapshot rules](../spec/values.md#values-in-events) define the shared contract.
Snapshot values from each member read before recording evidence. Distinct source containers must not share a snapshot, even when member reads create temporary containers.
Give each scorer the task's output without sharing a writable argument record. This does not copy nested application values.

### Execution and stopping

Core sets a finite trial limit because an adapter may turn off the runner's timeout. Check deadlines at dispatch and settlement: a queued callback cannot rely on an earlier scheduling decision, and a blocked event loop can deliver a late timer. Reporter delivery has a separate bound because finishing a file or HTTP request is not trial work. The [guard contract](../spec/scenarios.md#guards-late-work-and-late-reporters) defines cutoff and delivery order.
Python checks the terminal cancellation of a reporter callback. Self-cancellation is a reporter error; it does not stop the queue from reaching close.
Requested and look-ahead cases share a suite's concurrency limit. A full window queues the request; it cannot skip it. In TypeScript, a queued request blocked by a cutoff records a skip without running its filter. Close accounts for existing cutoffs before it stops work, so it cannot erase the cause or the skip.
The close-time deadline check uses one clock reading for the whole queue.

### Spans and trajectories

Core records finished agent operations as data. It does not import OpenTelemetry or read a global tracer, so an eval can observe a trace without installing a provider or changing app tracing. Span evidence works with the existing case and scorer types. See [spans](../spec/agent-spans.md) and [trial logs](../spec/trial-logs.md).

### Comparability and case files

Compare test-form cases by recorded input identity, not a hash of test source. A code or prompt change is often the change under test. Use labels for revision information the hash does not cover. Case-file parsers live in separate packages so inline case data needs no YAML or TOML dependency. See [Hashes](../spec/hashes.md) and [Cases](../spec/cases.md).

### Errors

A bounded classifier keeps unavailable infrastructure and eval misuse out of quality rates. It reads structural signals and needs no SDK import or class identity, so it works across realms and package copies. The [error contract](../spec/errors.md) owns classification.

### API differences

Use each language's conventions: named Python arguments and cancellation through asyncio, inferred TypeScript types and abort signals. Match the shared event format rather than forcing identical in-memory result types. See the [TypeScript](../packages/core/README.md#api-reference) and [Python](../python/core/README.md#definitions) references for each API.

## 7. Trials, outcomes and statistics

Trial policies turn repeated outcomes into an explicit decision. The [guide](guide.md#trial-policies) shows how to choose one for smoke tests and for measurements.

### Outcomes

A failed trial is quality evidence. An error is neither a wrong answer nor a vote. Record trial and case outcomes separately so a recovered error remains visible without erasing a completed measurement. See [the outcome rules](../packages/core/README.md#outcomes).

### Trial policy

A default pass-rate threshold of 100% for a nondeterministic task makes a red exit code mean little, so the policy is explicit.

- Use fixed trials to compare rates. Early stop saves calls for a smoke test but makes the sample depend on its outcomes.
- Put transport retry policy in the model client or task. Core retries trial errors, not counted wrong answers. See [the retry contract](../spec/scenarios.md).
- A majority verdict is useful as a smoke signal, not a rate measurement. The [guide](guide.md#what-a-majority-verdict-tells-you) shows the independence assumption behind the example.

### When a case stops

Keep the verdict and evidence that the run actually earned. A stop can still make the run incomplete, and a hard refusal can invalidate a decided case. The [case outcome table](../packages/core/README.md#when-a-case-stops) and [usage refusal rule](../spec/usage-and-rates.md#usage-and-cost) define those cases.

### Statistics

Use one statistics contract for both languages so reports and set checks agree. Paired comparisons keep the case as the sample unit; repeated trials of one case do not add independent cases. Estimates such as pass@k do not gate a comparison. The [rates contract](../spec/usage-and-rates.md) gives the formulas and assumptions.

### Set checks

A set check needs the whole slice it measures. A shard or filter must not pass on the cases that happened to run. A baseline check uses an interval for the difference: comparing to the baseline's lower bound alone ignores noise in the new run. See [coverage and rates](../spec/usage-and-rates.md#rates).

Adapters give set checks their own test after the cases. A hook can copy one failure to every test; a separate test shows which requirement failed. The [adapter contract](../spec/test-form.md#adapter-reports) defines how missing evidence is reported.

## 8. Judges

A judge is a scorer that asks a `ModelClient` ([§9](#9-model-port)) to grade an output ([TypeScript](../packages/judge/README.md), [Python](../python/judge/README.md)). An unreadable reply or a failed model call ends the trial in `error`, never in a verdict.

### Judge scorers

Use a scorer interface for judges, so a deterministic rule and a model-based rule can score the same trial. Keep model-based measurements separate by rubric, template and model. Some judges make more than one call; their [reference](../packages/judge/README.md) states the cost implications.

### Prompt templates

Keep prompts as versioned data shared by both languages. A released template never changes because editing its text can change verdicts under the same score version. Both packages test their copies against the [template catalog](../spec/judge-templates/README.md). We do not copy another tool's template until we know its license permits it.

### What a judge sends

The app chooses what goes to an external model. Rubric judges default to the case input and task output, so add pickers and review disclosure before going live; see [the guide](guide.md#judges-for-free-text-with-a-calibration). Leave temperature unset by default because some models reject it. Use the same setting for calibration and comparison.

### Model calls and replies

Strict reply checks prevent an unreadable reply from becoming a verdict. Record failed calls as errors, not as bad answers. Keep no default response cache: repeated trials should be able to show judge variance. Use intentional [replay](guide.md#record-and-replay-model-replies) to control cost.

### Scores and comparability

Record judge identity so a changed judge cannot pass as the same measurement. A prompt override changes the text but not the metric that owns the evidence and reply shape. The [judge record](../spec/judge-templates/README.md#what-a-judge-records) and [override contract](../spec/metric-evidence.md#prompt-override) distinguish those changes.

### Trajectory judge

A trajectory judge can assess a recorded process even when the task output looks correct. It uses the same spans that a report can show, not a separate case type. Redact messages and tool data before sending them. The [trajectory contract](../spec/scorers.md#trajectory-scoring) defines the evidence.

### Pairwise judge

Ask a pairwise judge in both orders to expose [position bias](https://arxiv.org/abs/2306.05685). An order flip is a tie, not a separate verdict label. A report can show agreement separately so a position-biased judge cannot hide behind passing ties. See the [pairwise contract](../spec/judge-templates/README.md#pairwise-judge).

### Case generation

Generate one draft for a person to review. Refills hide repeats and cost money; repairing an invalid candidate would add text that nobody wrote. A generated reference is not ground truth. See the [draft contract](../spec/generated-cases.md) and [guide](guide.md#draft-cases-with-a-model).

### Metric recipes

A metric fixes one semantic rule instead of averaging unrelated qualities. The app supplies evidence and chooses when the metric applies. Behavior classifiers separate what the response did from whether it was right for the case, because a refusal can be right for one request and wrong for another. See [metric templates](../spec/judge-templates/README.md#metric-templates) and [evidence](../spec/metric-evidence.md).

### Calibration

Agreement alone can favor a judge that always passes. Report kappa too, and hold outputs fixed during repeats to separate judge variance from task variance. The [calibration contract](../spec/calibration.md#calibration-report) defines the identity and sampling rules; the [guide](guide.md#calibrate-before-you-trust-a-judge) shows how to set a bar.

## 9. Model port

`ModelClient` separates text judges from any one provider. The task uses the app's own client, so the eval exercises the production call path. See the [port reference](../packages/core/README.md#model-port). Image judges use the separate [vision port](../spec/image-metrics.md): the app supplies a vision client and ordered text and image parts. The text request and its adapters do not change. The app and provider own media transport and limits.

The separate [embedding port](../spec/model-clients.md#embeddings) returns batched vectors instead of text verdicts. The scorer compares two vectors locally and accounts for reported usage at the trial boundary.

[Local audio scorers](../spec/audio.md) consume app-selected PCM and call timing without using a model port. Their measurements are deterministic and uncalibrated. Limit changes change the scorer version; record only counts and defect locations, never samples.

`DecisionClient` is a separate provider-neutral port for bounded probability answers. `decisionJudge` scores one request with TypeSafe Jev or OpenAI Decisions, and records the questions and model identity for calibration. Built-in metrics have versioned decision question sets ([contract](../spec/decisions.md#built-in-metric-questions)). The [hybrid pilot](../spec/decisions.md#hybrid-metric-recipes) combines the ports for faithfulness and answer relevance only. It grades extracted verbatim items and checks the full answer in one decision batch. No fallback can substitute a different judge under the same identity. The hybrid score version and settings identify both stages separately from either single-port mode.

JavaScript SDK adapters leave transport retries to the SDK. SDK-free clients own the transport boundary, so the app can supply a fake or a replay without changing judge policy. Preserve known usage on refusals, but never score a partial answer. The [client contract](../spec/model-clients.md) and [decision contract](../spec/decisions.md) define request, retry and reply rules.
An unreadable decision reply is a provider error: it keeps its cause and known usage but produces no score.

## 10. Runner adapters

Core owns trials, verdicts and records; each adapter maps runner selection, results and lifecycle to core. The references are [Vitest](../packages/vitest/README.md#the-tests), [Jest](../packages/jest/README.md), [node:test](../packages/node-test/README.md), [pytest](../python/pytest/README.md#the-test-form-describe_eval) and the [adapter contract](../packages/core/README.md#runner-adapters).

### Forms and adapter boundary

- The adapter supplies the case tests, but core repeats their bodies. Runner retries cannot express a trial policy while keeping errors out of quality rates.
- Apps share trial policy through bound declaration functions, not a runner or process setting. Core applies the shared policy only to fields the declaration leaves unset.
- The runner provides the collecting file. A runner-owned scope is more reliable than a diagnostic stack; CJS and ESM loads of the same adapter must not create separate declaration scopes. See [suite registration](../spec/test-form.md).
- pytest ships the top-level `pytest_trialkit` plugin. Nesting it in the `trialkit` namespace made pytest try to rewrite the real `pytest` module.

### Selection and ordering

Keep ad hoc case selection in the runner, with a separate coverage check for a set-check slice. A name filter or shard runs less work; it does not redefine the dataset. The [sample option](../spec/sampling.md) sets the run's case plan before runner selection and records its rule for matching the base. See the [runner contract](../spec/test-form.md#real-runner-contracts).

`describeEval` is serial by default. Vitest and node:test can schedule opted-in case tests together; the adapter keeps `set checks` outside that group. `evalSuite` concurrency is different: core can start definition cases ahead of their tests.

### Trial features and matchers

Runner features must not change a trial verdict or stop its only deadline. An assertion count can cross trial boundaries, and a fake clock can hold a deadline forever. Adapters use ordinary assertions and offer optional scoring matchers without patching `expect`. Their package READMEs list which native features they refuse.

### Outcomes and closing

A test reports the case it ran. Closing handles work and evidence that a runner test could not report, so a quiet runner exit does not hide a partial eval. The [real-runner contracts](../spec/test-form.md#real-runner-contracts) check exit status and recorded results separately.

## 11. Events, results and backends

JSON Lines is the canonical history; reporters and backends derive other views from it, and reports and comparisons need no backend.

### Event stream

Every event has `type`, `schemaVersion`, `runId` and an ISO 8601 `time`. The [event schema](../spec/schemas/events.schema.json) lists every field and the order of events in a run.

| Event             | Marks                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| `RunStarted`      | The eval, full dataset, policy, labels, optional config and sample plan                                       |
| `CaseStarted`     | A case begins                                                                                                 |
| `TrialStarted`    | A trial begins                                                                                                |
| `TrialCompleted`  | A trial's outcome, scores, usage, error, optional `errorClass`, and spans                                     |
| `AttachmentAdded` | A value that a trial attached: the `run` call, logs                                                           |
| `CaseCompleted`   | Outcome, counts, reason, input hash, optional runner selector, and tags for a sampled case that did not start |
| `CheckCompleted`  | A set check's outcome, reason and optional `errorClass`                                                       |
| `RunCompleted`    | The summary, first `stoppedBy` cause and any case ids open at cutoff                                          |

Record the error class while the original exception is still available. History consumers cannot recover a brand or HTTP status from message text. The [event error contract](../spec/errors.md#recorded-error-class) and [comparison gate](../spec/cli.md#failure-categories-and-error-evidence) keep quality, infrastructure, misuse and coverage apart.

### Reporters and JSON Lines

JSON Lines stays the complete local record. A reporter runs beside the eval and cannot change its verdict; check delivery errors separately from result quality. Separate files keep concurrent runs apart. See the [delivery contract](../spec/scenarios.md#guards-late-work-and-late-reporters) and [run-file contract](../spec/run-files.md).

### Reading histories

One reader contract lets each language open the other's files. Consumers make different decisions about damaged evidence. An informational report can show valid records with warnings. A gate refuses unreadable or unusable required inputs instead of issuing a verdict from the surviving runs. MLflow upload checks a completed run before creating backend state. See [Run files](../spec/run-files.md), [gate inputs](../spec/cli.md#baseline-coverage) and [MLflow upload](../spec/mlflow.md#run-upload).

### Reports and history

Reports show the recorded history without inventing missing evidence. A trial can have logs and no verdict. Label changes in dataset and policy so readers do not mistake a new measurement for a trend. See the [CLI reference](../packages/cli/README.md#report).

### Comparing runs

Comparison pairs runs and cases by identity before it computes changes ([reference](../packages/cli/README.md#compare)).

Pair runs by eval and series so a model matrix does not compare two different models by accident. Pair cases on shared inputs so a newly added difficult case cannot lower a rate by itself. Check run and case coverage separately: incomplete preparation must not hide behind another complete series. The [comparison contract](../spec/cli.md#comparison-gate) defines the selection and gate rules.

### Regression gate

Keep quality, errors, coverage and cost as separate decisions. A comparison over a small retained subset must not hide lost evidence. Make dataset-change acceptance explicit and visible. Ordinary flips remain evidence rather than an automatic veto because nondeterministic output can flip without a code change. The [guide](guide.md#gate-a-pull-request) shows the procedure and the [gate contract](../spec/cli.md#comparison-gate) defines the verdict.

### JUnit and OpenTelemetry

JUnit and OpenTelemetry are optional views, not another source of truth. CI can read JUnit and tracing systems can read OpenTelemetry, so the core need not carry their SDKs, storage or provider state. The app configures and flushes its tracer. See the [reporter contract](../spec/reporters.md) and the [exporter setup](../packages/report-otel/README.md#sdk-limits).

The OpenTelemetry reporters reject timestamps outside OTLP's nanosecond range and recorded keys the SDK cannot retain. When an event time is invalid, each open span ends at its recorded start rather than at the exporter's wall clock. JSON Lines keeps the original event evidence.

### MLflow

Live reporting and history upload use the same mapping for open-source MLflow and Databricks. REST keeps the reporter independent of an MLflow SDK. The app supplies its connection, token and transport policy. History upload checks structure and totals before it writes: it must not publish rates derived from different evidence, but it must not recompute the original verdict. See the [MLflow contract](../spec/mlflow.md) and the [TypeScript](../packages/report-mlflow/README.md) and [Python](../python/report-mlflow/README.md) references.

Only outcome counts become count metrics. A history cannot supply a derived rate as a summary count.

Upload is not idempotent by default: a file that you send twice makes two MLflow runs. The option `skipExisting` (`skip_existing`) changes that. It sends one `runs/search` request for each run, and skips a run when its experiment already has a run with the tag `trialkit.run_id` set to that run's id. It is an option, not the default, because it costs a request for each run and needs the permission to search runs, which a token that may only create runs does not have. A failed search is an error and never a skip. See [skip existing runs](../spec/mlflow.md#skip-existing-runs).

## 12. Guidance: unit tests, component evals and black-box evals

Component evals import the production call path, so the runner can select them when code changes. They do not need test-only routes or fields. The [guide](guide.md) shows when to use a unit test, a component eval or a black-box eval.

## 13. Testing the library

Keep model calls out of tests and automatic CI; [live checks](#release-checks) answer what fake transports cannot. Compile or type-check the [selected published examples](../CONTRIBUTING.md#keeping-docs-current), because a snippet can look correct and still fail when a reader copies it. [Test layers](../CONTRIBUTING.md#test-layers) maps each boundary to its checks.

### Exhaustive and generated tests

Property tests pin properties of trial verdicts and comparisons, not selected examples: early stop gives the full-run verdict, an error never becomes a pass or a fail, and independent runs with identical results and distinct run ids have no result differences. A stopped or partial run still regresses ([comparison properties](../packages/cli/test/properties.test.ts), [fast-check](../packages/core/test/properties.test.ts), [Hypothesis](../python/core/tests/test_properties.py)). Exhaustive tests run every pass and fail sequence up to five trials.

### Shared language contracts

Pin shared cross-language behavior in a [scenario](../spec/scenarios.md#scenario-files), or in tests in both languages when the harness cannot script it (such as a throwing filter). [Generated parity](../scripts/parity.mjs) tests edge cases across both implementations. Fake models exercise every label, disagreement, and unreadable reply; fake agreement proves plumbing only, not judge accuracy ([recipe reviews](../spec/calibration.md#metric-recipe-calibration)).

### Release checks

Live checks cover integrations that fakes and recordings cannot prove. Before a release, a person checks the rubric judge through OpenAI and Databricks Unity Gateway; both TypeScript and Python MLflow reporters and uploaders against open-source MLflow and Databricks; the Python judge and model client against a real model; and support-triage on real models and a real environment.

## 14. Open questions

- The npm scope `@trialkit`: register the org before the first publish.
- MLflow evaluation datasets (Unity Catalog tables on Databricks) as a case source: in `report-mlflow`, or a separate `dataset-mlflow` package?
- Python runner adapters after pytest: none, or unittest?
- The license terms for templates that copy another tool's prompt.
- `run` records the output of every task call, so a history in a Git branch grows with it. Should a reporter leave out the outputs of trials that passed?

## 15. Studio (alpha, parked)

The studio is a local page for the inner loop: edit the config or the cases, run a few trials, compare with the saved config, and save a candidate. It is what hosted eval platforms sell, without the platform: the app keeps the config and the cases, and trialkit stores nothing. Status: unpublished (`private`), alpha, parked. It gets no new features until its use is clear, and it may change or be removed. It has no shared server, sign-in, run history beyond its files, CI mode or promotion: the test runner and `trialkit compare` stay the gate. The [package README](../packages/studio/README.md) holds the contract, and [`examples/config-from-db`](../examples/config-from-db) shows a studio file.

### Contract

Use app functions rather than file paths. The data stays in the app's store, and Studio writes a candidate, not production. Require evidence for each edited row before saving it: a passing subset does not show that an untested edit works. See the [Studio reference](../packages/studio/README.md#the-studio-file) and [save contract](../spec/studio-protocol.md).
Keep the loaded config separate from the working copy passed to discovery callbacks. The loaded snapshot also guards a save against stale writes.

### Runtime

A small server renders the page, and each action runs the user's code in a fresh child process. **Why:** a code edit applies to the next action, and a crash or a hang in user code cannot stop the server. The [protocol](../spec/studio-protocol.md#studio-protocol) between the server and the child is JSON Lines, and it is in `spec/` before the code.

### Comparing with the saved config

Compare exactly the saved and draft configs on the same rows. A completed run must record the requested config to authorize a comparison or Save. A selected subset can explain a flip but cannot decide promotion over the whole dataset. Do not substitute older data when the saved side cannot run. See [Run and compare](../packages/studio/README.md#run-and-compare).

### Test files

Run the whole test file and select by case ID. Joining names into a native filter is not portable because runners compose names differently. The app reads the draft path explicitly; libraries do not read the environment. See the [test-file recipe](../packages/studio/README.md#test-files).

### The page

One screen in two columns, rendered by the server as HTML fragments that htmx swaps in. **Why htmx:** the server renders the page, so the logic stays in tested TypeScript and the page has no state to keep in sync. **Why polling:** it needs no second vendored file, no resume logic and no proxy settings.

Preserve the browser's form intent until the controls are replaced. An editor value can change type without changing its input control. The [Studio protocol](../spec/studio-protocol.md) defines form encoding and draft identity.

### Security

Keep Studio local and authenticate requests from its own page. A shared loopback cookie would cross ports; a web page must not gain access to a listening developer tool. A multi-user service would also need sign-in, separate drafts and locking, which belong to a platform. See the [Studio security reference](../packages/studio/README.md#security).
