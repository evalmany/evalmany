# AGENTS.md

Instructions for coding agents and contributors in this repository. Layout, requirements and the check table: [CONTRIBUTING.md](CONTRIBUTING.md). Design: [docs/design.md](docs/design.md).

## Commands

Run `pnpm check` before you commit.

```sh
pnpm install && uv sync
pnpm sync:replay-sdks    # fill uv's SDK matrix cache before pnpm check; the matrix itself is offline
pnpm check              # the gate; CONTRIBUTING.md lists its steps
pnpm lint               # warnings fail; info is advice
pnpm check:docs         # check names, links and selected code blocks; build and uv sync first
pnpm format             # run after doc edits
node scripts/parity.mjs # build and uv sync first; filter by name, e.g. reading. Failures print seed and smallest case.
node scripts/contract.mjs jest   # runner or workspace, e.g. jest-30; build first
node scripts/changed-check.mjs   # run after adding a support-triage test or import
pnpm docs:reports       # rebuild report blocks after a history changes; build first
pnpm docs:comparison    # write the README comparison block from docs/comparison.json; refreshing the evidence is manual, with no network
pnpm test:comparison    # tests of the comparison generator and pages (also in pnpm test)
pnpm test:replay-sdks    # real Python SDK generations and HTTPX floors/current on fake transports
pnpm generate:templates # write what the templates of spec/ determine; run pnpm build first and pnpm format after (--check lists stale files)
node scripts/generate-init.mjs # regenerate init goldens after a template change (build first; --check verifies)
```

## Areas

Each area has an `AGENTS.md` with the pitfalls of its code and a `CLAUDE.md` that holds `@AGENTS.md`. Read the file of an area before you change its code: a tool that starts at the repository root may not load it. This file holds the rules for the whole repository and the pitfalls that span areas. Codex reads the `AGENTS.md` files from the root down to its working folder, 32 KiB together at most, so keep each file short (`pnpm check:docs` checks every folder).

- [`packages/AGENTS.md`](packages/AGENTS.md): the TypeScript packages: types, reporters, runner adapters, package metadata, tests.
- [`packages/core/AGENTS.md`](packages/core/AGENTS.md): `@trialkit/core`: timers, aborts, errors, `describeValue`, the run reader.
- [`packages/cli/AGENTS.md`](packages/cli/AGENTS.md): the `trialkit` CLI: `compare` and its gate.
- [`packages/studio/AGENTS.md`](packages/studio/AGENTS.md): `@trialkit/studio`: the page, the child protocol, deadlines, saved cases.
- [`python/AGENTS.md`](python/AGENTS.md): the Python packages: event loop, threads, the pytest plugin, secrets.
- [`spec/AGENTS.md`](spec/AGENTS.md): the shared fixtures, schemas and templates: readers, case files, numbers, `null`, scenarios, judge options, MLflow, case reasons.
- [`examples/AGENTS.md`](examples/AGENTS.md): the example apps and their recordings.
- [`scripts/AGENTS.md`](scripts/AGENTS.md): the build, packaging, typecheck, contract and docs scripts, and the CI workflows.
- [`action/AGENTS.md`](action/AGENTS.md): the pull-request comment action: one file with no dependencies, the marker and its author, the size limit, read-only tokens.

## Rules

- **No paid calls in tests or CI.** Never call a model or another paid API from a test, a script that `pnpm check` runs, or a CI job that no person started. Give the app's real SDK client a fake `fetch` (`examples/support-triage/test/fake-openai.ts`). To run a whole eval in CI, record the HTTP replies once and replay them with `@trialkit/replay` (`examples/minimal/openrouter.ts`). Real-model work is an on-demand `pnpm record` command or the manual `evals.yml` workflow.
- **No runtime dependencies.** A package declares `@trialkit/core` and the technology it integrates as peers. `scripts/verify-packages.mjs` enforces the package policy (no exact pins, no open-ended peer ranges, no install scripts, no peer types in declarations, no Node.js types in the declarations of a runtime-neutral package, a peer for each module that `dist` imports, one version, absolute README links). `scripts/install-test.mjs` compiles an app against the packed tarballs under each `moduleResolution`.
- **Consumer compatibility.** An integration range starts at the lowest release of its major that has the APIs we use and no known security advisory, also for pinned companions; drop a major when no release clears them all. Packed-package checks use strict peer resolution and run the real runners with saved JSONL verdicts: a typecheck after `--legacy-peer-deps` proves declarations, not installation. Tests cover the minimum version of each declared major and its current release.
- **Runtime-neutral packages.** `core`, `scorers`, `judge` (with its model clients), `replay`, `report-mlflow` and `report-otel` use only ECMAScript and web APIs; Node.js code goes in a `src/node/` subpath. Biome enforces it (`biome.json`).
- **No global state in libraries.** The app passes settings in options. Libraries do not read environment variables, patch globals or register providers. CLI launchers can inspect `npm_config_user_agent` and `UV` to identify the package manager.
- **Errors are not failures, and failures are not errors.** A throw ends a trial in `error` only when it is about infrastructure, or when core made it about a misuse of trialkit (`spec/errors.md` has the exact rule for both languages). Every other throw from a task, scorer, set check's `evaluate` or test body is a `fail` with its message as the reason. Throw `infrastructureError` for an error of your own that the rule does not recognize (a plain `Error('HTTP 502')`). A judge wraps the errors of its model call in it.
- **Version what you compare.** Change a scorer's `version` when its logic changes. A released judge template keeps its text: new text is a new version. Until the first publish, `pnpm generate:templates` rewrites a metric template in place.
- **Contracts first.** A change to an event shape, a fixture or a judge template starts in `spec/`; update both implementations in the same change.
- **Tests:** comprehensive, deterministic and isolated: realistic use, edge cases and each permutation of options that changes behavior. A fix gets a test that fails before it. A behavior that a doc promises gets a test that fails when it breaks: break the code once, see the test fail, and say so in the change. No wall-clock sleeps or bounds unless the test is about a real timer (say why in a comment). Test behavior a user can see; do not pin incidental text.
- **Writing:** plain technical English in docs and comments (ASD-STE100 style): short sentences, active voice, one term for one thing. See [Communication](#communication).

## Code

Every change is judged on these, in this order:

- **Minimal.** The smallest code that does the job. No speculative options, layers or abstractions; delete dead code and code that a change made obsolete.
- **Low coupling.** A module depends on as little as it can, through public names only. No cycles. Packages share code through `@trialkit/core` subpaths, not copies.
- **Idiomatic.** Write the language and runner as their users expect: TypeScript with inferred types, Python with keyword arguments and `snake_case`, each test runner through its public API.
- **Clean and clear.** Names say what a thing is. One responsibility per function; split a function when it needs a comment to explain its parts. Biome's complexity limit is a ceiling, not a target.
- **Decomposed for reuse.** Shared rules live in one place (one validator, one reader, one classifier) and every caller uses it.
- **Tested.** See the test rule. A branch that is covered without an assertion on its result does not count.
- **Lint rules.** Follow `biome.json`, the TypeScript configs and `pyproject.toml`. Restructure rather than suppress a finding. If a public API or an inherited signature requires an exception, name the rule and reason on that line.

## Communication

For docs, READMEs, PR descriptions, commit messages and agent reports:

- Answer first. Say what changed or what is true, then the evidence. Stop when it is said.
- Each sentence adds a fact, a step or a decision. Delete preamble, restatement and summaries of what was just said.
- Specifics over adjectives: files, commands, ids, numbers, exact errors.
- State what you did not verify, in a few words.
- Respect the reader's time. Remove count announcements ("teaches one thing", "does three things"), filler and repeated explanations. Keep numbers that define behavior or support a result.
- READMEs and the site: one or two sentences of why, then an example, then at most three bullets. Detail goes in the guide or the package README, linked.

## Quality bar

The goal is a small set of libraries that are easy to use correctly and hard to use wrongly. Reviewers check every API change against these rules.

- **Earn each option.** Add an option only for a real caller. Prefer one way to do a thing. Do not export internals: a symbol that only tests use stays internal (tests import it from its module).
- **Same words for the same thing across packages.** `name` and `version` on scorers and judges; `output`/`expected` pickers; `<provider>:<model>` ids; `reporters`, `labels`, `trialTimeoutMs` and `tokenBudget` mean the same everywhere. Adapters reuse core's option names and types.
- **Types infer.** A user should not write generic arguments in the common case. Prove it with a test that uses the API inside `defineEval` without explicit generics.
- **Fail early and loudly.** Validate options when the object is created. Reject `NaN`, `Infinity`, empty strings and out-of-range numbers with a message that names the option and the value.
- **State a flag only when it changed behavior.** For example, `stoppedBy: 'tokenBudget'` only when the budget kept a trial from starting.
- **Docs are part of the change.** Every exported function and option appears in the package README with its default. `pnpm check:docs` checks names, links and that code blocks compile (TypeScript) or type-check (Python); reviewers check options.
- **Gates fail when little ran.** A check, an adapter or `compare` that ran nothing, compared nothing or stopped early must not pass.
- **Validate every user result the same way.** Scorer results, set-check results and option values go through one validator; a bad result is `error`, never a pass.

## Known pitfalls

Mistakes made in this repository that span areas; check new code for them. Write a new one in the file of the area that holds its code, or here when it spans areas, as `- **Pitfall:** what went wrong. **Do this:** the fix.`

- **Pitfall:** Callbacks or events after the work ended (`ctx.attach` from a timed-out task; events after `RunCompleted`). **Do this:** Guard with an `ended`/`closed` flag; late calls do nothing.
- **Pitfall:** A worker's docs name files that a sibling worker renamed. **Do this:** After parallel work, grep the docs for removed paths and run `pnpm check:docs`.
- **Pitfall:** Success flags that are true when nothing ran (empty dataset; run aborted before it started; every case skipped; set checks that skipped in each xdist worker). **Do this:** Reject empty input; set `stoppedBy` when something kept work from starting.
- **Pitfall:** No time limit after removing the runner's own (`timeout: 0`, no `trialTimeoutMs`). **Do this:** A finite default wherever a runner limit is removed (`trialTimeoutMs` 120 s).
- **Pitfall:** One word with several meanings (`expected` as a value, a picker, a literal and a human label). **Do this:** One meaning per word; rename the odd one (`label`).
- **Pitfall:** Names that merge silently (two scorers named `exact` become one series). **Do this:** Validate uniqueness when the run starts.
- **Pitfall:** An adapter that imports `_`-prefixed names from core. **Do this:** Export what adapters need from a public module (`@trialkit/core/adapter`, `trialkit.core.adapter`).
- **Pitfall:** A behavior added to one language's core only (Python rejected duplicate case ids at declaration, TypeScript did not). **Do this:** Pin it in a shared `spec/fixtures/scenarios` file, or in a test in both languages.
- **Pitfall:** A depth limit counted on the value, not on the line that holds it: the reader refused a line that the writer wrote. **Do this:** Count levels as the reader does (the whole event line); round-trip the deepest accepted value in each language.
- **Pitfall:** A recursive walk over user data (`RangeError`, `RecursionError` on deep values). **Do this:** Iterate with an explicit stack, or reject at a fixed depth first; test under a lowered recursion limit.
- **Pitfall:** Agent tooling: setting `TMP`/`TEMP` in a persistent shell broke `uv`; `npm install` in a temp folder landed in an unrelated project. **Do this:** Never change those variables; install into an explicit `--prefix`.
- **Pitfall:** Classifying at the throw site drops wrong answers from pass rates. **Do this:** Use `isInfrastructureError` / `error_class` and `spec/fixtures/error-classes.json`. Wrap infrastructure calls; test each class through both cores and the adapters.
- **Pitfall:** Recorded stacks expose local paths. **Do this:** Use `withoutStacks` for committed histories and relative frames in fixtures. `pnpm check:docs` checks JSON and JSON Lines under `examples/` and `spec/`.
- **Pitfall:** Wall-clock bounds fail under load. **Do this:** Compare `process.cpuUsage()` at two sizes, take the best of several rounds, set `timeout: 0` and prove sensitivity with a quadratic mutant. Vitest uses forks because tests call `process.chdir`. Root timeouts are safety nets.
- **Pitfall:** `pnpm exec` in a mutation copy can rewrite shared `.bin` shims through a junction. **Do this:** Give the copy its own `dist`. Run Vitest by file and the venv Python with `PYTHONPATH` pointing to the copy. Never run `pnpm` or `uv` there; check that `node_modules/.modules.yaml` did not change.
- **Pitfall:** A cleanup that swallows its own error (`unlink(path).catch(() => undefined)`, `contextlib.suppress(OSError)`) leaves a draft that blocks the next write, and nobody learns of it. **Do this:** Report the left-over path in an error with the first error as `cause` (`__cause__`); pass a Python interrupt on as it is, with the report as a note. Test it with a failing delete.

## Keep the docs current

Update the docs in the same change as the code. `pnpm check:docs` catches a missing name (package, spec file, event, directory, check step), a link or heading that the site cannot follow, a code block that does not compile, a stale generated block and an AGENTS.md chain over 32 KiB. It cannot check prose or options, so use this list. Each line names a change, then what to update.

- **A package's public API (`packages/<name>/src/index.ts` exports, options, behavior):** `packages/<name>/README.md`; the root `README.md` if its examples use it; `docs/design.md` (§6 core API, §8 judges, §9 model port, §10 runner adapters, §11 events, results and backends) only when a decision or its reason changes
- **Event shapes (`packages/core/src/events.ts`, `types.ts`):** `spec/schemas/events.schema.json` (bump `SCHEMA_VERSION` only for a breaking change); "Events and reporters" in `packages/core/README.md`; the event table of `docs/design.md` §11 (a row for each event type); the Python implementation when it emits the event
- **A spec fixture or judge template:** the `spec/` contract file that names it (`spec/README.md` lists them; `spec/judge-templates/README.md` for a template); the tests of every implementation that reads it
- **A new package:** the package layout table of `docs/design.md` §5; the root `README.md` if users need it; `packages/<name>/README.md`
- **A release check (added or done):** `docs/design.md` §13, "Release checks"
- **An open question that got an answer:** remove it from `docs/design.md` §14 and record the decision where it applies
- **A `pnpm check` step or a script:** the check table of `CONTRIBUTING.md` and Commands above; `docs/design.md` §5, "CI and package verification"
- **A top-level directory, or a workflow in `.github/workflows/`:** the layout table of `CONTRIBUTING.md`; for a workflow, also the root `README.md` and `docs/design.md` where they describe it
- **The comment action (`action/`: an input, an output, the default marker or the text of the comment):** `action/action.yml`, `action/README.md` (including "Pin the action by commit SHA"), `scripts/test/action-*.test.mjs`; the `comment` job of `.github/workflows/check.yml`, the workflow that `trialkit init` writes (`packages/cli/src/commands/init/workflow.ts`) and the "Pull-request eval gate" of `CONTRIBUTING.md`
- **Runner adapter behavior (`vitest`, `jest`, `node-test`, `packages/core/src/adapter.ts`, `test-form.ts`, `test-body.ts`):** `fixtures/contract/expected.mjs`, `definitions.ts` and the harness of the runner; the README of each adapter; "Runner adapters" in `packages/core/README.md`; `docs/design.md` §10 only when a decision or its reason changes
- **The classification of thrown values (`packages/core/src/errors.ts`, `python/core/src/trialkit/core/_errors.py`):** `spec/fixtures/error-classes.json`, `spec/errors.md`, "Errors" in `packages/core/README.md`, "Errors and failures" in `docs/guide.md`, and the error classification rule above. Update `docs/design.md` §6–7 when a decision changes.
- **The studio (`packages/studio`: the studio file, the page, the child protocol, the security rules):** the protocol in `spec/` first (`schemas/studio-protocol.schema.json`, `fixtures/studio-protocol/`, `studio-protocol.md`); `packages/studio/README.md`, where the Studio docs live; the studio file and README of `examples/config-from-db`; `docs/design.md` §15 only when a decision or its reason changes
- **An example (`examples/<name>`):** its `README.md`. The root `README.md` shows `minimal`'s eval file and output; "An example report" in `docs/guide.md` shows the `compare-models` block; the README of `config-from-db` shows an excerpt of `triage.studio.ts`. The root `README.md`, `docs/guide.md` and `examples/support-triage/README.md` link the focused examples (`quickstart-pytest`, `replay`, `history`, `blackbox`, `generate-cases`, `metric-recipes`). The root `README.md` and the agent sessions section of `docs/guide.md` link `agent`.
- **A recording:** Follow the per-example commands in [examples/AGENTS.md](examples/AGENTS.md). Only a person starts paid recordings. Update reports, documented costs and expected promotion decisions when their source data changes. A Studio save changes `db.json`; keep that change only when intentional.
- **A history that a report shows (`examples/*/history*`), `REPORTS` in `scripts/reports.mjs`, or the Markdown that `trialkit report` writes:** run `pnpm docs:reports` after `pnpm build`. It rewrites each block between `<!-- report:start <name> -->` and `<!-- report:end -->`, and `pnpm check:docs` fails for a stale one. Never edit a block by hand. The site shows the same blocks and adds the HTML report (`site/scripts/report-pages.mjs`).
- **A competitive fact, feature row, version, peer range or dependency count:** update `docs/comparison.json`: the value, source URL, retrieval date, measurement and verified status of each fact. A feature row also needs a `status`, a `group` when its matrix has groups, and, for a `gap`, a `plan`. Put a DeepEval metric row in `checklists.DeepEval` (the metric checklist page) and any other feature row in `features.<tool>` (the comparison page). Run `pnpm docs:comparison`; never edit the README comparison block by hand. `pnpm check:docs` and `pnpm test:comparison` check the block, the links and the rendered pages.
- **Code blocks:** TypeScript must compile; Python must pass `mypy --strict`. After `pnpm build` and `uv sync`, `pnpm check:docs` checks the files listed in `scripts/check-doc-code.mjs` and `scripts/check-doc-code-python.mjs`, not every example README. Define app-owned names in `scripts/doc-code-prelude.d.ts`, `scripts/doc-code-app/` or `scripts/doc-code-python/`. Mark an intentional exception with `<!-- not type-checked: reason -->` above the block.
