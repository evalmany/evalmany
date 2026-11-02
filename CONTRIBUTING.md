# Contributing to trialkit

This page is for people who change trialkit itself. To use trialkit, start with the [README](README.md).

- [AGENTS.md](AGENTS.md) has the rules for code and docs, the quality bar for an API, the known pitfalls, and the table of docs to update for each kind of change. Reviewers check every change against it.
- [docs/design.md](docs/design.md) has the design and the plan.

## Layout

| Path        | Contents                                                                                                               |
| ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| `packages/` | TypeScript packages, published as `@trialkit/*` and `trialkit` (pnpm workspace)                                        |
| `python/`   | Python distributions, published as `trialkit-*` and `pytest-trialkit`, imported as `trialkit.*` (uv workspace)         |
| `spec/`     | Language-neutral contracts: the event JSON Schema, judge templates and fixtures that both implementations test against |
| `fixtures/` | Private workspaces that run the runner-adapter contract suite against each supported runner version                    |
| `examples/` | Example apps that use trialkit as an app would: `minimal` (start here) and `support-triage` (everything together)      |
| `scripts/`  | Build, package verification, smoke, contract, docs and changed-test scripts                                            |
| `docs/`     | Design, plan, the guide and the migration notes                                                                        |
| `site/`     | The documentation site (Astro and Starlight), made from `docs/` and the READMEs; `site.yml` builds and deploys it      |
| `.github/`  | CI: `check.yml` (`pnpm check` on Linux and Windows) and `evals.yml` (real models; a person starts it)                  |

## Development

Prerequisites: Node.js >= 22.12 with Corepack (`corepack enable pnpm`) and [uv](https://docs.astral.sh/uv/). Bun and Deno are optional; `pnpm smoke` uses them when they are installed. The `node scripts/*.ts` commands of `examples/support-triage` need Node.js 22.18 or later.

```sh
pnpm install && uv sync
pnpm check     # everything CI runs: lint, typecheck, build, test, package verification, smoke, contract suite, docs check, changed-test check
pnpm format    # Biome and ruff fixes and formatting; run it after you edit a doc
```

Run `pnpm check` before you commit. CI (`.github/workflows/check.yml`) runs the same command on Linux and Windows, at the lowest supported versions (Node.js 22.12, Python 3.11) and at the current ones (Node.js 26, Python 3.15).

`pnpm check` runs, in order:

| Step            | Command                | What it checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lint            | `pnpm lint`            | Biome (TypeScript, JSON, Markdown, YAML) and ruff (Python), formatting included                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| typecheck       | `pnpm typecheck`       | `tsc` per package and for the example apps, and `mypy --strict`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| build           | `pnpm build`           | ESM output per package (`dist/esm`), plus CommonJS (`dist/cjs`) for each package that has a `tsconfig.cjs.json` (`scripts/build-package.mjs`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| test            | `pnpm test`            | Vitest for `packages/*/test`, the tests of the example apps (`examples/minimal` on its recording; the unit tests of `examples/support-triage`, and its component eval and black-box eval on recorded replies), and pytest (the Python core, the pytest adapter and the MLflow reporter), including the shared `spec/` scenarios and MLflow request fixtures                                                                                                                                                                                                                                                                                     |
| verify:packages | `pnpm verify:packages` | The dependency policy (design section 5) for the npm packages: the metadata, `exports` and `typesVersions`, the modules that `dist` imports, absolute README links, one version, publint and attw on each tarball. For the Python distributions: bounded requirements, the version, the project URLs and absolute README links. Then the install test (`scripts/install-test.mjs`): it installs all tarballs into a scratch project, compiles an app against them with TypeScript 5.4 and 7 under `node10`, `node16`, `nodenext` and `bundler` (and with the layout of pnpm), loads every entry with `import` and `require`, and starts the CLI |
| smoke           | `pnpm smoke`           | Loads the built `@trialkit/core`, `@trialkit/core/node`, `@trialkit/core/util` and `@trialkit/core/adapter` through `import` and `require` in Node.js, Bun and Deno, reads a JSON Lines file back with `readRuns`, and runs the tests of a `createSuite` suite. It also runs the scorers and judges, `openaiModel` of `@trialkit/judge/openai` on a fake client, the record and replay of a call, and loads the MLflow reporter, from the other runtime-neutral packages                                                                                                                                                                        |
| test:contract   | `pnpm test:contract`   | The runner contract suite on Vitest 4.0, 5.0 and the latest 5, Jest 29 and 30, and `node:test`, in both forms of an eval: all tests, name filters, shards and the extra runs of each runner (`node scripts/contract.mjs jest` runs one runner)                                                                                                                                                                                                                                                                                                                                                                                                  |
| check:docs      | `pnpm check:docs`      | The docs name every package, spec file, event, top-level directory and check step (`scripts/check-docs.mjs`; `AGENTS.md` lists what else to update)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| check:changed   | `pnpm check:changed`   | `vitest run --changed` selects the expected test files in `examples/support-triage` when the prompt, the dataset, the eval definition, the judge labels, the model code, a unit test or the service changes (`scripts/changed-check.mjs`; it works in a temporary Git repository, so your working tree stays as it is)                                                                                                                                                                                                                                                                                                                          |

The monorepo uses pnpm workspaces and a uv workspace, with no task orchestrator: the root scripts run each step across all packages.

## No paid calls in tests or CI

No test, no script that `pnpm check` runs, and no CI job that runs without a person calls a model or another paid API.

- Library tests use fake tasks, fake reporters and fake model backends. The model adapters run the real `openai` and `ai` SDKs on a fake `fetch` or the SDK's mock models. The MLflow reporters (TypeScript and Python) run against in-memory fakes of the MLflow REST API that refuse what the real server refuses.
- The examples run their evals on recorded model replies. `examples/minimal` replays `cassette.json` with `@trialkit/replay`. `examples/support-triage` replays `evals/cassettes/` with its own `evals/cassette.ts`, also for its black-box eval, which calls the example's HTTP service in the test process.
- Real-model runs happen on demand: `pnpm record` in an example, and `.github/workflows/evals.yml`, which a person starts.
