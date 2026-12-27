# @evalmany/studio

> Unpublished, in development: this package is `private` and is not on npm. It works and is tested, but its API and page may change, or the package may be removed. Do not build a workflow that depends on it yet.

Use Studio locally to edit config and cases interactively; use [`evalmany compare`](https://github.com/evalmany/evalmany/blob/main/packages/cli/README.md) in CI to gate promotion.

A local page to edit an eval's config and cases, run trials, compare with the saved config, and save a candidate. Your app owns the config and cases; the studio has no store.

## Install

Studio is not on npm. Use it from a clone of the repository, as [`examples/config-from-db`](https://github.com/evalmany/evalmany/blob/main/examples/config-from-db/README.md) does.

It requires Node.js 22.23.4 or later and TypeScript 5.4 or later. Peers: `@evalmany/core` and `evalmany`. ESM, with a CommonJS build of `@evalmany/studio/draft`.

## Example

A studio file connects an eval to your app's model client and its config and case stores:

```ts
// evals/triage.studio.ts
import { studio } from '@evalmany/studio';
import { type Config, queryTickets, readConfig, writeCandidate, writeTickets } from '../src/db.ts';
import { client } from './client.js'; // your app's OpenAI SDK client
import { triageEval } from './triage.eval.ts';

export default studio({
  eval: (config: Config) => triageEval(client, config),
  runOptions: (config) => ({ labels: { model: config.model } }),
  config: {
    load: () => readConfig('candidate'),
    save: (next, { loaded }) => writeCandidate(next, { expect: loaded }),
  },
  cases: {
    load: async () => (await queryTickets()).rows,
    save: (next, { loaded }) => writeTickets(next, { expect: loaded }),
  },
});
```

Start the server with the file, then open the address that it prints:

```sh
npx evalmany-studio evals/triage.studio.ts
# http://127.0.0.1:41873/?token=<64 hexadecimal characters>
```

- Runs can make real model calls. The page estimates trial attempts only for the loaded saved settings, not provider calls.
- Save a candidate, not production. Use [`evalmany compare`](https://github.com/evalmany/evalmany/blob/main/packages/cli/README.md) in CI or a promotion script to gate promotion.
- See the complete [`examples/config-from-db`](https://github.com/evalmany/evalmany/blob/main/examples/config-from-db/README.md) app and the [design](https://github.com/evalmany/evalmany/blob/main/docs/design.md#15-studio-alpha-parked).

## Command

`evalmany-studio <file> [--port <n>]` starts the server, prints the address of the page, and runs until `Ctrl+C`.

| Argument       | Default     | Meaning                                                                                                                   |
| -------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------- |
| `<file>`       | Required    | The studio file: a module whose default export is the result of `studio()`. A relative path starts in the current folder. |
| `--port <n>`   | A free port | An integer from 0 to 65535. `0` lets the system choose.                                                                   |
| `--help`, `-h` | None        | Prints the usage and exits with code 0.                                                                                   |

A bad argument exits with code 2. A server that cannot start exits with code 1.

## The studio file

`studio(definition)` validates and returns the definition. Export it as the module's default. It accepts exactly one of `eval` and `test`; unknown or invalid fields throw. The package exports the `StudioDefinition`, `StudioTestDefinition` and `StudioRunOptions` types.

| Field                           | Contract                                                                                                                                                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eval(config)`                  | Builds an eval with the selected config. The selected cases and page trial count replace `dataset.cases` and `trials`; the dataset id and remaining policy stay unchanged.                                              |
| `test`                          | Instead of `eval`, run a test file. See [Test files](#test-files).                                                                                                                                                      |
| `runOptions(config)`            | Optional run options; see [Run options](#run-options).                                                                                                                                                                  |
| `config.load()`                 | Returns a plain object of JSON values, or a promise of one.                                                                                                                                                             |
| `config.save(next, { loaded })` | Saves a completed run's config. Refuse a stale write if the store no longer holds `loaded`.                                                                                                                             |
| `cases.load()`                  | Optional; returns case rows accepted by [`casesFromRows`](https://github.com/evalmany/evalmany/blob/main/packages/core/README.md#cases-from-rows). Without it, cases come from the eval or test file and are read-only. |
| `cases.save(next, { loaded })`  | Optional; saves checked case rows. Without it, cases are read-only. Refuse a stale write if the store no longer holds `loaded`.                                                                                         |

Each load, run and save imports the file in a new child process. Code edits apply to the next action. The child sends protocol on stdout and redirects `console.log` to stderr; errors show the child output. See the [protocol](https://github.com/evalmany/evalmany/blob/main/spec/studio-protocol.md#studio-protocol).

Studio keeps the original loaded config for comparison and passes it to `config.save` as `loaded`. During load, `runOptions` and `eval` receive a working copy.

Config is displayed and recorded, so do not put secrets in it. Validate config fields used by your eval, such as endpoints and tools.

## Run options

`runOptions(config)` returns options for one run. The studio reads each supported own field once, including non-enumerable fields. Inherited fields do not set options. The studio adds its defaults, and the label `studio: 'true'` replaces any label of that name. As in core, a field set to `null` or `undefined` is not supplied.

| Field          | Default              | Meaning                                                                                                                                                                                        |
| -------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `labels`       | `{ studio: 'true' }` | String run labels. Reports group runs by them (`evalmany report eval-studio --by model`).                                                                                                      |
| `tokenBudget`  | No budget            | Positive integer limit for the input and output tokens that tasks report with `ctx.addUsage`. Running trials finish; later work does not start. The page says so when no trial reported usage. |
| `maxErrors`    | `10`                 | Positive integer limit for `error` trials. Core has no limit by default.                                                                                                                       |
| `runTimeoutMs` | `600000`             | Case-execution deadline in milliseconds, an integer from 1 through 2147483647. Set checks and reporter closing can continue after it. Core has no deadline by default.                         |
| `concurrency`  | `1`                  | The number of cases that run at the same time (core's default). Trials of one case stay in sequence.                                                                                           |

Other options are not available: `config` comes from the page, `signal` is the Stop button, the trial count comes from the page, and `trialTimeoutMs` keeps core's default of 120 seconds. The reporters write the run to `eval-studio/` and send its events to the page.

A run that `tokenBudget`, `maxErrors` or `runTimeoutMs` stops ends as a partial run. It stays in `eval-studio/`, and the page names the limit that stopped it. A partial run is not a completed run: you cannot save it or compare it.

## Test files

Use `test` in place of `eval` to run an existing `describeEval` test file in your own runner. The runner config, setup files, hooks, fixtures and assertions apply.

```ts
// evals/triage.studio.ts
import { studio } from '@evalmany/studio';
import { queryTickets, readConfig, writeCandidate, writeTickets } from '../src/db.ts';

export default studio({
  test: { runner: 'vitest', file: './triage.eval.test.ts' },
  config: {
    load: () => readConfig('candidate'),
    save: (next, { loaded }) => writeCandidate(next, { expect: loaded }),
  },
  cases: {
    load: async () => (await queryTickets()).rows,
    save: (next, { loaded }) => writeTickets(next, { expect: loaded }),
  },
});
```

```ts
// evals/triage.eval.test.ts
import { studioDraft } from '@evalmany/studio/draft';
import { describeEval } from '@evalmany/vitest';
import { expect } from 'vitest';
import { type Config, readConfigSync, readTicketsSync } from '../src/db.ts';
import { triage } from '../src/triage.ts';
import { client } from './client.js'; // your app's OpenAI SDK client

const studioRun = studioDraft<Config, string, string>(process.env['EVALMANY_STUDIO_DRAFT']); // undefined outside the studio
const config = studioRun?.config ?? readConfigSync('production');
const cases = studioRun?.cases ?? readTicketsSync();
describeEval(
  'triage',
  {
    task: (input: string) => triage(client, config, input),
    trials: 3,
    ...studioRun?.options,
    config,
  },
  (it) => {
    it.for(cases)('$id', async ({ input, expected }, { run }) =>
      expect(await run(input)).toBe(expected),
    );
  },
);
```

- **Runner and arguments:** `test.runner` is `vitest`, `jest`, or `node-test`; `test.file` resolves relative to the studio file. `args` defaults to `[]` (before the file for `node-test`; after for Vitest and Jest). Use `NODE_OPTIONS` for Vitest/Jest Node.js flags. `runOptions` cannot set `concurrency` with `test`.
- **Vitest projects:** Pass `args: ['--project', 'evals']` only if your Vitest config defines a project named `evals`. Omit `args` to use your config's normal selection.
- **Draft snapshot:** The runner starts in the studio's working directory and receives `EVALMANY_STUDIO_DRAFT`. `studioDraft<C, I, E>(path)` from `@evalmany/studio/draft` reads the snapshot synchronously and returns `StudioDraft<C, I, E> | undefined` (`config`, `cases`, `options`).
- **Type arguments:** `studioDraft<C, I, E>(path)` cannot infer types from a path. Pass config, input, and expected type arguments for typed values; otherwise `config` defaults to `Record<string, unknown>`.
- **Applying options:** Spread `studioRun?.options` after the test's defaults to apply `trials`, `labels`, `maxErrors`, `runTimeoutMs`, optional `tokenBudget` and `filter`, and the JSONL reporter. Studio labels replace the test's labels.
- **Case selection:** Select cases by ID. Edited or new cases require a row-driven test such as `it.for(cases)`; Studio cannot change hard-coded inputs. Without `cases`, the first Run without comparing runs the whole file and discovers read-only cases.
- **Read-only discovered cases:** Discovered cases keep their observed first-input identity separately from display attachments. Assertion-only bodies (no task input) and tasks that mutate displayed input rerun unchanged; a changed first input fails.
- **Verification:** Studio verifies config, labels, trial count, and selected input hashes, requiring one completed run. Mismatches, missing cases, crashes, and unexplained exits fail.
- **Exit code 1 and limits:** Exit code 1 requires a failed or errored case/check, a partial check, or a limit stop. An `xpass` passes with a warning and cannot explain exit code 1. A limit-stopped run may leave selected cases unstarted and stay partial; the event stream cannot prove the test enforced `tokenBudget` or `maxErrors`.
- **Teardown and force exit:** Close app resources in teardown. Jest users can add `--forceExit` to `args`; `node:test` users can add `--test-force-exit` when their Node.js version supports it.
- **Cleanup kill:** After `RunCompleted`, Studio gives the runner 1 s to exit, then kills it (`SIGKILL` on POSIX; `SIGTERM` handlers cannot change cleanup status) and keeps validated results. Studio ignores its cleanup kill, though runner exit codes still apply if an inherited pipe delays close.

## The page

- **Selection and reset:**
  - The page edits config and (when `cases.save` is supplied) cases. All loaded cases start selected.
  - Trial count starts at the saved eval's policy, or `1` when unknown.
  - Reset restores saved values while keeping the trial count and selection of remaining cases.
  - The page displays trial results and [trajectories](#trajectories), marking edits made after a run.
  - Skipped trials show an ended attempt and reason, not a permanently running or scored trial.
- **Field formatting:**
  - Mounted JSON fields keep JSON formatting across repeated edits, Run, and Save, even when values become strings or booleans.
  - Case IDs keep accepted line breaks, including original CRLF when browsers normalize textarea endings.
  - Strings with a NUL character, including case IDs, use a JSON field. Keep the quotes and edit `\u0000` as a JSON escape. A literal replacement character (`�`) and literal escape text are not NUL.
  - When a form has an error, plain-text edits stay text even if they look like JSON numbers.
  - Optional case fields set to `null` count as absent, not as edits.
- **Attempt estimate:**
  - The page bounds attempts for loaded saved settings only: `selected cases × (form trials + saved errorRetries)`.
  - It shows no bound for your draft or for both sides; a test file resolves its policy at runtime. Early stop can reduce attempts, and a body, scorer, or judge can make multiple provider calls per attempt.
- **Saving changes:**
  - Changes live in server memory until Save. Save requires edits and a completed run with the requested config, zero error cases or trials, and at least one `pass` or `fail` case.
  - Every changed or new case row must have a counted trial of its current version in that run (the page names untested rows). Unchanged rows can stay unrun to save config on a subset; explicit deletions need no trial.
  - Save calls `config.save` then `cases.save` for changed values only, in separate child processes (not one transaction).
  - After a save or refused save, Studio reloads the stores while keeping unsaved edits. If reload fails, edits stay and the page reports the error.
- **Stopping and reports:**
  - Stop cancels a load, run, or save. Save callbacks receive no abort signal, so use atomic writes or transactions against Stop or deadline kills.
  - Reload before saving again after a stopped or timed-out load or save.
  - Prepare and open trial detail to view a one-use HTML report for a run.

## Run and compare

- **Run without comparing:** Runs only your draft changes.
- **Run and compare:** Snapshots selected rows, trial count, saved config, and draft changes, then runs both sides in `eval-studio/`. A failed saved side does not stop your candidate run.
- **Saved-run reuse:** Studio reloads saved settings and the candidate run before reuse. It reuses the latest clean saved-side run only when the run matches on eval name, config, full labels, trial policy, scorer names and versions, dataset hash, input hashes, and exact selected unchanged rows.
- **Label and evidence rules:** Label keys and values must match regardless of key order (including lone surrogates). Missing saved labels disable reuse; draft labels can differ. Malformed optional evidence (like a broken trajectory or task output attachment) is omitted from Trials and does not block reuse when identity and results match.
- **Clean-run and fallback rules:** A clean run reached `pass` or `fail` on at least one case with no interruption, error case, or error trial (including retried errors). Test-file datasets cannot prove full row values and always rerun. Studio also runs the saved side first if the candidate file disappears before Studio reads trial details.
- **Comparison and verdict:** [`compareRuns`](https://github.com/evalmany/evalmany/blob/main/packages/cli/README.md) compares both runs (edited cases compare because both sides share the same rows). A gate verdict appears only when all cases ran on both sides, rows equal loaded cases, and dataset hashes match. Subsets, edited rows, or unprovable row values show flips and rates without a verdict. The default flip gate covers `regression`. To gate cost, use [`evalmany compare --max-cost`](https://github.com/evalmany/evalmany/blob/main/packages/cli/README.md#compare) instead.
- **No comparison:** If either action fails, records a different config, stops early, has an error case or trial, runs no case to `pass` or `fail`, or changes eval name, the page explains why it cannot compare. A clean candidate run still satisfies Save.

## Trajectories

- Recorded `ctx.span`, `spansOfAiSdk`, and OpenTelemetry `spansOf` spans appear as a trajectory.
- The trial grid shows the first 5 steps; All steps loads pages of 16, clipping values to 1 KiB and responses to 64 KiB.
- No trajectory recorded does not mean no tool calls occurred.

## Runs

- Each run writes a JSON Lines file in `eval-studio/` under the working directory with its config, hash, and `studio: 'true'` label (test-file runs use UUID-only filenames).
- The server loads history at startup and after a save; restart or save to see files added externally. Before reuse, it reloads the saved definition and candidate file.
- Add `eval-studio/` to `.gitignore` or keep it as history; `evalmany report eval-studio --by config.model` reads it. Studio runs do not replace a CI promotion gate.

## Security

- The server binds only to `127.0.0.1` and rejects any `Host` other than its own address. Open the printed address, not `localhost`.
- The printed URL holds a random 64-hex-character token. A page `GET` accepts it in the URL; subsequent requests use `X-Studio-Token`, compared in constant time (no cookies). `POST` also requires exact `Origin` and `Sec-Fetch-Site: same-origin`; revisions prevent stale tabs from overwriting edits.
- Only the static-file allowlist and one-use trial-report links bypass the token. Authenticated requests create report links (at most 32 unopened).
- Page fragments escape untrusted model output. Responses set `Content-Security-Policy: script-src 'self'`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`, disabling htmx evaluation and `<script>` tags.
- The page sends data only, never code or file paths. Writes go through your save functions, and runs go to `eval-studio/`.
- For remote use, keep the loopback bind and forward the same port (e.g., `ssh -L 4100:127.0.0.1:4100 host` with `--port 4100`). Each person runs their own server; there is no sign-in or shared-server isolation.

## TypeScript files

- The child process inherits Node.js flags and environment.
- Node.js 22.23.4 strips supported TypeScript syntax natively: use `.ts` on relative imports, use `import type` for type-only imports, and note files under `node_modules` are not stripped.
- Use a loader for syntax requiring a transform or path aliases:

```sh
node --import tsx node_modules/@evalmany/studio/dist/esm/bin.js evals/triage.studio.ts
NODE_OPTIONS='--import tsx' npx evalmany-studio evals/triage.studio.ts
```

## Limits

| Limit                | Rule                                                                                                                                                                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Concurrency & state  | One action runs at a time; a restart loses unsaved changes.                                                                                                                                                                                                                 |
| Protocol & form size | Child actions fail above a 2 MiB stdout line, 10,000 events, or 16 MiB of events, keeping up to 64 KiB of stderr/non-protocol stdout. Forms cap at 16 MiB (returns 400 and closes the connection early).                                                                    |
| Process deadlines    | Load and save: 60 s. The run child has 10 min until it announces `runTimeoutMs`. Studio then arms its own timer for that deadline plus up to 5 s for reporting and runner cleanup, and resets it at the first `RunStarted`.                                                 |
| Process & cleanup    | Actions end when the child exits (with a short buffered-output drain; inherited pipes cannot hold them open). Kills the child process tree (and POSIX process group) 1 s after Stop or deadline; removes each run's temporary folder. No new actions start during shutdown. |
| Scope                | No shared server, sign-in, code editor, independent store, CI execution, or promotion.                                                                                                                                                                                      |

## Page files

The page vendors htmx 2.0.11 (0BSD), with its license in `static/htmx.LICENSE`.
