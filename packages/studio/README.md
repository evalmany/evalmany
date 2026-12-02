# @trialkit/studio

> Alpha, parked: it works and is tested, but its API and page may change, or the package may be removed. Do not build a workflow that depends on it yet.

A local page to edit an eval's config and cases, run trials, compare with the saved config, and save a candidate. Your app owns the config and cases; the studio has no store.

## Install

```sh
npm install --save-dev @trialkit/studio @trialkit/core trialkit
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. Peers: `@trialkit/core` and `trialkit`. ESM, with a CommonJS build of `@trialkit/studio/draft`.

## Example

A studio file connects an eval that takes a config to functions that your app already has:

```ts
// evals/triage.studio.ts
import { studio } from '@trialkit/studio';
import { type Config, queryTickets, readConfig, writeCandidate, writeTickets } from '../src/db.ts';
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
npx trialkit-studio evals/triage.studio.ts
# http://127.0.0.1:41873/?token=<64 hexadecimal characters>
```

- Runs can make real model calls. The page estimates trial attempts only for the loaded saved settings, not provider calls.
- Save a candidate, not production. Use [`trialkit compare`](https://github.com/lzehrung/trialkit/blob/main/packages/cli/README.md) in CI or a promotion script to gate promotion.
- See the complete [`examples/config-from-db`](https://github.com/lzehrung/trialkit/blob/main/examples/config-from-db/README.md) app and the [design](https://github.com/lzehrung/trialkit/blob/main/docs/design.md#15-studio-alpha-parked).

## Command

`trialkit-studio <file> [--port <n>]` starts the server, prints the address of the page, and runs until `Ctrl+C`.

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
| `cases.load()`                  | Optional; returns case rows accepted by [`casesFromRows`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#cases-from-rows). Without it, cases come from the eval or test file and are read-only. |
| `cases.save(next, { loaded })`  | Optional; saves checked case rows. Without it, cases are read-only. Refuse a stale write if the store no longer holds `loaded`.                                                                                         |

Each load, run and save imports the file in a new child process. Code edits apply to the next action. The child sends protocol on stdout and redirects `console.log` to stderr; errors show the child output. See the [protocol](https://github.com/lzehrung/trialkit/blob/main/spec/studio-protocol.md#studio-protocol).

Studio keeps the original loaded config for comparison and passes it to `config.save` as `loaded`. During load, `runOptions` and `eval` receive a working copy.

Config is displayed and recorded, so do not put secrets in it. Validate config fields used by your eval, such as endpoints and tools.

## Run options

`runOptions(config)` returns options for one run. The studio reads each supported own field once, including non-enumerable fields. Inherited fields do not set options. The studio adds its defaults, and the label `studio: 'true'` replaces any label of that name. As in core, a field set to `null` or `undefined` is not supplied.

| Field          | Default              | Meaning                                                                                                                                                                                        |
| -------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `labels`       | `{ studio: 'true' }` | String run labels. Reports group runs by them (`trialkit report eval-studio --by model`).                                                                                                      |
| `tokenBudget`  | No budget            | Positive integer limit for the input and output tokens that tasks report with `ctx.addUsage`. Running trials finish; later work does not start. The page says so when no trial reported usage. |
| `maxErrors`    | `10`                 | Positive integer limit for `error` trials. Core has no limit by default.                                                                                                                       |
| `runTimeoutMs` | `600000`             | Positive integer limit for the whole run, in milliseconds, at most 2147483647. Core has no limit by default.                                                                                   |
| `concurrency`  | `1`                  | The number of cases that run at the same time (core's default). Trials of one case stay in sequence.                                                                                           |

Other options are not available: `config` comes from the page, `signal` is the Stop button, the trial count comes from the page, and `trialTimeoutMs` keeps core's default of 120 seconds. The reporters write the run to `eval-studio/` and send its events to the page.

A run that `tokenBudget`, `maxErrors` or `runTimeoutMs` stops ends as a partial run. It stays in `eval-studio/`, and the page names the limit that stopped it. A partial run is not a completed run: you cannot save it or compare it.

## Test files

Use `test` in place of `eval` to run an existing `describeEval` test file in your own runner. The runner config, setup files, hooks, fixtures and assertions apply.

```ts
// evals/triage.studio.ts
import { studio } from '@trialkit/studio';
import { queryTickets, readConfig, writeCandidate, writeTickets } from '../src/db.ts';

export default studio({
  test: { runner: 'vitest', file: './triage.eval.test.ts', args: ['--project', 'evals'] },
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
import { studioDraft } from '@trialkit/studio/draft';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { type Config, readConfigSync, readTicketsSync } from '../src/db.ts';
import { triage } from '../src/triage.ts';

const studioRun = studioDraft<Config, string, string>(process.env['TRIALKIT_STUDIO_DRAFT']); // undefined outside the studio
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

- `test.runner` is `vitest`, `jest` or `node-test`; `test.file` is relative to the studio file. `args` defaults to `[]`: Node.js options go before the file for `node-test`, runner options after it for Vitest and Jest. Use `NODE_OPTIONS` for their Node.js flags. `runOptions` cannot set `concurrency` with `test`.
- The runner starts in the studio's working directory and receives `TRIALKIT_STUDIO_DRAFT`. `studioDraft(path)` from `@trialkit/studio/draft` reads the snapshot synchronously, returns `undefined` for `undefined`, and otherwise returns an object with `config`, `cases` and `options`. Spread `options` after the test's defaults: it supplies `trials`, `labels`, `maxErrors`, `runTimeoutMs`, optional `tokenBudget` and `filter`, and the JSONL reporter. Labels replace the test's labels.
- Select cases by id. Edited or new cases require a row-driven test such as `it.for(cases)`; the studio cannot change hard-coded inputs. Without `cases`, the first Run without comparing runs the whole file and discovers its read-only cases.
- The studio verifies the run's config, labels, trial count and selected input hashes, and requires exactly one completed run. Mismatches, missing cases, crashes and an unexplained runner exit are errors. Exit code 1 needs a recorded failed or errored case or check, a partial check, or a limit stop. An `xpass` passes with a warning and cannot explain exit code 1. A limit-stopped run may have unstarted selected cases; it remains partial. The event stream cannot verify that the test applied the token and error limits.

Read-only discovered cases retain their observed first-input identity separately from display attachments. Assertion-only bodies can have no task input; a task can mutate its displayed input. Both rerun unchanged, while a changed first input is refused.

Close app resources in teardown. Jest users can add `--forceExit` to `args`; node:test users can add `--test-force-exit` when their Node.js version supports it. After `RunCompleted`, Studio gives the runner one second to exit, then forcibly stops it and keeps the validated results. On POSIX this uses `SIGKILL`; runner `SIGTERM` handlers cannot change the cleanup exit status. The runner's own exit code still applies if an inherited pipe delays close; only Studio's cleanup termination is ignored.

`studioDraft<C, I, E>(path)` cannot infer config or case types from a path. Supply the config, input and expected type arguments when you need typed values; otherwise config is `Record<string, unknown>`.

## The page

The page edits config and, when `cases.save` is supplied, cases. Initially all loaded cases are selected; the trial count comes from the saved eval's policy, or starts at 1 when the policy is unknown. Reset restores saved values while keeping the trial count and selection of remaining cases. The page shows trial results and [trajectories](#trajectories); changes made after a run are marked.
Trials that finish by skipping show an ended attempt and its reason, not a permanently running or scored trial.

Mounted JSON fields keep their JSON format through repeated edits, Run and Save, even when their value becomes a string or boolean.
Case IDs keep accepted line breaks, including the original CRLF when a browser normalizes textarea endings.
Strings with a NUL character, including case IDs, use a JSON field. Keep the quotes and edit `\u0000` as a JSON escape. A literal replacement character (`�`) and literal escape text are not NUL.
If a form has an error, a plain-text edit stays text, even if it looks like a JSON number.

The page shows a bound if the selected cases run with the loaded saved settings: selected cases × (form `trials` + saved `errorRetries`). It gives no bound for your draft or for both sides. A test file resolves its policy when it runs. Early stop can reduce attempts, and a body, scorer or judge can make several provider calls per attempt.

Your changes live in server memory until Save. Save requires changes and a completed run that recorded the requested config, has no error case or trial, and has at least one case in `pass` or `fail`. It calls `config.save` and then `cases.save` only for changed values, in separate children: the writes are not one transaction. After a save or refused save, the studio reloads the stores and keeps your unsaved changes. If a reload fails, they stay and the page reports the failure.

Every changed or new case row must have a counted trial of its current version in that run. The page names untested rows. Unchanged rows need not run to save config assessed on a subset; explicit deletions need no trial.
Optional case fields set to `null` are treated as absent, not as edits.

Stop cancels a load, run or save. Save callbacks receive no abort signal, so use atomic writes or transactions: Stop or a deadline can kill the process during a write. Reload before saving again after a stopped or timed-out load or save. Prepare and open trial detail to see a one-use HTML report for a run.

## Run and compare

Run without comparing runs only your changes. Run and compare snapshots the selected rows, trial count, saved config and your changes, then runs both sides on those rows. Each side is an ordinary run in `eval-studio/`; a failed saved side does not stop the side with your changes.

Studio reuses the latest clean saved-side run when the eval name, config, full labels, trial policy, scorer names and versions, dataset hash and recorded input hashes match, and it ran exactly the selected, unchanged rows. It reloads the saved settings and candidate run before reuse. Label keys and values match exactly, including lone surrogates, regardless of key order; missing saved labels disable reuse. Draft labels can differ.

A clean run reached `pass` or `fail` on at least one case and has no interruption, error case or error trial, including retried errors. Test-file datasets cannot prove full row values. If reuse is unavailable, including when the run disappears before Studio reads its trial details, Studio runs the saved side first.

Malformed optional trial evidence, such as a broken trajectory or task output attachment, is omitted from Trials. It does not stop reuse when the saved run's identity and results still match.

[`compareRuns`](https://github.com/lzehrung/trialkit/blob/main/packages/cli/README.md) compares exactly those two runs. Edited cases can be compared because both sides use the same rows. The page shows a gate verdict only when all cases ran on both sides, the rows equal the loaded cases, and both dataset hashes match. A subset, edited rows or unprovable row values show flips and rates without a verdict. The default flip gate covers the `regression` tag, so an ungated flip can appear with `Gate passed`. Failed gates name quality regression, errors, coverage and cost separately.

If either action fails, either run records a different config than requested, stops early, has an error case or trial, or ran no case to `pass` or `fail`, or the eval names differ, the page explains why it cannot compare. A successful run of your side also counts as the completed run that Save requires.

## Trajectories

Recorded `ctx.span`, `spansOfAiSdk`, and OpenTelemetry `spansOf` spans appear as a trajectory. The trial grid shows the first five steps; All steps loads pages of 16, with values clipped to 1 KiB and responses limited to 64 KiB. No trajectory recorded does not mean that no tool calls occurred.

## Runs

Each run writes a JSON Lines file in `eval-studio/` under the working directory, with its config, hash and `studio: 'true'` label. Test-file runs use a UUID-only filename. The server loads history at startup and after a save; restart or save to see files added by another process. Before reuse it reloads the saved definition and candidate file. Add `eval-studio/` to `.gitignore` or keep it as history; `trialkit report eval-studio --by config.model` reads it. Studio runs do not replace a CI promotion gate.

## Security

The server binds only to `127.0.0.1` and rejects a `Host` other than its own address. Open the printed address, not `localhost`.

- The printed URL contains a random 64-hex-character token. A page GET accepts it in the URL; subsequent requests use `X-Studio-Token`, compared in constant time. There is no cookie. A POST also requires the exact `Origin` and `Sec-Fetch-Site: same-origin`. Revisions prevent stale tabs from overwriting edits.
- Only the exact static-file allowlist and one-use trial-report links bypass the token. An authenticated request creates each report link; at most 32 can remain unopened.
- Model output is untrusted and page fragments are escaped. Responses use `Content-Security-Policy: script-src 'self'`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`; htmx evaluation and script tags are disabled.
- The page sends data, not code or file paths. Writes go through your save functions; runs go to `eval-studio/`.

For remote use, keep the loopback bind and forward the same port, for example `ssh -L 4100:127.0.0.1:4100 host` with `--port 4100`. Each person runs their own server; there is no sign-in or shared-server isolation.

## TypeScript files

The child inherits Node.js flags and environment. Node.js 22.23.4 strips supported TypeScript syntax; relative imports need `.ts`, type-only imports need `import type`, and files under `node_modules` are not stripped. Use a loader for syntax requiring a transform or path aliases:

```sh
node --import tsx node_modules/@trialkit/studio/dist/esm/bin.js evals/triage.studio.ts
NODE_OPTIONS='--import tsx' npx trialkit-studio evals/triage.studio.ts
```

## Limits

- One action runs at a time; a restart loses unsaved changes.
- A child action fails above a 2 MiB stdout line, 10,000 events or 16 MiB of events. Error output retains up to 64 KiB of stderr and other non-protocol stdout. Forms are limited to 16 MiB. An oversized upload gets a 400 response as soon as it crosses the limit; Studio closes that connection after sending the response, without waiting for the rest of the body.
- Load and save have a 60-second deadline. A run starts with a 10-minute deadline; once its limit is announced, the deadline is `runTimeoutMs` plus 5 seconds and re-arms at the first `RunStarted`. After Stop or a deadline, the server kills the process tree after one second. An action ends when its child exits, with a short drain for buffered output; inherited pipes cannot keep it open. On POSIX the supervisor also kills the child's remaining process group. The supervisor creates and removes a temporary folder for every run, including eval runs. Once shutdown starts, no new action can start.
- Studio has no shared server, sign-in, code editor, independent store, CI execution or promotion.

## Page files

The page vendors htmx 2.0.11 (0BSD), with its license in `static/htmx.LICENSE`.
