# Contributing to trialkit

For changes to trialkit itself. Read [AGENTS.md](AGENTS.md) for repository rules, API quality, recurring pitfalls and required documentation changes. Read [docs/design.md](docs/design.md) for the design.

## Layout

| Path        | Contents                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------- |
| `packages/` | TypeScript packages, published as `@trialkit/*` and `trialkit` (pnpm workspace)                                |
| `python/`   | Python distributions, including `python/scorers/` and `python/judge/`, imported as `trialkit.*` (uv workspace) |
| `spec/`     | Language-neutral event schema, judge templates and shared fixtures                                             |
| `fixtures/` | Private workspaces for the runner-adapter contract suite                                                       |
| `examples/` | Focused workflows and `support-triage`, which combines them; model and config comparison examples              |
| `scripts/`  | Build, package verification, smoke, contract, docs and changed-test scripts                                    |
| `docs/`     | Design, guide and migration notes                                                                              |
| `site/`     | Astro/Starlight docs site, generated from docs and READMEs, with example HTML reports                          |
| `.github/`  | CI, secret scan, site, paid-eval and Dependabot workflows                                                      |

## Development

Need Node.js 22.23.4 or later with Corepack (`corepack enable pnpm`) and [uv](https://docs.astral.sh/uv/). Bun and Deno are optional locally; CI requires them.

```sh
pnpm install && uv sync
pnpm check     # CI gate
pnpm format    # after doc edits
pnpm docs:reports     # after build and history changes
pnpm docs:comparison  # after comparison facts change
```

Run `pnpm check` before a commit. CI uses the same gate on Linux and Windows, at supported floors and current runtimes. Tool versions are pinned; change them deliberately and keep uv within each `uv_build` range.

## Pull-request eval gate

The Linux Node.js 26 job replays the example evals for the head and base commits, then runs `trialkit compare --fail-on-regression`. Preparation failures, no base run, no comparison, a regression, or a case that loses its verdict to `error` fail the gate. New head series are `notCompared`; at least one series must compare. The `comment` job publishes one updated PR comment.

## Checks

| Step            | Command                | What it checks                                                                                                                                                                    |
| --------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lint            | `pnpm lint`            | Biome for TypeScript, JSON, Markdown and YAML; ruff for Python; includes formatting                                                                                               |
| typecheck       | `pnpm typecheck`       | Workspace mappings, TypeScript packages/examples, and strict mypy for Python packages and pytest quickstart                                                                       |
| build           | `pnpm build`           | ESM output for each package and CommonJS where a `tsconfig.cjs.json` exists                                                                                                       |
| test            | `pnpm test`            | Package tests, including SDK and case parser floors; scripts, examples, pytest (under xdist), shared spec scenarios and MLflow fixtures                                           |
| verify:packages | `pnpm verify:packages` | Package policy, metadata, exports, README links, shared version, publint, attw, Python requirements, declarations, strict packed consumers, and the packed Studio files and bin   |
| smoke           | `pnpm smoke`           | Built runtime-neutral entries in Node, Bun and Deno; JSON Lines readback, suite, scorers, judges, replay and reporters                                                            |
| parity          | `pnpm parity`          | Fixed-seed TypeScript/Python parity for values, events, errors, datasets, readers and scripted runs                                                                               |
| test:contract   | `pnpm test:contract`   | Adapter contracts on Vitest 4.1.12/5.0.3/current 5.x, Jest 29/30 floors and current releases, and `node:test`                                                                     |
| check:docs      | `pnpm check:docs`      | Documentation names, links and headings in the Markdown that the site builds, generated report and comparison blocks, local paths in JSON data and required documentation updates |
| check:changed   | `pnpm check:changed`   | Expected `vitest run --changed` selection for support-triage changes                                                                                                              |

The root scripts run pnpm and uv workspaces directly; there is no task orchestrator. `pnpm parity` needs a build and `uv sync`. `node scripts/contract.mjs jest` runs one contract target.

CI also runs `pytest python/cases` with ruamel.yaml 0.17.11, `pytest python/pytest` with pytest 9.0.3, and the OpenTelemetry tests (`python/core/tests/test_otel_sdk.py`) and `mypy` with opentelemetry-sdk 1.45.1, on the lowest-runtime jobs.

## No paid calls in tests or CI

No test, `pnpm check` script, or unattended CI job calls a paid API. Use a fake at the HTTP boundary or replay a recorded response with `@trialkit/replay`. Real-model work is an on-demand `pnpm record` command or a manually started `evals.yml` workflow.

## Secrets and CI rights

- Start each workflow with `permissions: contents: read`; give extra rights only to the job that needs them. Keep `persist-credentials: false` on non-pushing checkouts.
- Pin every `uses:` to a full commit SHA. Pass workflow inputs through `env:`, never directly into `run:`.
- `secrets.yml` scans all PR and `main` history with gitleaks. Revoke a committed key; removing the commit is not enough. `.env` and `.env.*` are ignored; `.env.example` is not.
- Only the `eval` job in `evals.yml` reads `OPENROUTER_API_KEY` from the `evals` environment. `comment` can write PRs; `publish` can write contents; `deploy` can write Pages and use OIDC.
- Repository owners enable secret scanning, push protection, full-SHA Actions, approval for fork workflows, a PR rule on `main`, and the `evals` environment.
