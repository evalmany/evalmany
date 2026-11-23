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

Install Node.js 22.23.4 or later with Corepack (`corepack enable pnpm`) and [uv](https://docs.astral.sh/uv/). Bun and Deno are optional locally; CI requires them. [AGENTS.md](AGENTS.md#commands) lists the commands for setup, the gate, formatting and the narrower checks.

CI (`.github/workflows/check.yml`) runs the same gate, `pnpm check`, on Linux and Windows, on the lowest supported runtimes (Node.js 22.23.4, Python 3.11) and the current ones. Tools have exact versions: change one deliberately, and keep uv inside each `uv_build` range. Runner images (`-latest`) float; the log of each job names its image.

On Linux and Windows, run `uv sync` before `pnpm test:contract`. The contract driver uses Python to stop workers before it unlocks their workspaces. Linux needs `/proc` and permission to signal those workers. Windows must allow the runner to join a Job Object. Installed adapters do not need Python.

## Pull-request eval gate

The Linux Node.js 26 job replays the example evals on the base and the head commit, then runs `trialkit compare --fail-on-regression`. The gate fails for a failed baseline preparation, no base run, nothing compared, a regression, or a case that lost its verdict to `error`. A head series without a base is `notCompared`; at least one series must compare. The `comment` job runs the [comment action](action/README.md) from `action/`, in a checkout of the commit under test. The action posts one comment and updates it on each push; a missing comparison replaces the comment with a "Not compared" notice. The job does not run for a pull request from a fork, whose token cannot write.

## Checks

| Step            | Command                | What it checks                                                                                                                             |
| --------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| lint            | `pnpm lint`            | Biome and ruff, including formatting. Biome warnings fail; informational diagnostics are advice.                                           |
| typecheck       | `pnpm typecheck`       | Workspace path mappings and TypeScript checks for packages, examples and the site; strict mypy for Python packages and the pytest example. |
| build           | `pnpm build`           | ESM output for each package, and CommonJS where a `tsconfig.cjs.json` exists.                                                              |
| test            | `pnpm test`            | Vitest for packages and scripts, the example tests and pytest under xdist. Includes action tests, init goldens and actionlint.             |
| coverage        | `pnpm coverage`        | Vitest and pytest coverage reports, with no threshold. Outside `pnpm check`.                                                               |
| verify:packages | `pnpm verify:packages` | Package and Python distribution policy and packed consumers; see the [script header](scripts/verify-packages.mjs).                         |
| smoke           | `pnpm smoke`           | Peer-free runtime-neutral entries in Node.js, Bun and Deno, plus file readers.                                                             |
| parity          | `pnpm parity`          | Fixed-seed TypeScript/Python checks. [The runner](scripts/parity.mjs) lists the properties and their inputs.                               |
| test:contract   | `pnpm test:contract`   | Adapter contracts on supported Vitest and Jest floors and current versions, and `node:test`.                                               |
| check:docs      | `pnpm check:docs`      | Doc names, links, checked code blocks, generated blocks, local paths and AGENTS.md files.                                                  |
| check:changed   | `pnpm check:changed`   | The expected `vitest run --changed` selection for changes to support-triage.                                                               |

There is no task orchestrator: the root scripts run the pnpm and uv workspaces directly.

- The lowest-runtime jobs also test the lowest supported Python dependencies (ruamel.yaml 0.17.11, pytest 9.0.3, vcrpy 8.2.1). The main gate tests the OpenTelemetry JavaScript API 1.0.0 and SDK 2.8.0 and 2.12.0, and the Python SDK 1.45.2, which is also the Python floor: earlier releases of `opentelemetry-api` have a known advisory (GHSA-mf5v-w3w3-f6cg).
- A missing Bun, Deno or Python test dependency fails CI; it never skips. The pytest plugin wheel test builds offline.

## Test layers

Each layer checks a different boundary, from inferred types to an app that uses the published packages.

| Layer                       | What it checks                                                                                                                                                                                                                                                    | Where                                                                                                                                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core and types              | Fake tasks and model clients. `defineEval` infers its types without generics for core, scorers and judge, `createTestSuite` infers `run` and `score` from `task`, and replay's functions fit an SDK client's `fetch` option.                                      | [core](packages/core/test/infer.test.ts), [scorers](packages/scorers/test/infer.test.ts), [judge](packages/judge/test/infer.test.ts), [replay](packages/replay/test/infer.test.ts)                  |
| Judges and models           | Fake models with unreadable replies, and judge templates against `spec/judge-templates/`. The model adapters run real `openai` clients of every supported major (4 to 7, from the first supported release) and `ai` 6 and 7 on fakes.                             | [template tests](packages/judge/test/templates.test.ts), [OpenAI tests](packages/judge/test/openai.test.ts), [AI SDK suite](packages/judge/test/ai-sdk-suite.ts)                                    |
| Runner adapters             | The contract suite for each runner: set checks over a subset, runner timeouts, empty suites, budget stops, cross-realm JSON. Fake-runner unit tests cover what the contract cannot drive; pytester covers both Python forms.                                      | [contract definitions](fixtures/contract/definitions.ts), [expected results](fixtures/contract/expected.mjs), [pytest test form](python/pytest/tests/test_form.py)                                  |
| Shared adapters and readers | `createSuite` validation and closing, `readRuns` on damaged files and against the schema, cross-realm values in core and the CLI. Python mirrors them.                                                                                                            | [adapter](packages/core/test/adapter.test.ts), [reader](packages/core/test/node-read.test.ts), [Python adapter](python/core/tests/test_adapter.py), [Python reader](python/core/tests/test_read.py) |
| Reporters                   | Every JSON Lines event against the schema, JUnit XML, OpenTelemetry spans, and MLflow against a fake that enforces its limits. Python adds request fixtures and a local HTTP server for its default transport.                                                    | [MLflow fake](packages/report-mlflow/test/fake-mlflow.ts), [Python request fixtures](python/report-mlflow/tests/test_fixtures.py)                                                                   |
| Properties                  | Verdict and comparison properties with fixed seeds, for policies of up to eight trials: early stop gives the full-run verdict, an error never becomes a fail, Wilson intervals contain the observed rate, and a history compared with itself shows no regression. | [fast-check](packages/core/test/properties.test.ts), [Hypothesis](python/core/tests/test_properties.py), [CLI](packages/cli/test/properties.test.ts)                                                |
| Packaging                   | Smoke tests load the runtime-neutral entries in Node.js, Bun and Deno. Packed tarballs install in scratch projects and compile against the supported TypeScript versions and module resolutions.                                                                  | [smoke](scripts/smoke.mjs), [packed consumers](scripts/install-test.mjs)                                                                                                                            |
| Examples                    | Minimal replays a test-form eval. Support-triage tests units, a component eval, judge calibration and a black-box HTTP eval, and its changed-test check asserts Vitest's selection.                                                                               | [minimal](examples/minimal/README.md), [support-triage](examples/support-triage/README.md), [changed-test check](scripts/changed-check.mjs)                                                         |

## Secrets and CI rights

- Start each workflow with `permissions: contents: read`; give extra rights only to the job that needs them. Keep `persist-credentials: false` on non-pushing checkouts.
- Pin every `uses:` to a full commit SHA. Pass workflow inputs through `env:`, never directly into `run:`.
- `secrets.yml` scans all PR and `main` history with gitleaks. Revoke a committed key; removing the commit is not enough. `.env` and `.env.*` are ignored; `.env.example` is not.
- Only the `eval` job in `evals.yml` reads `OPENROUTER_API_KEY`, from the `evals` environment. `comment` can write PRs; `publish` can write contents; `deploy` can write Pages and use OIDC.
- Repository owners enable secret scanning, push protection, full-SHA Actions, approval for fork workflows, a PR rule on `main`, and the `evals` environment.
