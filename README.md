# trialkit

Neutral eval building blocks for LLM features: grading functions, a repeat-and-rate policy, and ports for models, test runners and result backends. The core has no runtime dependencies. Evals run in the app's own test runner.

Design and plan: [docs/design.md](docs/design.md).

## Layout

| Path        | Contents                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------- |
| `packages/` | TypeScript packages, published as `@trialkit/*` (pnpm workspace)                                               |
| `python/`   | Python distributions, published as `trialkit-*`, imported as `trialkit.*` (uv workspace)                       |
| `spec/`     | Language-neutral contracts and fixtures that both implementations test against                                 |
| `scripts/`  | Build helpers; `build-package.mjs` emits each TypeScript package as ESM (`dist/esm`) and CommonJS (`dist/cjs`) |
| `docs/`     | Design and guides                                                                                              |

## Development

Prerequisites: Node.js >= 22.12 with Corepack (`corepack enable pnpm`), and [uv](https://docs.astral.sh/uv/).

```sh
pnpm install
pnpm typecheck
pnpm build
pnpm test        # TypeScript tests (Vitest)

uv sync
pnpm test:py     # Python tests (pytest)
pnpm lint:py     # ruff
```
