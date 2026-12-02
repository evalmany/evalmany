# Contributing to trialkit

For changes to trialkit itself. [AGENTS.md](AGENTS.md) has the commands, the repository rules, the API quality bar, the recurring pitfalls and the docs to update with each change; each area has an AGENTS.md of its own. [docs/design.md](docs/design.md) has the design.

## Layout

| Path        | Contents                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/` | TypeScript packages, published as `@trialkit/*` and `trialkit` (pnpm workspace)                                                                        |
| `python/`   | Python distributions (`trialkit-*`, imported as `trialkit.*`, and `pytest-trialkit`; uv workspace)                                                     |
| `action/`   | The pull-request comment action: `action.yml` and one JavaScript file with no dependencies. `check.yml` runs it from this path                         |
| `spec/`     | Language-neutral contracts: event JSON Schema, judge templates and shared fixtures                                                                     |
| `fixtures/` | Private workspaces that run the runner-adapter contract suite for each runner version                                                                  |
| `examples/` | Example apps: focused workflows (including `agent`), `support-triage`, and model and config comparisons                                                |
| `scripts/`  | Build, package verification, smoke, contract, parity, docs, changed-test, template and init-golden generation scripts                                  |
| `docs/`     | Design, guide, migration notes and the comparison data (`comparison.json`)                                                                             |
| `site/`     | Astro/Starlight docs site; it generates its pages at build time from the repository Markdown and `docs/comparison.json`, and adds example HTML reports |
| `.github/`  | Workflows (check, secrets, site, paid evals), the Dependabot config, the security policy and the pull-request template                                 |

## Development

Install Node.js 22.23.4 or later and [uv](https://docs.astral.sh/uv/). On Node.js 22–24, run `corepack enable pnpm`. On Node.js 25 or later, install pnpm with `npm install --global pnpm@12.16.1`. From the repository root, run `pnpm install && uv sync && pnpm sync:replay-sdks`. The last command fills uv's cache for every pinned SDK generation and leaves the current generation installed. Run it again when the SDK pins or Python runtime change, before `pnpm check`: the SDK matrix itself is offline and a missing cache fails with this recovery command. Bun and Deno are optional locally; CI requires them.

Run `pnpm check` locally before merging. For site changes, also run `pnpm --filter site test` and `pnpm --filter site build`. The repository disables the hosted `check.yml` and `site.yml` workflows to avoid runner charges. Secret scanning remains automatic.

When enabled, `check.yml` runs the gate on Linux and Windows at the lowest supported and current runtime versions. The pull-request gate below runs only with that workflow.

On Linux and Windows, run `uv sync` before `pnpm test:contract`. The contract driver uses Python to stop workers before it unlocks their workspaces. Linux needs `/proc` and permission to signal those workers. Windows must allow the runner to join a Job Object. Installed adapters do not need Python.

## Pull-request eval gate

The Linux Node.js 26 job verifies that each checkout matches the SHA named in the PR comment before replay. Support-triage records the commit and branch in its history. The job then runs `trialkit compare --fail-on-regression`. Baseline preparation must succeed. A base run must exist, and at least one series must compare. The [regression rule](packages/cli/README.md#the-regression-rule) defines the quality, error, coverage and enabled cost conditions.

A separate `comment` job runs the [comment action](action/README.md) from the commit under test. It updates one PR comment on each push. A missing comparison replaces it with a "Not compared" notice. Fork pull requests do not run this job.

Workflows written by `trialkit init` fail when replay fails, and put **Replay failed — comparison is diagnostic.** before any comparison in the artifact and comment. Review `trialkit init --dry-run` and the workflow diff before updating an existing workflow. Follow [Dataset changes](docs/guide.md#dataset-changes) to accept deliberate input edits or removals.
Generated workflows check replay execution separately from comparison. Runner interruption and incomplete recording fail preparation, even when another series compares. Ordinary recorded failures remain inputs to the quality gate.
The gate also rejects unreadable or nonempty unusable result files. A warning about missing optional evidence does not fail preparation.
Write comparison output to a separate path. Both CLIs refuse an `--out` file that aliases source JSONL, including a hard link.
Generated workflow names include the project-path digest, and init checks the recorded owner before replacement or removal.
Config promotion uses the same pairing normalization in commands and comparison models: a selector removes whole-config pairing, not selected config fields.
After a TypeScript runner change, init must leave one generated example in discovery. An edited old variant blocks automatic migration.
CLI metric means must not overflow for finite samples; an unrepresentable known delta must fail explicitly rather than become an unknown value.
Reports and comparisons distinguish known input edits from same-input outcome flips.
Score distributions aggregate raw names and versions separately. Preserve readable `name@version` labels unless a collision needs component escaping.
Empty tag cohorts remain visible in JSON, not human rate tables; they are not zero-rate measurements. Cases with known input changes contribute no tags.
Fisher flip explanations must state exchangeable trials under the null, not claim that a flip is chance or noise.
Fisher work is comparison-wide and reserved before enumeration; test exhaustion with small injected limits.
Generated PR workflows check out the exact head and base SHAs reported in their comment.
Step summaries have a separate 1 MiB UTF-8 budget. The repository gate budgets the comparison and head report together, and keeps both full files in the artifact when available.
Cost failure evidence must distinguish unequal binary64 operands even when their normal displays round alike.
Score histograms allow only binary64-scale boundary snapping, not a fixed decimal tolerance.
TypeScript replay commands use a script-argument separator only with npm; pnpm, Yarn and Bun forward the report options directly.
TypeScript workflows detect the base checkout's runner at replay time and use that runner's report parser; unknown or ambiguous detection fails preparation with its cause.

## Checks

| Step             | Command                 | What it checks                                                                                                                                   |
| ---------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| lint             | `pnpm lint`             | Biome and ruff, including formatting. Biome warnings fail; informational diagnostics are advice.                                                 |
| typecheck        | `pnpm typecheck`        | Workspace path mappings and TypeScript checks for packages, examples and the site; strict mypy for Python packages and the pytest example.       |
| build            | `pnpm build`            | ESM output for each package, and CommonJS where a `tsconfig.cjs.json` exists.                                                                    |
| test             | `pnpm test`             | Vitest for packages and scripts, serial example tests and pytest under xdist. Includes action tests, init goldens and actionlint.                |
| coverage         | `pnpm coverage`         | Vitest and pytest coverage reports, with no threshold. Outside `pnpm check`.                                                                     |
| verify:packages  | `pnpm verify:packages`  | Package policy and packed consumers. Set `VERIFY_SCRATCH_ROOT` to an existing directory if OS temp or any ancestor contains omitted peers.       |
| smoke            | `pnpm smoke`            | Load built entries with `import` and `require` in Node.js, Bun and Deno. Exercise file readers and SDK adapters on fake transports.              |
| parity           | `pnpm parity`           | Fixed-seed TypeScript/Python checks. [The runner](scripts/parity.mjs) lists the properties and their inputs.                                     |
| test:contract    | `pnpm test:contract`    | Adapter contracts on supported Vitest and Jest floors and current versions, and `node:test`.                                                     |
| test:replay-sdks | `pnpm test:replay-sdks` | Sync/async OpenAI and Anthropic SDKs on fake transports; buffered bytes, close, and headers at the advertised HTTPX floors and current versions. |
| check:docs       | `pnpm check:docs`       | Names, links, selected code blocks, generated blocks, local paths and AGENTS.md files.                                                           |
| check:changed    | `pnpm check:changed`    | The expected `vitest run --changed` selection for changes to support-triage.                                                                     |

There is no task orchestrator: the root scripts run the pnpm and uv workspaces directly.

The root gate and the baseline replay run one example workspace at a time so their worker caps do not multiply.
All lanes of the root `pnpm check` and `pnpm test` run offline for model calls by removing inherited variables named `TRIALKIT_*` or ending in `API_KEY`, `_TOKEN` or `_SECRET` (case-insensitive); explicit commands such as an example's `pnpm record` can still go live.
The pytest plugin tests and the other tests that start pytest run serially in a separate session.

- The lowest-runtime jobs also test the lowest supported Python dependencies (ruamel.yaml 0.17.11, pytest 9.0.3, httpx 0.28.1). The main gate tests httpx2 2.12.0 and 2.16.2 with the current SDK majors, plus httpx 0.28.1 with the older SDK majors. The httpx2 floor is patched for GHSA-8xx6-hgc6-gc2m; httpx 0.28.1 is above the affected range of GHSA-h8pj-cxx2-jfg2. The gate also tests the OpenTelemetry JavaScript API 1.0.0 and SDK 2.8.0 and 2.12.0, and the Python SDK 1.45.2, which is also the Python floor: earlier releases of `opentelemetry-api` have a known advisory (GHSA-mf5v-w3w3-f6cg).
- A missing Bun, Deno or Python test dependency fails CI; it never skips. The pytest plugin wheel test builds offline.

## Test layers

Each layer checks a different boundary, from inferred types to an app that uses the published packages.

| Layer                       | What it checks                                                                                                                                                                                                                           | Where                                                                                                                                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core and types              | Fake tasks and model clients. `defineEval` infers its types without generics for core, scorers and judge, `createTestSuite` infers `run` and `score` from `task`, and replay's functions fit an SDK client's `fetch` option.             | [core](packages/core/test/infer.test.ts), [scorers](packages/scorers/test/infer.test.ts), [judge](packages/judge/test/infer.test.ts), [replay](packages/replay/test/infer.test.ts)                  |
| Judges and models           | Fake models with unreadable replies, and judge templates against `spec/judge-templates/`. The model adapters run real `openai` clients of every supported major (4 to 7, from the first supported release) and `ai` 6 and 7 on fakes.    | [template tests](packages/judge/test/templates.test.ts), [OpenAI tests](packages/judge/test/openai.test.ts), [AI SDK suite](packages/judge/test/ai-sdk-suite.ts)                                    |
| Runner adapters             | The contract suite for each runner: set checks over a subset, runner timeouts, empty suites, budget stops, cross-realm JSON. Fake-runner unit tests cover what the contract cannot drive; pytester covers both Python forms.             | [contract definitions](fixtures/contract/definitions.ts), [expected results](fixtures/contract/expected.mjs), [pytest test form](python/pytest/tests/test_form.py)                                  |
| Shared adapters and readers | `createSuite` validation and closing, `readRuns` on damaged files and against the schema, cross-realm values in core and the CLI. Python mirrors them.                                                                                   | [adapter](packages/core/test/adapter.test.ts), [reader](packages/core/test/node-read.test.ts), [Python adapter](python/core/tests/test_adapter.py), [Python reader](python/core/tests/test_read.py) |
| Reporters                   | Every JSON Lines event against the schema, JUnit XML, OpenTelemetry spans, and MLflow against a fake that enforces its limits. Python adds request fixtures and a local HTTP server for its default transport.                           | [MLflow fake](packages/report-mlflow/test/fake-mlflow.ts), [Python request fixtures](python/report-mlflow/tests/test_fixtures.py)                                                                   |
| Properties                  | Early stop preserves the verdict. Wilson intervals include the observed rate. Copies of a complete history with new run IDs show no regression when the cases have comparable verdicts. Partial or stopped runs can still fail the gate. | [TypeScript](packages/core/test/properties.test.ts), [Python](python/core/tests/test_properties.py), [CLI](packages/cli/test/properties.test.ts)                                                    |
| Packaging                   | Smoke tests load the runtime-neutral entries in Node.js, Bun and Deno. Packed tarballs install in scratch projects and compile against the supported TypeScript versions and module resolutions.                                         | [smoke](scripts/smoke.mjs), [packed consumers](scripts/install-test.mjs)                                                                                                                            |
| Examples                    | Minimal replays a test-form eval. Support-triage tests units, a component eval, judge calibration and a black-box HTTP eval, and its changed-test check asserts Vitest's selection.                                                      | [minimal](examples/minimal/README.md), [support-triage](examples/support-triage/README.md), [changed-test check](scripts/changed-check.mjs)                                                         |

## Secrets and CI rights

- Start each workflow with `permissions: contents: read`; give extra rights only to the job that needs them. Keep `persist-credentials: false` on non-pushing checkouts.
- Pin every `uses:` to a full commit SHA. Pass workflow inputs through `env:`, never directly into `run:`.
- `secrets.yml` scans all PR and `main` history with gitleaks. Revoke a committed key; removing the commit is not enough. `.env` and `.env.*` are ignored; `.env.example` is not.
- Only the `eval` job in `evals.yml` reads `OPENROUTER_API_KEY`, from the `evals` environment. `comment` can write PRs; `publish` can write contents; `deploy` can write Pages and use OIDC.
- Repository owners enable secret scanning, push protection, full-SHA Actions, approval for fork workflows, a PR rule on `main`, and the `evals` environment.
