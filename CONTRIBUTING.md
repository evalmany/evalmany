# Contributing to evalmany

For changes to evalmany itself. [AGENTS.md](AGENTS.md) has the commands, the repository rules, the API quality bar, the recurring pitfalls and the docs to update with each change; each area has an AGENTS.md of its own. [docs/design.md](docs/design.md) has the design.

Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Ask questions as [SUPPORT.md](SUPPORT.md) says. Report a vulnerability privately ([security policy](.github/SECURITY.md)).

## Your first pull request

1. Start small: fix a documentation error, or take an open bug that has a reproduction. Comment on the issue so that two people do not do the same work.
2. [Set up the repository](#development) and read the `AGENTS.md` of the area you change.
3. Write a test that fails without your change, then the change, then the docs ([Keeping docs current](#keeping-docs-current)).
4. Run `pnpm refresh`, then `pnpm check:affected`. Run `pnpm check:merge` before you open the pull request: hosted `check` does not run on pull requests.
5. Open the pull request and fill in its template.

## Design issue first

Open an issue and agree on the approach before you write code for a new package, a public API change, an event-schema change or a `spec/` change ([Governance](GOVERNANCE.md#start-with-a-design-issue)). A pull request in these areas without an agreed issue can be closed.

## What a pull request must show

The same rules apply to every change, whatever tools wrote it:

- **Explanation:** what changed, and why it was needed. Link the issue if there is one.
- **Evidence:** the checks you ran and their results. For a fix, show the failure before the change and the pass after it.
- **Tests:** a behavior change has a test that fails without it.

A pull request without these can be closed without review.

## Layout

| Path        | Contents                                                                                                                                                                    |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/` | TypeScript packages, published as `@evalmany/*` and `evalmany` (pnpm workspace); `studio` is private, in development                                                        |
| `python/`   | Python distributions (`evalmany-*`, imported as `evalmany.*`, and `pytest-evalmany`; uv workspace)                                                                          |
| `api/`      | Snapshots of the public API of each published package, in both languages (`pnpm api:update` writes them)                                                                    |
| `action/`   | The pull-request comment action: `action.yml` and one JavaScript file with no dependencies. `check.yml` runs it from this path                                              |
| `spec/`     | Language-neutral contracts: event JSON Schema, judge templates and shared fixtures                                                                                          |
| `fixtures/` | Private workspaces that run the runner-adapter contract suite for each runner version                                                                                       |
| `examples/` | Example apps: focused workflows (including `agent`), `support-triage`, and model and config comparisons                                                                     |
| `scripts/`  | CI scope, build, package verification, smoke, contract, parity, docs, changed-test, template and init-golden generation scripts                                             |
| `docs/`     | Design, guide, migration notes and the comparison data (`comparison.json`)                                                                                                  |
| `site/`     | Astro/Starlight docs site; it generates its pages at build time from the repository Markdown and `docs/comparison.json`, and adds example HTML reports                      |
| `.github/`  | Workflows (`check`, `check-matrix`, secrets, `dependency-review`, site, paid evals), issue forms, Dependabot config, code owners, security policy and pull-request template |

## Development

Install Node.js 22.23.4 or later and [uv](https://docs.astral.sh/uv/). On Node.js 22–24, run `corepack enable pnpm`. On Node.js 25 or later, run `npm install --global pnpm@12.16.1`. Then run this from the repository root:

```sh
pnpm install && uv sync && pnpm sync:replay-sdks
```

`pnpm sync:replay-sdks` fills uv's cache for the offline SDK matrix and the Python doc-code check. Run it again when the SDK pins or the Python runtime change. Bun and Deno are optional locally; CI requires them.

| Command                        | When                             | What it does                                                                                                                                                                                                                              |
| ------------------------------ | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm refresh`                 | Before every commit              | Builds, then writes every derived file in an order that converges, and formats. `pnpm refresh --check` changes nothing and names each stale kind with its fix; `pnpm check` runs it first.                                                |
| `pnpm check:affected [<base>]` | Fast pre-check; not a merge gate | Prints its plan and lints changed files. The base is the merge base with `origin/main` unless you give another one.                                                                                                                       |
| `pnpm check:merge`             | Before you merge                 | Runs the checks of `pnpm check`. It skips `verify:packages` and `test:contract` if no release input changed since the merge base with `origin/main`. It counts staged, unstaged and new files. If Git cannot read the diff, it runs both. |
| `pnpm check`                   | Before a release                 | The full gate.                                                                                                                                                                                                                            |

Release inputs:

- Root files.
- Files under `packages/` and `python/` workspace directories, except their `test/` and `tests/` folders.
- `spec/`, `fixtures/`, `scripts/`, `.github/` and `api/`.
- `examples/*/package.json`.

`pnpm check:affected` plans by what changed:

- Only source or test files in one package under `packages/` or `python/`: typecheck and test that package only.
- Anything else, including adds, deletes and renames: full typecheck and test commands for the affected languages.
- Shared contracts, docs inputs or possible exports: build the affected packages before the docs, parity and API checks.
- Changes under `spec/`: also run the runner contracts.

Site changes also run the site's `node:test` suite (`pnpm test` includes it, and it needs the built `evalmany`). Run `pnpm --filter site build` too: it checks links and builds the pages. Hosted [`site`](.github/workflows/site.yml) runs both on each pull request.

### Derived files

Never edit these by hand. `pnpm refresh` writes all of them; each generator also runs alone.

| Files                                                                          | Generator                    | Changes when                                                                                                                                                   |
| ------------------------------------------------------------------------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api/`                                                                         | `pnpm api:update`            | A public export, signature or option type changes                                                                                                              |
| The templates, metrics, red-team tables and fixtures that the list below names | `pnpm generate:templates`    | `spec/judge-templates`, `spec/generation-templates`, `httpx.py`, `spec/redteam/substitutions.json`, `spec/redteam/catalog.json` or the calibration page change |
| `packages/cli/test/init/`                                                      | `pnpm generate:init`         | `evalmany init` output or `spec/workflow-template.yml` changes                                                                                                 |
| `python/cli/tests/init/`                                                       | `pnpm generate:init-python`  | The same, in the Python CLI                                                                                                                                    |
| `spec/fixtures/cli/` outputs                                                   | `pnpm generate:cli-fixtures` | CLI output or a case file in `spec/fixtures/cli/` changes                                                                                                      |
| `examples/history/outcomes/`                                                   | `pnpm generate:outcomes`     | An event shape or the core run output changes (no check mode; `scripts/test/pr-outcomes.test.mjs` pins it)                                                     |
| README comparison block                                                        | `pnpm docs:comparison`       | `docs/comparison.json` changes                                                                                                                                 |
| `report:start` blocks in the docs                                              | `pnpm docs:reports`          | A history under `examples/` or the report format changes                                                                                                       |
| Formatting and lint fixes (Biome, Ruff)                                        | `pnpm format`                | Any edit                                                                                                                                                       |

`pnpm generate:templates` writes these files:

- The made metric JSON in `spec/judge-templates/`.
- The judge sources `packages/judge/src/{templates,metrics,generation-templates,vision-recipes,metric-decisions}.ts`.
- The Python copies in `python/judge/src/evalmany/judge/` (template and recipe JSON, `metrics.py`, `_metric_decisions.py`) and `python/replay/.../httpx2.py`.
- The tables `packages/redteam/src/substitutions.ts` and `python/redteam/src/evalmany/redteam/_substitutions.py`.
- The catalog `packages/redteam/src/catalog.ts` and `python/redteam/src/evalmany/redteam/_catalog.py`, the tag lists `packages/judge/src/attack-categories.ts` and `python/judge/src/evalmany/judge/_attack_categories.py`, and the table between the `redteam-catalog` markers in `docs/guide.md`.
- The recipe table between the `metric-recipes` markers in `docs/guide.md`, from the metric templates and the calibration page `examples/metric-recipes/results/SUMMARY.md`. `scripts/recipe-table.mjs` groups the recipes: add a new one to a group.
- `spec/fixtures/{judge-template-hashes,decisions/metric-sets}.json` and `spec/fixtures/judge-prompts/{cases,metric-recipes}.json`.
- The `request` of each row of `spec/fixtures/generate-attacks/requests.json`.

`scripts/generate-scorer-casing.mjs` writes the lowercase tables of the scorers from a Unicode data folder; run it by hand when the Unicode version changes.

### Platform coverage

Hosted [`check`](.github/workflows/check.yml) runs only on pushes to `main`, on Linux with current runtimes. It selects language checks from the changed paths. Shared contracts, workflows, root or `docs/` Markdown, and unknown paths select both lanes. Python source, package metadata and `uv.lock` also select both: TypeScript tests use the installed Python workspace. An empty diff, an unavailable base, or an unavailable scope script selects both lanes. Build, docs and parity run on either lane.

Hosted `check` runs `verify:packages` and `test:contract` when it selects TypeScript, even if the local merge gate skipped them. When it selects only Python, neither hosted step runs unless someone starts the manual matrix.

[`check-matrix`](.github/workflows/check-matrix.yml) runs the full gate on Linux and Windows at the lowest supported and current runtime versions. Start it by hand with `gh workflow run check-matrix.yml`. No hosted workflow runs on macOS. The maintainer runs the local gate on Windows. Hosted `check` does not block a merge: it runs after it.

Platform regressions to check:

- Paths, symlinks and junctions: [CLI history tests](packages/cli/test/history-safety.test.ts) and [packed-consumer tests](scripts/test/install-test.test.mjs).
- Case-insensitive file systems: the [TypeScript](packages/cli/test/output-safety.test.ts) and [Python](python/cli/tests/test_output_safety.py) CLI output tests.
- Windows 8.3 short names: the [packed Jest scratch test](scripts/test/verify-scratch.test.mjs) uses a real short name.
- Process signals and worker cleanup: [contract interrupt tests](scripts/test/contract-interrupt.test.mjs). On Linux the contract driver needs `/proc` and permission to signal workers. On Windows the runner must be able to join a Job Object. The driver uses Python from the development setup above; installed adapters do not need Python.

## Pull-request eval gate

The hosted `check` workflow holds this gate. It does not run unless the `pull_request` trigger is enabled.

- **Replay:** `check` verifies both checkout SHAs before replay, also for a Python-only change. Both checkouts need fresh example `eval-results` directories, so move existing history outside them. Support-triage records the commit and branch in its history.
- **Compare:** The job compares the runs with `--fail-on-regression`. The baseline must be prepared, a base run must exist and at least one series must compare ([comparison gate](spec/cli.md#comparison-gate)).
- **Artifact:** It holds the complete comparison and, when available, the head report. Compare writes a draft, and the job publishes it only after the completion receipt, so an interrupted write stays out of the artifact. Download the artifact when the job summary is truncated.
- **Comment:** A separate `comment` job runs the [comment action](action/README.md) from the commit under test. Fork pull requests do not run it. The action updates one PR comment, and only if the event head still matches the current PR head. A missing or failed download replaces the verdict with a "Not compared" notice for the current head. If GitHub cannot verify the current head, the action leaves the comment unchanged, writes the comparison to the job summary and warns.

This repository's job is not the generated workflow. The [init contract](spec/init.md#content) defines native replay checks, first-run behavior and comparison publication for projects that use `evalmany init`. Review `evalmany init --dry-run` before you update such a workflow. Follow [Dataset changes](docs/guide.md#dataset-changes) for deliberate input edits or removals.

## Checks

| Step             | Command                 | Hosted lane                                           | What it checks                                                                                                                                                                                                                                                                                                     |
| ---------------- | ----------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| refresh:check    | `pnpm refresh:check`    | Not in `check.yml`; the manual `check-matrix` runs it | Every derived file against its generator, and formatting, without writing. Fails in seconds, naming each stale kind and its fix; `pnpm refresh` fixes all. Checks that read `dist` are skipped until the build exists.                                                                                             |
| lint             | `pnpm lint`             | By language                                           | Biome and Ruff, including formatting. Biome warnings fail; informational diagnostics are advice.                                                                                                                                                                                                                   |
| typecheck        | `pnpm typecheck`        | By language                                           | Workspace path mappings and TypeScript checks for packages, examples and the site; strict mypy for Python packages.                                                                                                                                                                                                |
| build            | `pnpm build`            | Both                                                  | ESM output for each package, and CommonJS where a `tsconfig.cjs.json` exists.                                                                                                                                                                                                                                      |
| check:api        | `pnpm check:api`        | Both                                                  | The public API of each published package against its snapshot in `api/`: every built declaration file that the `exports` reach (ESM and CommonJS), and the `stubgen` stubs of the public Python modules. Fails with a diff when the API changed; run `pnpm api:update` after an intended change and commit `api/`. |
| sync:python      | `pnpm sync:python`      | Before hosted checks                                  | Syncs the Python workspace to `uv.lock`, with the current `httpx2` replay SDKs that the replay tests import. The local gate does this before it starts the parallel lanes.                                                                                                                                         |
| test             | `pnpm test`             | By language                                           | Vitest, the site's `node:test` suite, example tests and pytest under xdist. Includes action tests, init goldens and actionlint.                                                                                                                                                                                    |
| test:replay-sdks | `pnpm test:replay-sdks` | Python                                                | OpenAI and Anthropic SDKs on fake transports at the advertised HTTPX floors and current versions.                                                                                                                                                                                                                  |
| verify:packages  | `pnpm verify:packages`  | TypeScript                                            | Package policy and packed consumers of each published package (not the private `studio`). Set `VERIFY_SCRATCH_ROOT` to an existing directory if OS temp or any ancestor contains omitted peers.                                                                                                                    |
| smoke            | `pnpm smoke`            | TypeScript                                            | Load built entries with `import` and `require` in Node.js, Bun and Deno. Exercise file readers and SDK adapters on fake transports.                                                                                                                                                                                |
| parity           | `pnpm parity`           | Both                                                  | Fixed-seed TypeScript/Python checks. [The runner](scripts/parity.mjs) lists the properties and their inputs.                                                                                                                                                                                                       |
| test:contract    | `pnpm test:contract`    | TypeScript                                            | Adapter contracts on supported Vitest and Jest floors and current versions, and `node:test`.                                                                                                                                                                                                                       |
| check:docs       | `pnpm check:docs`       | Both                                                  | Names, links, selected code blocks, generated blocks, local paths and AGENTS.md files.                                                                                                                                                                                                                             |
| check:changed    | `pnpm check:changed`    | TypeScript                                            | The expected `vitest run --changed` selection for changes to support-triage.                                                                                                                                                                                                                                       |
| coverage         | `pnpm coverage`         | Outside the gate                                      | Vitest and pytest coverage reports, with no threshold.                                                                                                                                                                                                                                                             |

The full local gate runs `refresh:check`, lint, typecheck, build, the API snapshot check and Python setup in order. Then tests run in one lane while the replay SDK matrix, package verification, smoke, parity and runner contracts run in order in another. Docs and changed-test selection run after both lanes pass. The gate prints each step's output together and ends with a timing table.

Standalone `pnpm test` also syncs the Python workspace before it starts testing. Local tests run up to two example workspaces at once. Hosted `check` splits checks by language and runs one example workspace at a time.
The local gates and `pnpm test` run offline for model calls by removing inherited variables named `EVALMANY_*` or ending in `API_KEY`, `_TOKEN` or `_SECRET` (case-insensitive); explicit commands such as an example's `pnpm record` can still go live.
The pytest plugin tests and the other tests that start pytest run in a separate session, with at most four workers because each test starts more processes. Hosted `check` runs that session serially.

- The hosted Python lane and the lowest-runtime `check-matrix` jobs test the lowest supported Python dependencies (ruamel.yaml 0.17.11, pytest 9.0.3, httpx 0.28.1). The main gate tests httpx2 2.12.0 and 2.16.2 with the current SDK majors, plus httpx 0.28.1 with the older SDK majors. The httpx2 floor is patched for GHSA-8xx6-hgc6-gc2m; httpx 0.28.1 is above the affected range of GHSA-h8pj-cxx2-jfg2. The gate also tests the OpenTelemetry JavaScript API 1.0.0 and SDK 2.8.0 and 2.12.0, and the Python SDK 1.45.2, which is also the Python floor: earlier releases of `opentelemetry-api` have a known advisory (GHSA-mf5v-w3w3-f6cg).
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
- `dependency-review.yml` fails a pull request that adds a dependency with a known vulnerability of moderate severity or higher. The job is skipped while the repository is private, because GitHub supports this check only on a public repository or with GitHub Advanced Security.
- Only the `eval` job in `evals.yml` reads `OPENROUTER_API_KEY`, from the `evals` environment. `comment` can write PRs; `publish` can write contents; `deploy` can write Pages and use OIDC.
- Repository owners enable secret scanning, push protection, full-SHA Actions, approval for fork workflows, a PR rule on `main`, and the `evals` environment.

## Release rehearsal

Run `pnpm release:dry` in a clean checkout after the [development setup](#development). It builds the public packages, tests the archives in fresh projects and replaces `dist/release/` with the verified archives and `manifest.json` (commit, order and SHA-256 hashes). The manual `release.yml` workflow keeps the same bundle for three days. Neither path publishes or looks up published versions for recovery.

1. Start clean. Run `pnpm release:version 0.1.0-alpha.1` (example) then `pnpm release:check`. Use `X.Y.Z` or `X.Y.Z-alpha.N`; the latter becomes `X.Y.ZaN` on Python. The first alpha targets all public packages, not Studio.
   Until the first stable release, alphas are published under the npm tag `latest` (`npm publish --tag latest`, which npm requires for a prerelease), so that every documented command installs them. From the first stable release on, prereleases use their own tag.
2. Run `pnpm refresh`. Review manifests, internal ranges, lockfile, constants and generated files. Move [Unreleased](CHANGELOG.md) into a dated section. Use it for release notes; list supported runtimes, known limits and unverified integrations.
3. Commit and check the same revision with `pnpm check`, `pnpm --filter site test`, `pnpm site:build`, Linux and Windows CI, the secret scan and the rehearsal. Review template licenses and notices. Record [live checks](docs/design.md#release-checks) separately with the owner's approval.

### Not enabled yet

- Owner: settle names and make the repository public first. Enable [immutable releases](https://docs.github.com/en/code-security/supply-chain-security/understanding-your-software-supply-chain/immutable-releases) and a protected [release environment](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments) with required approval. A private personal repository lacks required reviewers and npm provenance.
- Owner: [npm trust](https://docs.npmjs.com/cli/v12/commands/npm-trust) needs an existing package. Approve a separate name bootstrap with interactive 2FA first; even [staging](https://docs.npmjs.com/staged-publishing/) creates a public placeholder. A placeholder must not stay `latest`: the first alpha moves `latest` off it. Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) and disallow tokens. Register [PyPI pending publishers](https://docs.pypi.org/trusted-publishers/creating-a-project-through-oidc/); they do not reserve names. Bind both to the release workflow and environment.
- A later reviewed change must verify an authorized signed tag, require approval, and attach the tested bundle to a draft. Publish the immutable GitHub release before either CLI. Check that both generated action pins match the tag's commit. Use OIDC and provenance, not stored credentials. After the first release, pin the repository's comment job to that commit.
- Submit the same bytes dependencies first, npm (`--tag latest` for alphas, as above) then PyPI with [attestations](https://docs.pypi.org/attestations/producing-attestations/). During the gap only npm has the new release. Mark notes incomplete until both verify. Resume from immutable assets, skip matching bytes only, submit missing files and stop on any difference. Never overwrite a version.
- If PyPI marks the release or a file as yanked, stop recovery even if the bytes match. Review the withdrawal before submitting dependent packages.

## Keeping docs current

Update docs in the same change as code. `pnpm check:docs` checks package, spec, event, directory, and check names, site links, doc code compilation (`tsc` and `mypy --strict`), generated report and comparison blocks, local paths, and the 32 KiB `AGENTS.md` chain cap. Use this checklist for prose and options:

- **Public API (an export, a signature, an option type or a Python `__all__`):** run `pnpm build && pnpm api:update` and commit the changed snapshots in `api/`. `pnpm check:api` fails until you do.
- **Package public API (`packages/<name>/src/index.ts`):** `packages/<name>/README.md`, root `README.md` if examples use it, and `docs/design.md` (§6, §8–§11) only when a decision or its reason changes.
- **Event shapes (`packages/core/src/events.ts`, `types.ts`):** `spec/schemas/events.schema.json` (bump `SCHEMA_VERSION` only for a breaking change), "Events and reporters" in `packages/core/README.md`, `docs/design.md` §11 event table, and the Python implementation.
- **Spec fixture or judge template:** the `spec/` contract file that names it (`spec/README.md` or `spec/judge-templates/README.md`) and tests in both languages.
- **New package:** `docs/design.md` §5 package table, root `README.md` if user-facing, and `packages/<name>/README.md`.
- **Release check or answered open question:** `docs/design.md` §13 ("Release checks") or §14.
- **`pnpm check` step, top-level directory, or workflow:** `CONTRIBUTING.md` layout and check tables, `AGENTS.md` commands, and `docs/design.md` §5 ("CI and package verification"). For workflows, also update `README.md` where described.
- **Comment action (`action/`):** `action/action.yml`, `action/README.md` (including "Pin the action by commit SHA"), `scripts/test/action-*.test.mjs`, the `comment` job of `.github/workflows/check.yml`, `spec/workflow-template.yml` (the inputs that `init` passes), the `marker` value in `packages/cli/src/commands/init/workflow.ts` and `python/cli/src/evalmany/cli/_init/workflow.py`, and "Pull-request eval gate" above.
- **Runner adapters (`vitest`, `jest`, `node-test`, `packages/core/src/adapter.ts`):** `fixtures/contract/expected.mjs`, `definitions.ts`, runner harnesses, adapter READMEs, "Runner adapters" in `packages/core/README.md`, and `docs/design.md` §10 only when a decision changes.
- **Error classification (`packages/core/src/errors.ts`, `python/core/src/evalmany/core/_errors.py`):** `spec/errors.md` (contract and fixtures), plus recovery advice in `docs/guide.md` or `docs/design.md` only if user action or a decision changes.
- **Studio (`packages/studio`):** `spec/schemas/studio-protocol.schema.json`, `spec/fixtures/studio-protocol/`, `spec/studio-protocol.md`, `packages/studio/README.md`, `examples/config-from-db`, and `docs/design.md` §15 only when a decision changes.
- **Examples, recordings, and report blocks:** update the example `README.md` (root `README.md` owns the standalone first eval; `minimal` owns the SDK demo, cassette, and output). Follow [examples/AGENTS.md](examples/AGENTS.md) for recordings; only a person starts paid recordings. Run `pnpm build && pnpm docs:reports` whenever a shown history or CLI report output changes (never hand-edit `<!-- report:start -->` blocks).
- **Comparison data (`docs/comparison.json`):** update values, source URLs, retrieval dates, methods, and verified status; put DeepEval metric rows in `checklists.DeepEval` and other rows in `features.<tool>` with `status` (plus `group` and `plan` where needed). Run `pnpm docs:comparison` and verify with `pnpm check:docs` and `pnpm test:comparison`.
- **Doc code blocks:** import or define every name in the block. Declare imported app modules for the checker in `scripts/doc-code-app/` or `scripts/doc-code-python/`. TypeScript import patterns that match more than one path go in `scripts/doc-code-prelude.d.ts`. Mark intentional exceptions with `<!-- not type-checked: reason -->` above the block.
