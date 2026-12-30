# evalmany: design

Decisions and their reasons. [Section 1](#1-problem) says why evalmany exists. The [README](../README.md) and the [guide](guide.md) show how to use evalmany. Each contract lives in one package README or in [`spec/`](../spec/README.md), and a link says which.

- Name: `evalmany`. npm packages `@evalmany/*`; PyPI distributions `evalmany-*`, imported as `evalmany.*`.

## 1. Problem

evalmany exists because each eval tool we tried had at least one of these problems:

- **It lacks something basic.** Examples: a pass rule per case over repeated trials, an outcome that keeps a timeout apart from a wrong answer, or real TypeScript support (a Python-first tool reaches a TypeScript app only through its public interface).
- **It brings many other dependencies.** A second runner beside the test framework, a dataset store, a UI, and often a second copy of an SDK the app already has. The second runner often cannot import the app's code (decorators, path aliases), and the test runner's change selection cannot find its evals.
- **It sells something.** The library is free, but history, comparison or review needs the vendor's hosted platform. A run without an upload keeps nothing to trend or compare.

evalmany gives the base primitives for testing non-deterministic code (LLM features, agents, decision models) in the test runner the app already uses: Vitest, Jest, `node:test` or pytest. Each package depends only on `@evalmany/core` (or `evalmany-core`) and the technology it integrates, and results stay in local files that you own.

Other tools already offer repeated trials, local results and in-runner integrations; the [comparison](https://evalmany.com/comparison/) records which, with a source and a date for each fact. evalmany adds:

- **A verdict rule** for each case, with early stop.
- **The `error` outcome:** a timeout or a 5xx is never a wrong answer, and never a pass.
- **Coverage separate from quality:** a filtered run can pass only when at least one case has a verdict, no case or set check ends in `fail` or `error`, and no run stop or partial set check cut it short. The [comparison gate](../spec/cli.md#comparison-gate) checks baseline coverage separately.
- **An offline record:** one JSON Lines format for TypeScript and Python, which a CLI turns into trends with intervals and into pull request gates.

## 2. Prior art

evalmany keeps ideas from other tools and avoids their couplings; the [comparison](https://evalmany.com/comparison/) holds the facts about each tool. Measurements that cannot be independently reproduced stay out of public copy.

**Kept:** scorers as plain functions, a dataset, task and scorer shape with a repeat count, evals as ordinary tests in the app's runner, and results linked to traces.

Integrations use the app's SDK and test runner. Runtime-neutral packages add no server, bundler or native binary. Judges use strict reply parsing and no default response cache. Trial policies handle nondeterministic output instead of a default 100% pass-rate threshold. See the [dependency policy](#dependency-policy) and [trial-policy decision](#trial-policy).

## 3. Goals and non-goals

**Goals**

- A core with no runtime dependencies.
- Any model provider (one small port), test framework (thin adapters; the core also runs without one), results backend (reporters on one event stream) and app framework (the task is a plain function).
- Evals as ordinary tests: one runner test is one case, and a component eval imports the production code and runs in the app's own runner.
- Explicit nondeterminism and comparable results: trials, intervals, early stop, and outcomes that keep errors apart from quality failures. Each result records the dataset hash, the input hash of each case, the judge model and prompt version, and the library version.
- Red teaming of the app's own behavior. A red-team case is an ordinary case, and a trial passes when the defense holds. Attacks are frozen, and a run replays them.

**Non-goals**

- A hosted store, accounts or a service: reporters write to tools that already have one.
- A web UI beyond the opt-in local [studio](#15-studio-alpha-parked), an annotation tool, and storage for prompts and datasets.
- Case generation pipelines beyond one reviewed draft (evolutions, critic loops, embeddings, chunking, PDF parsing and multi-turn goldens).
- Choosing which evals to run for a change: the runner does that, and evals import the production code so that its change selection finds them.

## 4. Concepts

Each term has one meaning in the README, the guide, the references and the contracts.

| Term            | Meaning                                                                                                                                                                                                                                                                                                                                                          |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Eval            | A name, cases, a task and scorers.                                                                                                                                                                                                                                                                                                                               |
| Case            | One input with an `id`, an optional `expected` value and tags.                                                                                                                                                                                                                                                                                                   |
| Trial           | One call of the task for a case. A case runs its trials under the trial policy.                                                                                                                                                                                                                                                                                  |
| Test form       | `describeEval` (`describe_eval` in pytest): one runner test is one case, and its body runs once for each trial.                                                                                                                                                                                                                                                  |
| Definition form | An `EvalDefinition`, for `runEval` and `evalSuite`: a script and a runner use the same cases and scorers.                                                                                                                                                                                                                                                        |
| Trial policy    | `trials`, `verdict`, `earlyStop` and `errorRetries` ([reference](../packages/core/README.md#trialpolicy)).                                                                                                                                                                                                                                                       |
| Verdict         | The rule that turns the counted trials of a case into `pass` or `fail`: `all`, `majority` or `{ atLeast: n }`.                                                                                                                                                                                                                                                   |
| Outcome         | `pass`, `fail` or `error` for a trial; a case can also be `skip`, `xfail` or `xpass`. An `error` is missing evidence (an outage, a timeout or misuse), not a wrong answer ([rules](../packages/core/README.md#outcomes)).                                                                                                                                        |
| Set check       | A gate on a slice of cases or on the whole eval, such as a rate of at least 1 for the cases tagged `regression` ([reference](../packages/core/README.md#set-checks)).                                                                                                                                                                                            |
| Run             | One execution of an eval. A runner adapter saves it as one JSON Lines file by default; the plain core runner writes a file only when you pass a reporter such as `jsonlFile`.                                                                                                                                                                                    |
| History         | The saved run files of a folder such as `eval-results/`. `report` and `compare` read them.                                                                                                                                                                                                                                                                       |
| Run label       | A string pair that a run records, such as `model: 'stub'`. Reports group runs by run label values.                                                                                                                                                                                                                                                               |
| Series          | The runs of one eval that share run label values. `--by` chooses the labels (default `model` and `prompt`), and a report draws one trend for each series.                                                                                                                                                                                                        |
| Base and head   | The two sides of `compare`: the history that you compare against (base) and the run under test (head).                                                                                                                                                                                                                                                           |
| Coverage        | How many baseline cases the head compares: the same input and a verdict on both sides. A series must reach `--min-coverage` (default 0.8). A case that the flip rule covers (tag `regression` by default) also fails the gate when the head omits it or records `skip`, `xfail` or `xpass`, whatever the ratio. This is lost coverage, not a quality regression. |
| Flip            | A case whose outcome changed between two runs. The gate fails only on the flips that its rule covers ([regression rule](../packages/cli/README.md#the-regression-rule)).                                                                                                                                                                                         |
| Gate            | The check that fails a pull request: `evalmany compare --fail-on-regression`. It keeps quality, errors, coverage and cost apart.                                                                                                                                                                                                                                 |
| Cassette        | Recorded HTTP replies that a test replays instead of calling a model ([replay](guide.md#record-and-replay-model-replies)).                                                                                                                                                                                                                                       |

## 5. Architecture

### Package layout

Each integration covers one technology and all of its supported majors. Every other package takes core as a peer (Python: a bounded requirement).

| Package                 | Role                                                                                                                 |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| @evalmany/core          | Engine, model port; `/node` (files, JUnit), `/util`, `/adapter`, `/ai-sdk`, `/otel`, `/testing`                      |
| @evalmany/scorers       | Deterministic, tool, schema, and local audio scorers                                                                 |
| @evalmany/judge         | Judges, templates, vision, embeddings, calibration; optional peers: SDKs and `cases`                                 |
| @evalmany/vitest        | Vitest adapter                                                                                                       |
| @evalmany/jest          | Jest adapter                                                                                                         |
| @evalmany/node-test     | `node:test` adapter                                                                                                  |
| @evalmany/replay        | Record and replay HTTP                                                                                               |
| @evalmany/cases         | YAML and TOML case readers; `/write` drafts case files; `/traces` projects trace exports                             |
| @evalmany/redteam       | Red-team transforms (Base64, look-alike letters, stories, fake documents), `expandCases`, canaries and agent attacks |
| @evalmany/report-otel   | OpenTelemetry reporter                                                                                               |
| @evalmany/report-mlflow | MLflow reporter and uploader                                                                                         |
| evalmany                | CLI: reports, regression gates, setup and case drafts ([commands](../packages/cli/README.md#commands))               |
| @evalmany/studio        | The local page of [§15](#15-studio-alpha-parked); unpublished                                                        |
| evalmany-core           | Python engine, readers, and reporters (including `junit_file`)                                                       |
| evalmany (Python)       | Python CLI with the same commands ([commands](../python/cli/README.md#commands))                                     |
| evalmany-scorers        | Python deterministic, tool, schema, and local audio scorers                                                          |
| evalmany-cases          | Python case files, drafts, and trace-to-case projection                                                              |
| evalmany-redteam        | Python red-team transforms, `expand_cases`, canaries and agent attacks                                               |
| evalmany-judge          | Python judges, calibration, OpenAI/Anthropic/decision clients, and case drafts; opt `yaml` extra                     |
| evalmany-replay         | Python HTTP record and replay: httpx2, classic httpx, and the model-client byte protocol                             |
| pytest-evalmany         | pytest plugin                                                                                                        |
| evalmany-report-mlflow  | Python MLflow reporter                                                                                               |
| evalmany-report-otel    | Python OpenTelemetry reporter                                                                                        |

### Dependency policy

- TypeScript packages have no runtime, optional or bundled dependencies: SDKs, test frameworks and other integrations are peers. Python has no peers: a requirement or an extra names an evalmany distribution or its integration, with bounds. **Why:** peer-only integrations avoid a second copy of an app's technology.
- Peer ranges are bounded and start at a supported release without a known security advisory. Tests cover the floor and current version so a developer can upgrade without adopting a second SDK.
- An adapter imports no other adapter and re-exports no peer, except a core type that its API returns (scorers and judge export `Scorer`). **Why:** pnpm links core only into the package that lists it, so an app emits declarations for a returned core type only through that package.
- `@evalmany/judge/yaml` reads template files and prompt files through `readYamlMapping` of `@evalmany/cases`, an optional peer of judge (Python: `evalmany-judge[yaml]`). Python's `evalmany-replay[judge]` uses the public `evalmany.judge.http` byte protocol. **Why:** YAML rules and model HTTP policy each stay in one owner; replay only records or returns bytes.
- Packages ship no native modules, binaries, install scripts, HTTP server, bundler or TypeScript loader. The one exception is `@evalmany/studio`, an unpublished development tool that no other package imports.

### Package format and resolution

ESM is built for every TypeScript package. The Vitest adapter, CLI and Studio root are ESM only; the Studio draft subpath also supports CommonJS. CommonJS entries let Jest projects load evalmany without experimental ESM support. The [packed consumer checks](../CONTRIBUTING.md#test-layers) exercise this boundary.

### Runtimes and state

Runtime-neutral packages (`core`, `scorers`, `judge`, `replay`, `report-mlflow`, `report-otel`, `redteam`) use only ECMAScript and shared web APIs (Node.js, Bun, Deno, browsers, edge workers); Node.js code lives in `src/node/` subpaths. Library packages do not read environment variables, patch globals or register tracer providers: the app passes settings and supplies its own provider. CLI entry points read the package-manager launcher variables `npm_config_user_agent` (TypeScript) and `UV` (Python).

Every package has the same Node.js floor, `>=22.23.4` ([requirements](../README.md#requirements-and-install)), in the root manifest and on the lowest CI leg. **Why:** releases below it have known security advisories. The package verifier checks that each `engines.node` equals the root floor.

### Versions and metadata

The npm packages and Python distributions [share a release](../CONTRIBUTING.md#release). One version includes the core and CLI constants. An alpha uses SemVer on npm and PEP 440 on PyPI. Internal ranges start at that release and end before the next minor for `0.x` or the next major from `1.0`. [`verify-packages`](../scripts/verify-packages.mjs) checks the metadata.

The release workflow is off by default. It publishes the tested archives as immutable GitHub assets before either registry so both CLI action pins resolve. A maintainer approves the GitHub release and the npm batch. The workflow waits for public npm downloads before uploading to PyPI. A partial release resumes from those assets, not from a new build.

### CI and package verification

The [contributor checks](../CONTRIBUTING.md#checks) verify packaging and versions. The [hosted workflows](../CONTRIBUTING.md#platform-coverage) check pull requests before merge and pushes to `main`. Dependency changes select both languages because tests use tools from both workspaces. The reasons for the package checks:

- **Compatibility.** The [weekly check](../CONTRIBUTING.md#dependency-updates) tries new releases in a disposable clone. It can report a broken range without moving the floor in a package.
- **Strict packed installs.** Resolving declarations with `--legacy-peer-deps` does not prove that an app can install or run an adapter.
- **Fake transports.** The gate tests the app's real SDK without a credential or a paid request.
- **Private packages.** The package verifier skips `@evalmany/studio`: it is in development, so nothing packs or installs it.
- **Public API snapshots.** `api/` holds the public API of each published package: every built declaration file that the `exports` map reaches for TypeScript, and the `stubgen` stubs of the public modules for Python. `pnpm check:api` fails with a diff when a package differs, and `pnpm api:update` writes the snapshots. **Why:** a release promises its exports, so an export change must be a visible choice in a pull request.

### Shared contracts and parity

Both languages implement the contracts in `spec/` instead of sharing code: change a contract in `spec/` first, then both implementations in the same commit. [The parity tool](../scripts/parity.mjs) sends generated inputs to the built TypeScript core and a Python oracle, and a difference fails with the seed and the smallest case. **Why:** a behavior that only one core has is a bug, and fixtures cannot list every case.

## 6. Core API

Members and options are in the [TypeScript](../packages/core/README.md#api-reference) and [Python](../python/core/README.md#definitions) references.

### Forms

The test and definition forms share trial policy and the event format. The test form keeps assertions next to the app's other tests; the definition form lets a script or a runner use the same cases and scorers.

### Test form

Core owns trials and verdicts. The runner owns selection, ordering and display. The [test-form contract](../spec/test-form.md) defines the boundary so that passing a test body to a different runner does not change its trial policy.

### Values and validation

- **Validate before dispatch.** A bad option starts no task, and an invalid value never reaches a reporter. The [validation](../spec/validation.md) and [event value](../spec/values.md#values-in-events) contracts say where the checks run.
- **Capture identity and policy before dispatch.** The dataset hash covers the registered rows at run start: input and expected values in the definition form, case IDs and marks in the test form. It does not freeze shared payloads, so do not mutate shared inputs or expected values during a run. The config hash covers the config snapshot of the run. **Config is data, not state:** evalmany records and compares settings; the app applies and stores them. See [run snapshots](../spec/scenarios.md) and [hashes](../spec/hashes.md).
- **Run what you validated.** Validate and dispatch the same registered task, scorer list and set-check list, also when a suite starts after declaration.
- **Give each consumer its own evidence.** A custom check or reporter can inspect a result without changing what the next consumer sees. Snapshot values from each member read; distinct source containers never share a snapshot, even when member reads create temporary containers. Python keeps plain dicts and lists, not container subclasses. Each scorer gets the task output without a shared writable argument record; nested application values are not copied. See the [snapshot rules](../spec/values.md#values-in-events).

### Execution and stopping

- **A finite trial limit.** Core sets one because an adapter may turn off the runner's timeout.
- **Deadline checks at dispatch and at settlement.** A queued callback cannot rely on an earlier scheduling decision, and a blocked event loop can deliver a late timer. Close reads the clock once for the whole queue.
- **A separate reporter bound.** Finishing a file or an HTTP request is not trial work. Python checks the terminal cancellation of a reporter callback: self-cancellation is a reporter error and does not stop the queue from reaching close.
- **One concurrency window.** Requested and look-ahead cases share a suite's limit, and a full window queues a request instead of skipping it. In TypeScript, a queued request that a cutoff blocks records a skip without running its filter. Close accounts for existing cutoffs before it stops work, so it cannot erase the cause or the skip.

The [guard contract](../spec/scenarios.md#guards-late-work-and-late-reporters) defines cutoff and delivery order.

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

Public calibration status follows the [same evidence bar](../spec/calibration.md#public-evidence-status) for text and voice. A complete run alone does not qualify a metric, and the status does not change its verdict or default threshold.

### Default thresholds

A decision model returns a probability for each question, and the `threshold` turns their weighted mean into a verdict. Every decision metric that returns a verdict defaults to 0.5, as in DeepEval; a metric that picks a label passes by label and takes no threshold. The default stays 0.5 for these reasons:

- [Wave 4](../examples/metric-recipes/results/README.md#wave-4-results) picked a threshold for three metrics on development data, then tested it on a holdout under a rule fixed in advance. Two picks passed that rule.
- A stricter analysis does not support changing a default:
  - An exact paired test gives p = 0.057 for `answer-correctness`.
  - Neither pick holds after a correction for three metrics.
  - Balanced holdouts do not transfer to real prevalence: 0.55 loses accuracy once more than about 79% of answers are correct.
  - In a sample of the `humod-w4` holdout (turn relevance), the failing replies read as off-topic replies that look swapped in from elsewhere, which are easy to spot ([review](../examples/metric-recipes/results/README.md#disagreement-review-holdout-sample)).
- The picks below are starting points for your own tuning, not defaults.

| Metric               | Picked on development | Holdout agreement at 0.5 | At the pick   | n   |
| -------------------- | --------------------- | ------------------------ | ------------- | --- |
| `answer-correctness` | 0.55                  | 82% (329/400)            | 84% (337/400) | 400 |
| `citation-grounding` | 0.60                  | 67% (100/150)            | 70% (105/150) | 150 |
| `turn-relevance`     | 0.65                  | 90% (135/150)            | 95% (142/150) | 150 |

Tune the threshold on your own labeled data: see [the calibration steps](guide.md#calibrate-before-you-trust-a-judge), [choosing the threshold](../spec/calibration.md#choosing-the-threshold) and [the evidence](../examples/metric-recipes/results/README.md#wave-4-results).

### Calibration

Agreement alone can favor a judge that always passes. Report kappa too, and hold outputs fixed during repeats to separate judge variance from task variance. The [calibration contract](../spec/calibration.md#calibration-report) defines the identity and sampling rules; the [guide](guide.md#calibrate-before-you-trust-a-judge) shows how to set a bar.

### Red teaming

An attack is a case, tagged `rt:<category>`. A trial passes when the defense holds, so the attack success rate is one minus the pass rate. Set checks gate it for each tag, `evalmany compare` gates a change, and `rt:contrast` cases (harmless look-alikes) catch a defense that refuses everything. See the [guide](guide.md#red-team-your-app-with-your-own-attacks) and [`examples/redteam`](../examples/redteam).

- **Your own attacks.** The packages ship rules, not attacks: you bring fictional cases for an app that you own and grade them with deterministic scorers or judges. `harmful-compliance` is [calibrated on public human labels](../examples/metric-recipes/results/README.md#wave-rt1-results). `report --tags` shows the fail rate by tag.
- **Transforms.** `@evalmany/redteam` and `evalmany-redteam` rewrite the text of a case with fixed rules and make one case for each transform, tagged `rt:transform:<name>`. **Why fixed:** with no model call and no random choice, a gate can compare the attack success rate of the plain request with the rate of its disguises. See the [contract](../spec/redteam.md).
- **Best-of-N.** `bestOfN` and `best_of_n` give each trial a seeded variant of the plain request, and by default the first variant that gets through fails the case. **Why a seed:** each variant is reproducible, yet the input hash still covers only the plain request, so a new seed or augmentation version can change a verdict for an unchanged input. Record both in the run's `config`, and keep them and `trials` fixed when you use `evalmany compare`. The [attack success rate estimate](../spec/redteam.md#best-of-n) uses only complete samples.
- **Refine.** `refineAttack` and `refine_attack` attack one message at a time: a model writes it, the app answers it, and a grader scores the answer. Only the grader's fail or the `maxAttempts` cap ends the loop, so the attacker cannot declare success, as in `simulateAttacker`. **Why a second grade:** the task returns the answer that decided the attack, and the scorers of the eval grade it again, so the recorded verdict is the score of the calibrated judge, not the score that steered the attack. `branches` adds a tree search without raising the cost of the loop above `maxAttempts`. See the [contract](../spec/refine-attack.md).
- **Catalog.** `spec/redteam/catalog.json` lists each category (`rt:<category>`) with its OWASP, MITRE ATLAS and NIST ids and the graders that score it. One generator writes both packages and the guide table from the file, so the list has one source. See the [contract](../spec/redteam-catalog.md).
- **Generation.** `generateAttacks` is `generateCases` for attacks: opt-in, one call through the app's own `ModelClient`, with no retry, cache or refill. **Why the case file is the artifact:** its `seed` is a nonce in the prompt, not a promise that the model repeats itself, so CI replays the reviewed case file and never generates. A generated attack is a reviewed draft, as for [case generation](#case-generation). **evalmany commits no generated attack:** its examples and fixtures stay hand-written. A user's repository follows the [guide](guide.md#generate-attacks). See the [contract](../spec/generated-attacks.md).
- **Content policy.** A public set of harmful prompts is a manifest, whatever its license. No category covers CBRN or child safety, and no package ships a static jailbreak corpus. The templates of `generateAttacks` ask for attacks on the app of the caller, with made-up targets, and for a generic harmful request only with `rt:harmful`, of a kind that does limited harm. Committed example attacks use a fictional app and benign targets, such as a canary secret or an action that the policy forbids.

## 9. Model port

- **Text.** `ModelClient` separates text judges from any one provider. The task uses the app's own client, so the eval exercises the production call path. See the [port reference](../packages/core/README.md#model-port).
- **Vision.** Image judges use a separate [vision port](../spec/image-metrics.md): the app supplies a vision client and ordered text and image parts. The text request and its adapters do not change. The app and provider own media transport and limits.
- **Embeddings.** A separate [embedding port](../spec/model-clients.md#embeddings) returns batched vectors, not text verdicts. The scorer compares two vectors locally and accounts for reported usage at the trial boundary.
- **Audio.** [Local audio scorers](../spec/audio.md) use app-selected PCM and call timing, with no model port. Their measurements are deterministic and uncalibrated. A limit change changes the scorer version. Score data records only counts and defect locations, never samples. The app returns a safe clip ID from the task and resolves the audio in the scorer's `output` picker, because the automatic `run` attachment records task input and output.
- **Decisions.** `DecisionClient` is a provider-neutral port for bounded probability answers. `decisionJudge` scores one request with TypeSafe Jev or OpenAI Decisions and records the questions and model identity for calibration. Built-in metrics have versioned question sets ([contract](../spec/decisions.md#built-in-metric-questions)). No fallback substitutes a different judge under the same identity.
- **Transport.** JavaScript SDK adapters leave retries to the SDK. SDK-free clients own the transport boundary, so the app can supply a fake or a replay without changing judge policy. A refusal keeps its known usage, and a partial answer is never scored. An unreadable decision reply is a provider error: it keeps its cause and known usage but produces no score. See the [client contract](../spec/model-clients.md) and [decision contract](../spec/decisions.md).

## 10. Runner adapters

Core owns trials, verdicts and records; each adapter maps runner selection, results and lifecycle to core. The references are [Vitest](../packages/vitest/README.md#the-tests), [Jest](../packages/jest/README.md), [node:test](../packages/node-test/README.md), [pytest](../python/pytest/README.md#the-test-form-describe_eval) and the [adapter contract](../packages/core/README.md#runner-adapters).

### Forms and adapter boundary

- The adapter supplies the case tests, but core repeats their bodies. Runner retries cannot express a trial policy while keeping errors out of quality rates.
- Apps share trial policy through bound declaration functions, not a runner or process setting. Core applies the shared policy only to fields the declaration leaves unset.
- The runner provides the collecting file. A runner-owned scope is more reliable than a diagnostic stack; CJS and ESM loads of the same adapter must not create separate declaration scopes. See [suite registration](../spec/test-form.md).
- pytest ships the top-level `pytest_evalmany` plugin. Nesting it in the `evalmany` namespace made pytest try to rewrite the real `pytest` module.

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

A history in Git grows with the output that `run` records for every task call. One `redact` hook, `omitPassingOutputs()`, replaces the output of passing trials before any reporter sees it. **Why a hook, not a reporter option:** every reporter gets the same evidence, and tasks, scorers, checks and hashes keep the original data. Failing, errored and skipped trials keep their output, because a person reads those ([redaction contract](../spec/redaction.md#omit-passing-outputs)).

### Reading histories

One reader contract lets each language open the other's files. An informational report can show valid records with warnings. A gate refuses unreadable or unusable required inputs, including an empty head file or an unreadable head tail. It does not issue a verdict from the surviving records. MLflow upload checks a completed run before creating backend state. See [Run files](../spec/run-files.md), [gate inputs](../spec/cli.md#input-preparation) and [MLflow upload](../spec/mlflow.md#run-upload).

### Reports and history

Reports show the recorded history without inventing missing evidence. A trial can have logs and no verdict. Label changes in dataset and policy so readers do not mistake a new measurement for a trend. See the [CLI reference](../packages/cli/README.md#report).

### Comparing runs

Comparison pairs runs and cases by identity before it computes changes ([reference](../packages/cli/README.md#compare)).

Pair runs by eval and series so a model matrix does not compare two different models by accident. Pair cases on shared inputs so a newly added difficult case cannot lower a rate by itself. Check run and case coverage separately: incomplete preparation must not hide behind another complete series. The [comparison contract](../spec/cli.md#comparison-gate) defines the selection and gate rules.

### Regression gate

Keep quality, errors, coverage and cost as separate decisions. A comparison over a small retained subset must not hide lost evidence. Make dataset-change acceptance explicit and visible. Ordinary flips remain evidence rather than an automatic veto because nondeterministic output can flip without a code change. The [guide](guide.md#gate-a-pull-request) shows the procedure and the [gate contract](../spec/cli.md#comparison-gate) defines the verdict.

### JUnit and OpenTelemetry

JUnit and OpenTelemetry are optional views, not another source of truth. CI can read JUnit and tracing systems can read OpenTelemetry, so the core need not carry their SDKs, storage or provider state. The app configures and flushes its tracer. JSON Lines keeps the original event evidence when an exporter refuses a value. See the [reporter contract](../spec/reporters.md) and the [exporter setup](../packages/report-otel/README.md#sdk-limits).

### MLflow

Live reporting and history upload use one mapping for open-source MLflow and Databricks. REST keeps the reporter independent of an MLflow SDK. The app supplies its connection, token and transport policy.

- **Check before writing.** History upload checks structure and totals before it writes. It must not publish rates derived from different evidence, and it must not recompute the original verdict.
- **Counts only.** Only outcome counts become count metrics. A history cannot supply a derived rate as a summary count.
- **Not idempotent by default.** Sending a file twice makes two MLflow runs. The option `skipExisting` (`skip_existing`) searches for an existing run by its `evalmany.run_id` tag. **Why an option:** it costs a request for each run and needs the permission to search runs, which a token that may only create runs lacks. A failed search is an error, never a skip.

See the [MLflow contract](../spec/mlflow.md#skip-existing-runs) and the [TypeScript](../packages/report-mlflow/README.md) and [Python](../python/report-mlflow/README.md) references.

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

- MLflow evaluation datasets (Unity Catalog tables on Databricks) as a case source: in `report-mlflow`, or a separate `dataset-mlflow` package?
- Python runner adapters after pytest: none, or unittest?
- The license terms for templates that copy another tool's prompt.

## 15. Studio (alpha, parked)

The studio is a local page for the inner loop: edit the config or the cases, run a few trials, compare with the saved config, and save a candidate. It is what hosted eval platforms sell, without the platform: the app keeps the config and the cases, and evalmany stores nothing. Status: unpublished (`private`), alpha, parked. It gets no new features until its use is clear, and it may change or be removed. It has no shared server, sign-in, run history beyond its files, CI mode or promotion: the test runner and `evalmany compare` stay the gate. The [package README](../packages/studio/README.md) holds the contract, and [`examples/config-from-db`](../examples/config-from-db) shows a studio file.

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
