# AGENTS.md

Instructions for coding agents and contributors in this repository. Design and plan: [docs/design.md](docs/design.md).

## Repository

| Path        | Contents                                                                         |
| ----------- | -------------------------------------------------------------------------------- |
| `packages/` | TypeScript packages, published as `@trialkit/*` (pnpm workspace)                 |
| `python/`   | Python distributions `trialkit-*`, imported as `trialkit.*` (uv workspace)       |
| `spec/`     | Language-neutral contracts: event JSON Schema, judge templates, shared fixtures  |
| `fixtures/` | Private workspaces that run the runner-adapter contract suite per runner version |
| `examples/` | Example apps that use trialkit as an app would                                   |
| `scripts/`  | Build, package verification, smoke, contract and docs checks                     |
| `docs/`     | Design, plan and guides                                                          |

## Commands

```sh
pnpm install && uv sync
pnpm check     # the gate: lint, typecheck, build, test, verify:packages, smoke, test:contract, check:docs
pnpm format    # Biome (TypeScript, JSON, Markdown, YAML) and ruff fixes
```

Run `pnpm check` before you commit. CI (`.github/workflows/check.yml`) runs the same command on Linux and Windows.

## Rules

- **No paid calls in tests or CI.** Never call a model or another paid API from a test, a script that `pnpm check` runs, or a CI job that runs without a person starting it. Mock at the HTTP boundary: give the app's real SDK client a fake `fetch` (`examples/support-triage/test/fake-openai.ts`). To run a whole eval in CI, record the HTTP replies once and replay them (`examples/support-triage/evals/cassette.ts`).
- **No runtime dependencies.** Packages declare `@trialkit/core` and the technology they integrate as peers. `scripts/verify-packages.mjs` enforces this, plus no exact pins, no open-ended peer ranges, no install scripts, and no peer types in published declarations.
- **Runtime-neutral core.** `core`, `scorers` and `judge` use only ECMAScript and web APIs; Node.js code goes in a `src/node/` subpath. Biome enforces it.
- **No global state.** Never read environment variables, patch globals or register providers in a package. The app passes settings in options.
- **Errors are not failures.** Infrastructure problems (timeouts, 5xx, unreadable judge replies) throw, so the trial ends in `error`. Never let them become a pass or a fail.
- **Version what you compare.** Change a scorer's or judge template's `version` when its logic or text changes.
- **Contracts first.** A change to an event shape, a fixture or a judge template starts in `spec/`; update both implementations in the same change.
- **Tests:** deterministic and isolated; no wall-clock sleeps unless the test is about a real timer (say why in a comment). Test behavior a user can see; do not pin incidental text.
- **Writing:** docs and comments in plain technical English (ASD-STE100 style): short sentences, active voice, the same term for the same thing. Biome formats Markdown; run `pnpm format` after doc edits.

## Keep the docs current

Update the docs in the same change as the code. `pnpm check:docs` catches a missing package, spec file, event, directory or check step; it cannot check prose, so use this table.

| When you change                                                                    | Also update                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A package's public API (`packages/<name>/src/index.ts` exports, options, behavior) | `packages/<name>/README.md`; `docs/design.md` (§6 core API, §8 judges, §9 model port, §10 runner adapters, §11 events and reporters); root `README.md` examples if they use it                   |
| Event shapes (`packages/core/src/events.ts`, `types.ts`)                           | `spec/schemas/events.schema.json` (bump `SCHEMA_VERSION` only for a breaking change); `docs/design.md` §11 event table; the Python implementation when it emits events                           |
| A spec fixture or judge template                                                   | `spec/README.md`; the tests of every implementation that reads it                                                                                                                                |
| A new package                                                                      | `docs/design.md` §5 package list and §14 status; root `README.md` if users need it; `packages/<name>/README.md`                                                                                  |
| A milestone deliverable (done, moved, or changed)                                  | `docs/design.md` §14: the status line and the table row                                                                                                                                          |
| An open question that got an answer                                                | `docs/design.md` §15: remove it and record the decision where it applies                                                                                                                         |
| A `pnpm check` step or a script                                                    | root `README.md` check table; `docs/design.md` §5 CI gate; this file                                                                                                                             |
| Vitest adapter behavior                                                            | `fixtures/contract/expected.mjs`; `docs/design.md` §10; `packages/vitest/README.md`                                                                                                              |
| The example app (`examples/support-triage`)                                        | its `README.md`; after a change to the prompt, the models, the judge rubric or a judge template, re-record `evals/cassettes/` with `pnpm record` (paid; a person runs it), or replay answers 404 |
| A workflow in `.github/workflows/`                                                 | root `README.md` and `docs/design.md` where they describe it                                                                                                                                     |
