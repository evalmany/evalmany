# AGENTS.md

Instructions for coding agents and contributors in this repository. Layout, requirements and the check table: [CONTRIBUTING.md](CONTRIBUTING.md). Design: [docs/design.md](docs/design.md).

## Commands

Run `pnpm check` before you commit.

```sh
pnpm install && uv sync
pnpm check     # the gate; the check table of CONTRIBUTING.md lists its steps
pnpm format    # Biome (TypeScript, JSON, Markdown, YAML) and ruff fixes; run it after doc edits
node scripts/parity.mjs   # the properties that the TypeScript and Python cores must share, with fixed seeds; run pnpm build and uv sync first. Add part of a name to run some (`node scripts/parity.mjs reading`); a failure prints the seed and the smallest case
node scripts/contract.mjs jest   # the contract suite for one runner (vitest, jest, node-test) or one fixture workspace (jest-30); run pnpm build first
node scripts/changed-check.mjs   # which test files `vitest run --changed` selects in the example for a prompt, dataset, unit test, service, eval definition, model wiring or label change; run it after you add a test file or an import to the example
pnpm docs:reports      # write the report blocks of the docs (`trialkit report` on the histories of the examples); run it after pnpm build, and after a history changes
pnpm docs:comparison   # write the README comparison block from docs/comparison.json (the site renders the comparison pages from it at build time); evidence refresh is manual, no network
pnpm test:comparison   # comparison generator and page tests (also included in pnpm test)
pnpm generate:templates   # write what the templates of spec/ determine; run pnpm build first, pnpm format after (--check lists stale files)
```

## Areas

Each area has an `AGENTS.md` with the known pitfalls of its code, and a `CLAUDE.md` that holds `@AGENTS.md`. Read the file of an area before you change code in it: a tool that starts at the repository root may not load it. This file holds the rules for the whole repository and the pitfalls that span areas. Put a new pitfall in the file of the area that holds its code, or here when it spans areas. Codex reads the `AGENTS.md` files from the root down to its working folder, 32 KiB at most together, so keep each file short; `pnpm check:docs` checks the total for every folder.

- [`packages/AGENTS.md`](packages/AGENTS.md): the TypeScript packages: types, reporters, runner adapters, package metadata, tests.
- [`packages/core/AGENTS.md`](packages/core/AGENTS.md): `@trialkit/core`: timers, aborts, errors, `describeValue`, the run reader.
- [`packages/cli/AGENTS.md`](packages/cli/AGENTS.md): the `trialkit` CLI: `compare` and its gate.
- [`packages/studio/AGENTS.md`](packages/studio/AGENTS.md): `@trialkit/studio`: the page, the child protocol, deadlines, saved cases.
- [`python/AGENTS.md`](python/AGENTS.md): the Python packages: event loop, threads, the pytest plugin, secrets.
- [`spec/AGENTS.md`](spec/AGENTS.md): the shared fixtures, schemas and templates: readers, case files, numbers, `null`, scenarios, judge options, MLflow, case reasons.
- [`examples/AGENTS.md`](examples/AGENTS.md): the example apps and their recordings.
- [`scripts/AGENTS.md`](scripts/AGENTS.md): the build, packaging, typecheck, contract and docs scripts, and the CI workflows in `.github/`.

## Rules

- **No paid calls in tests or CI.** Never call a model or another paid API from a test, a script that `pnpm check` runs, or a CI job that runs without a person starting it. Mock at the HTTP boundary: give the app's real SDK client a fake `fetch` (`examples/support-triage/test/fake-openai.ts`). To run a whole eval in CI, record the HTTP replies once and replay them with `@trialkit/replay` (`examples/minimal/openrouter.ts`). Real-model work is an on-demand `pnpm record` command or a manually started `evals.yml` workflow.
- **No runtime dependencies.** Packages declare `@trialkit/core` and the technology they integrate as peers. `scripts/verify-packages.mjs` enforces this, plus no exact pins, no open-ended peer ranges, no install scripts, no peer types in published declarations, a peer for every module that `dist` imports, the npm metadata, one version for all packages, and absolute README links. It also installs the packed tarballs into a scratch project and compiles an app against them under each `moduleResolution` (`scripts/install-test.mjs`).
- **Consumer compatibility.** Each integration range starts at the lowest version in its major with the APIs we use and no known security advisory, including for exactly pinned companions. Drop a major if no release clears all advisories. Packed-package checks must include normal strict peer resolution and actual runner execution with saved JSONL verdicts. A typecheck after `--legacy-peer-deps` proves declarations, not consumer installation. Tests cover the minimum version of each declared major as well as its current installed release.
- **Runtime-neutral packages.** `core`, `scorers`, `judge` (with its model clients), `replay`, `report-mlflow` and `report-otel` use only ECMAScript and web APIs; Node.js code goes in a `src/node/` subpath. Biome enforces it (`biome.json`).
- **No global state.** Never read environment variables, patch globals or register providers in a package. The app passes settings in options.
- **Errors are not failures, and failures are not errors.** A thrown value ends a trial in `error` only when it is about infrastructure or when core made it about a mistake in the use of trialkit. `spec/errors.md` has the exact infrastructure rule for both languages. Every other throw from a task, scorer, set check's `evaluate` or test body is a `fail`, with its message as the reason. For an error of your own that the rule does not recognize (a plain `Error('HTTP 502')`), throw `infrastructureError`. A judge wraps its model call errors in `infrastructureError`.
- **Version what you compare.** Change a scorer's or judge template's `version` when its logic or text changes. Until the first publish, `pnpm generate:templates` rewrites a metric template in place.
- **Contracts first.** A change to an event shape, a fixture or a judge template starts in `spec/`; update both implementations in the same change.
- **Tests:** comprehensive, deterministic and isolated. Cover realistic use, edge cases and the permutations of options that change behavior; each fix gets a test that fails before it. Every behavior that a doc promises has a test that fails when the behavior breaks: break the code once, see the test fail, and say so in the change. No wall-clock sleeps or wall-clock bounds unless the test is about a real timer (say why in a comment). Test behavior a user can see; do not pin incidental text.
- **Writing:** docs and comments in plain technical English (ASD-STE100 style): short sentences, active voice, the same term for the same thing. Biome formats Markdown; run `pnpm format` after doc edits.

## Code

Every change is judged on these, in this order:

- **Minimal.** The smallest code that does the job. No speculative options, layers or abstractions; delete dead code and code a change made obsolete.
- **Low coupling.** A module depends on as little as it can, through public names only. No cycles. Packages share code through `@trialkit/core` subpaths, not copies.
- **Idiomatic.** Write the language and runner as their users expect: TypeScript with inferred types, Python with keyword arguments and `snake_case`, each test runner through its public API.
- **Clean and clear.** Names say what a thing is. One responsibility per function; split a function when it needs a comment to explain its parts. Biome's complexity limit is a ceiling, not a target.
- **Decomposed for reuse.** Shared rules live in one place (one validator, one reader, one classifier) and every caller uses it.
- **Tested.** See the test rule above. Coverage of a branch without an assertion on its result does not count.
- **Lint rules.** Biome and `tsc` refuse a nested ternary, a shadowed name, a useless `else`, a thrown non-`Error`, `forEach`, `0 < x`, `n: number = 1`, a spread on an accumulator, a `!a || !b` that De Morgan shortens, an import cycle, a `switch` that misses a case or falls through, a missing `return`, and `value.key` on an index signature (destructure it). ruff refuses a boolean as a positional parameter or argument (`FBT`: write `passed=True`, and put `*` before a boolean parameter), a function with more than 6 returns, 12 branches or 5 parameters (`PLR0911`, `PLR0912`, `PLR0913`: split it), a comprehension that only copies (`C4`), a missing `return` and an `else` after a `return` (`RET`), `lambda: {}` (`PIE`) and a loop that a comprehension replaces (`PERF`). Rename or restructure. Write `// biome-ignore <rule>: <reason>` or `# noqa: <rule> - <reason>` only where the rule is wrong for that line: a public Python function that has one keyword for each documented option (`PLR0913`), or a signature that a base class sets.

## Communication

For docs, READMEs, PR descriptions, commit messages and agent reports:

- Answer first. Say what changed or what is true, then the evidence. Stop when it is said.
- Each sentence adds a fact, a step or a decision. Delete preamble, restatement and summaries of what was just said.
- Specifics over adjectives: files, commands, ids, numbers, exact errors.
- State what you did not verify, in a few words.
- Respect the reader's time. Remove count announcements ("teaches one thing", "does three things"), filler and repeated explanations. Keep numbers that define behavior or support a result.
- READMEs and the site: one or two sentences of why, then an example, then at most three bullets. Detail goes in the guide or the package README, linked.

## Quality bar

The goal is a small set of libraries that are easy to use correctly and hard to use wrongly. Before you add or change an API, check it against these rules; reviewers check every change against them.

- **Earn each option.** Add an option only for a real caller. Prefer one way to do a thing. Do not export internals; a symbol that only tests use stays internal (import it from its module in tests).
- **Same words for the same thing across packages.** `name` and `version` on scorers and judges; `output`/`expected` pickers; `<provider>:<model>` ids; `reporters`, `labels`, `trialTimeoutMs`, `tokenBudget` mean the same everywhere. Adapters reuse core's option names and types instead of copying them.
- **Types infer.** A user should not write generic arguments in the common case. Prove it with a test that uses the API inside `defineEval` without explicit generics.
- **Fail early and loudly.** Validate options when the object is created; reject `NaN`, `Infinity`, empty strings and out-of-range numbers with a message that names the option and the value.
- **State a flag only when it changed behavior.** For example, `stoppedBy: 'tokenBudget'` only when the budget kept a trial from starting.
- **Docs are part of the change.** Every exported function and option appears in the package README with its default. `pnpm check:docs` checks names (packages, spec files, events, directories, check steps), links and that the code blocks of the READMEs and docs compile (TypeScript) or type-check (Python), not options; reviewers check options.
- **Gates fail when little ran.** A check, an adapter or `compare` that ran nothing, compared nothing, or stopped early must not pass.
- **Validate every user result the same way.** Scorer results, set-check results and option values go through one validator; a bad result is `error`, never a pass.

## Known pitfalls

Mistakes made in this repository so far that span areas. Check new code for them. The pitfalls of one area are in the file of that area (see Areas). Write a new one as `- **Pitfall:** what went wrong. **Do this:** the fix.`

- **Pitfall:** Callbacks or events after the work ended (a timed-out task calling `ctx.attach`; events after `RunCompleted`). **Do this:** Guard with an `ended`/`closed` flag; late calls do nothing.
- **Pitfall:** A worker's docs name files that a sibling worker then renamed. **Do this:** After parallel work, grep the docs for removed paths; run `pnpm check:docs`.
- **Pitfall:** Success flags that are true when nothing ran (empty dataset; run aborted before it started; every case skipped; set checks that skipped in each xdist worker). **Do this:** Reject empty input; set `stoppedBy` when something kept work from starting.
- **Pitfall:** No time limit after removing the runner's own (`timeout: 0`, no `trialTimeoutMs`). **Do this:** A finite default wherever a runner limit is removed (`trialTimeoutMs` 120 s).
- **Pitfall:** One word with several meanings (`expected` as a value, a picker, a literal and a human label). **Do this:** One meaning per word; rename the odd one (`label`).
- **Pitfall:** Names that merge silently (two scorers named `exact` become one series). **Do this:** Validate uniqueness when the run starts.
- **Pitfall:** An adapter that imports `_`-prefixed names from core. **Do this:** Export what adapters need from a public module (`@trialkit/core/adapter`, `trialkit.core.adapter`).
- **Pitfall:** A behavior added to one language's core only (Python rejected duplicate case ids at declaration, TypeScript did not). **Do this:** Pin it in a shared `spec/fixtures/scenarios` file or a test in both languages.
- **Pitfall:** A depth limit counted on the value, not on the line that holds it: the reader refused a line that the writer wrote. **Do this:** Count levels the way the reader does (the whole event line); round-trip the deepest accepted value in each language.
- **Pitfall:** A recursive walk over user data (`RangeError`, `RecursionError` on deep values). **Do this:** Iterate with an explicit stack, or reject at a fixed depth first; test under a lowered recursion limit.
- **Pitfall:** Agent tooling: setting `TMP`/`TEMP` in a persistent shell broke `uv`; `npm install` in a temp folder landed in an unrelated project. **Do this:** Never change those variables; install into an explicit `--prefix`.
- **Pitfall:** A relative link in a README (`../../docs/design.md`): npm and PyPI cannot follow it, and 10 links broke. **Do this:** An absolute `https://github.com/lzehrung/trialkit/blob/main/...` link; `verify-packages` checks every README.
- **Pitfall:** One rule for "error or fail" written twice, or a throw-site shortcut: any throw counted as `error` (a `JSON.parse` error on the model's reply left the pass rates, so a gate on rates passed), a list of assertion-error shapes (it missed the custom matchers of Vitest), or a plain `Error('HTTP 502')` counted as `fail` (no signal that says outage). **Do this:** One rule per language, `isInfrastructureError` and `error_class`, pinned by `spec/fixtures/error-classes.json`; an error of your own that is about infrastructure carries `infrastructureError`; a client that wraps a call (the judge) wraps what the call throws; test a row of each class in both languages and through the adapters.
- **Pitfall:** A path of the machine that made the data, in a committed file: the `stack` of an error in a recorded history, and `E:/git repos/...` in a spec fixture. **Do this:** A history that goes into Git passes through `withoutStacks` (`examples/compare-models/compare-models.ts`); a fixture has relative frames; `pnpm check:docs` fails for a local path in a JSON or JSON Lines file of `examples/` and `spec/`.
- **Pitfall:** A wall-clock limit or ratio in a test (`scale.test.ts` failed in 4 of 14 runs under load: 10 000 cases took 60 s of wall time and 3.5 s of CPU time), and Vitest's default 5 s and 10 s limits, which stopped tests of 55 ms; `--pool=threads` failed 39 tests that call `process.chdir`. **Do this:** Compare the CPU time (`process.cpuUsage()`) of the same work at two sizes, take the least of several rounds, and set `timeout: 0`; prove it with a quadratic mutant. Every Vitest config has `pool: 'forks'`, and the root config has safety-net limits (60 s, 120 s), not bounds: `scripts/test/vitest-config.test.mjs`.
- **Pitfall:** A gate that skips when a tool is missing: `pnpm smoke` without Bun or Deno, and `pytest.importorskip` for a dev plugin, passed after they checked less. **Do this:** Fail when `CI` is set (`runInOtherRuntimes` in `scripts/smoke-runtimes.mjs`, `python/pytest/tests/environment.py`), and skip only on a developer's machine.
- **Pitfall:** A private copy of the repository for a mutation test, with `node_modules` joined by a junction: `pnpm exec` in the copy ran an install through the junction, wrote the paths of the copy into `node_modules/.modules.yaml`, the workspace state and every `.bin` shim of the real tree, and the next `pnpm` there installed for 98 s. **Do this:** Run the tools of a copy by file, never through `pnpm` or `uv`: `node node_modules/vitest/vitest.mjs run <file>`, and the `python` of the venv with `PYTHONPATH` set to the `src` of the copy. Give the copy its own `dist`. Check the date of `node_modules/.modules.yaml` afterwards.
- **Pitfall:** A cleanup that swallows its own error (`unlink(path).catch(() => undefined)`, `contextlib.suppress(OSError)`) leaves a draft that blocks the next write, and nobody learns of it. **Do this:** Report the left-over path in an error with the first error as `cause` (`__cause__`); pass a Python interrupt on as it is, with the report as a note. Test it with a failing delete.

## Keep the docs current

Update the docs in the same change as the code. `pnpm check:docs` catches a missing package, spec file, event, directory or check step, and a link or heading that the site cannot follow; it cannot check prose, so use this list. Each line names a change, then what to update with it.

- **A package's public API (`packages/<name>/src/index.ts` exports, options, behavior):** `packages/<name>/README.md`; root `README.md` examples if they use it; the matching section of `docs/design.md` (§6 core API, §8 judges, §9 model port, §10 runner adapters, §11 events and reporters) only when a decision or its reason changes
- **Event shapes (`packages/core/src/events.ts`, `types.ts`):** `spec/schemas/events.schema.json` (bump `SCHEMA_VERSION` only for a breaking change); the "Events and reporters" section of `packages/core/README.md`; the event table of `docs/design.md` §11 (one row for each event type); the Python implementation when it emits events
- **A spec fixture or judge template:** the contract file of `spec/` that names it (`spec/README.md` lists them; for a judge template, `spec/judge-templates/README.md`); the tests of every implementation that reads it
- **A new package:** the package layout table of `docs/design.md` §5; root `README.md` if users need it; `packages/<name>/README.md`
- **A check that a person runs before a release (added or done):** `docs/design.md` §13, "Release checks"
- **An open question that got an answer:** `docs/design.md` §14: remove it and record the decision where it applies
- **A `pnpm check` step or a script:** the check table of `CONTRIBUTING.md` and the Commands section of this file; `docs/design.md` §5, "CI and package verification"
- **A top-level directory:** the layout table of `CONTRIBUTING.md`
- **Runner adapter behavior (`vitest`, `jest`, `node-test`, `core/src/adapter.ts`, `core/src/test-form.ts`, `core/src/test-body.ts`):** `fixtures/contract/expected.mjs`, `definitions.ts` and the harness of the runner; the README of each adapter; the Runner adapters section of `packages/core/README.md`; `docs/design.md` §10 only when a decision or its reason changes
- **The classification of thrown values (`packages/core/src/errors.ts`, `python/core/.../errors.py`):** `spec/fixtures/error-classes.json` and `spec/errors.md`, which state the rule once; the Errors section of `packages/core/README.md`; the "Errors and failures" section of `docs/guide.md`; the "Errors are not failures" rule of this file; `docs/design.md` §6 (Errors) and §7 only when the decision or its reason changes
- **The example app (`examples/support-triage`):** its `README.md`; after a change to the prompt, the models, the judge rubric or a judge template, re-record `evals/cassettes/` with `pnpm record` (paid; a person runs it), or replay answers 404
- **The minimal example (`examples/minimal`):** its `README.md`, and the root `README.md`, which shows its eval file and its output; after a change to the prompt, a model, the rubric or a ticket, re-record `cassette.json` with `pnpm record`
- **The compare-models example (`examples/compare-models`):** its `README.md`, whose report blocks `pnpm docs:reports` writes, and the "An example report" section of `docs/guide.md`, which shows its block; after a change to the prompt, a ticket, a question, the rubric, the scorers or a model, record twice with `pnpm record` or `pnpm record --set routing` (paid; a person runs it), or `pnpm test` fails
- **The config-from-db example (`examples/config-from-db`):** its `README.md`, whose report block `pnpm docs:reports` writes; the excerpt of `triage.studio.ts` in its README, when the studio file changes; after a change to a row of `db.json` (a config or a ticket), a prompt, the scorer, a label or `src/classify.ts`, delete `history/` when the tickets or the check changed, and record twice with `pnpm record` (paid; a person runs it). Then update the numbers in the README and the expected decision in `promote.test.ts`, or `pnpm test` fails. A save in the studio rewrites `db.json`: run `git checkout db.json` unless you mean to record again
- **The studio (`packages/studio`: the studio file, the page, the child protocol, the security rules):** the protocol in `spec/` first (`schemas/studio-protocol.schema.json`, `fixtures/studio-protocol/`, `spec/studio-protocol.md`); `packages/studio/README.md`, where the Studio docs live; the studio file and the README of `examples/config-from-db`; `docs/design.md` §15 only when a decision or its reason changes
- **A focused example (`examples/quickstart-pytest`, `examples/replay`, `examples/history`, `examples/blackbox`):** Its README and the links in the root README, `docs/guide.md` and `examples/support-triage/README.md`. Keep the default commands offline. Replay records a local fake HTTP backend; history generates real runs of deterministic rules. No paid recording is needed.
- **A workflow in `.github/workflows/`:** the layout table of `CONTRIBUTING.md`; root `README.md` and `docs/design.md` where they describe it
- **A history that a report shows (`examples/*/history*`), `REPORTS` in `scripts/reports.mjs`, or the Markdown that `trialkit report` writes:** Run `pnpm docs:reports` after `pnpm build`. It makes again each block between `<!-- report:start <name> -->` and `<!-- report:end -->` in the docs, and `pnpm check:docs` fails for a block that is out of date. Never edit a block by hand. The site shows the same blocks and adds the HTML report (`site/scripts/report-pages.mjs`).
- **A competitive fact, feature row, version, peer range or dependency count:** Update `docs/comparison.json`: value, source URL, retrieval date, measurement and verified status for each fact. A feature row also needs a `status`, a `group` when its matrix has groups, and, for a `gap`, a `plan`. Put a DeepEval metric row in `checklists.DeepEval` (the metric checklist page) and any other feature row in `features.<tool>` (the comparison page). Run `pnpm docs:comparison`. Never edit the README comparison block by hand. `pnpm check:docs` checks the block and the links of both pages; `pnpm test:comparison` checks rewriting, unverified facts, feature rows and the rendered pages. The site renders both pages from the JSON at build time; no page is committed.
- **A code block in a README or a doc:** TypeScript must compile and Python must pass `mypy --strict` (a block may `await` at the top and leave a function untyped): `pnpm check:docs` checks each block against the built packages (run `pnpm build` and `uv sync` first). A name that the app of the reader defines and no package exports goes in `scripts/doc-code-prelude.d.ts` or `scripts/doc-code-python/`; a relative module that a `*/` pattern cannot tell apart (`./src/x` vs `../src/x`) is a real file in `scripts/doc-code-app/`. A block that cannot compile gets `<!-- not type-checked: reason -->` on the line above it.
