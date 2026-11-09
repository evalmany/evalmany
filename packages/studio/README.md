# @trialkit/studio

A local page to change an eval's config and cases, run a few trials, compare with the saved config, and save a candidate. Your app keeps the config and the cases; the studio stores nothing.

## Install

```sh
npm install --save-dev @trialkit/studio @trialkit/core trialkit
```

Peers: `@trialkit/core` and `trialkit`. No other dependencies. ESM only; Node.js 22.23.4+. No other trialkit package imports the studio: it is a development tool, not part of a test run or of CI.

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

- A run makes real model calls. Before you start it, the page shows the most calls that it can make. The page compares the run with the latest run of the saved config.
- Save writes through your `save` functions, after a completed run of the draft. Save a candidate, not production: promotion stays with [`trialkit compare`](https://github.com/lzehrung/trialkit/blob/main/packages/cli/README.md) in CI or in a promotion script.
- The server listens on `127.0.0.1` only. Use `ssh -L` to reach it on another machine.

A complete app is [`examples/config-from-db`](https://github.com/lzehrung/trialkit/blob/main/examples/config-from-db/README.md). The [guide](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#edit-and-run-in-the-studio) says when to use the studio, and the [design](https://github.com/lzehrung/trialkit/blob/main/docs/design.md#15-studio) says why it works this way.

## Command

`trialkit-studio <file> [--port <n>]` starts the server, prints the address of the page, and runs until `Ctrl+C`.

| Argument       | Default     | Meaning                                                                                                                   |
| -------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------- |
| `<file>`       | Required    | The studio file: a module whose default export is the result of `studio()`. A relative path starts in the current folder. |
| `--port <n>`   | A free port | An integer from 0 to 65535. `0` lets the system choose.                                                                   |
| `--help`, `-h` | None        | Prints the usage and exits with code 0.                                                                                   |

A bad argument exits with code 2. A server that cannot start exits with code 1.

## The studio file

`studio(definition)` checks the definition when you create it and returns the same object. A missing field, a field that is not a function, or a field that it does not know throws a `TypeError` that names the field. The default export of the file must be this object: any other value fails the load with `studio file must default-export a value returned by studio()`.

| Export                         | Contract                                                                                                                                                                                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `studio(definition)`           | Returns `definition`. The generic arguments follow from `eval`: the config type `C` is the type of its parameter, so `config.load`, `config.save` and `runOptions` must use the same type.                                                                                  |
| `StudioDefinition<C, I, O, E>` | The shape of `definition`: the four parts below.                                                                                                                                                                                                                            |
| `StudioRunOptions`             | The run options that `runOptions` can return: `labels`, `tokenBudget`, `maxErrors`, `runTimeoutMs` and `concurrency` of core's [`RunOptions`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#running-and-options). See [Run options](#run-options). |

| Part of `StudioDefinition`      | Required | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `eval(config)`                  | Yes      | Builds the eval for one config: an `EvalDefinition` whose task reads the config from this argument. A run replaces `dataset.cases` with the cases that the page selects and `trials` with the trial count of the page. `dataset.id` and the rest of the trial policy stay as `eval` sets them. Core validates the result before any model call, so an empty selection, or a `verdict` that the trial count cannot reach, is refused. |
| `runOptions(config)`            | No       | Returns the `StudioRunOptions` of a run of this config.                                                                                                                                                                                                                                                                                                                                                                              |
| `config.load()`                 | Yes      | Returns the saved config, or a promise of it: a plain object with JSON values.                                                                                                                                                                                                                                                                                                                                                       |
| `config.save(next, { loaded })` | Yes      | Writes `next`, a draft that completed a run. `loaded` is the value that `config.load` returned. Throw to refuse a stale write: when the store no longer holds `loaded`, nothing must be written.                                                                                                                                                                                                                                     |
| `cases.load()`                  | No       | Returns the rows of your case store, or a promise of them. The rows go through [`casesFromRows`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#cases-from-rows), with the rules of `readCases`: select the case fields, because a column that is not a case field is an error. Without `cases`, the page shows the dataset of `eval` and cannot edit it.                                                    |
| `cases.save(next, { loaded })`  | No       | Writes `next`, the checked cases of the draft (`EvalCase<unknown, unknown>[]`). `loaded` is the checked cases that `cases.load` returned. Without it, the cases are read-only. Throw to refuse a stale write.                                                                                                                                                                                                                        |

- The studio starts a child process for each action (load, run, save), and the child imports your file again. A code edit applies to the next action, and a crash or a hang in your code cannot stop the server. Top-level `await` works in the file.
- The child writes its protocol on stdout, so `console.log` in your code goes to stderr. Loader output written before the redirect is retained with stderr unless it is a JSON object with `type: "event"` or `type: "result"`. When an action fails, the page shows the error, the exit code and the output. The [protocol](https://github.com/lzehrung/trialkit/blob/main/spec/README.md#studio-protocol) is language-neutral.
- The config is shown on the page and recorded in each run. Do not put a secret in it. `eval(config)` must check what it uses: a config field can name an endpoint or a tool.

## Run options

`runOptions(config)` returns options for one run. The studio adds its defaults, and the label `studio: 'true'` replaces any label of that name.

| Field          | Default              | Meaning                                                                                                                                                                                |
| -------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `labels`       | `{ studio: 'true' }` | String run labels. Reports group runs by them (`trialkit report eval-studio --by model`).                                                                                              |
| `tokenBudget`  | No budget            | Positive limit for the input and output tokens that tasks report with `ctx.addUsage`. Running trials finish; later work does not start. The page says so when no trial reported usage. |
| `maxErrors`    | `10`                 | Stop the run after this number of `error` trials. Core has no limit by default.                                                                                                        |
| `runTimeoutMs` | `600000`             | Limit for the whole run, in milliseconds. Core has no limit by default.                                                                                                                |
| `concurrency`  | `1`                  | The number of cases that run at the same time (core's default). Trials of one case stay in sequence.                                                                                   |

Other options are not available: `config` is the draft, `signal` is the Stop button, the trial count comes from the page, and `trialTimeoutMs` keeps core's default of 120 seconds. The reporters write the run to `eval-studio/` and send its events to the page.

## The page

One screen. The server renders it as HTML, and [htmx](https://htmx.org) swaps in the parts that change.

| Area                      | Does                                                                                                                                                                               |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Config                    | A form that follows the value types: a text field (a text area when the value has a line break), a number field or a checkbox. Arrays, objects and `null` use a JSON text area.    |
| Cases                     | Select the cases to run. With `cases.save`, also edit `id` (text) and `input`, `expected` and `tags` (each as JSON), add cases and remove cases.                                   |
| Run                       | The trials for each case, the most model calls, Run and Stop, and a grid of cases and trials with outcome, scores and output. The grid updates every second while a run is active. |
| Compare with saved config | Flips and rate changes against the latest run of the saved config. See [Comparison](#comparison).                                                                                  |
| Save candidate            | A diff of the config and of the cases against the loaded values, and Save. Save needs a completed run of the current draft.                                                        |

- The most model calls are cases × trials × (1 + `errorRetries`), from the policy of the saved config. A config change can change the policy, and scorers and judges can make more calls. One run at a time.
- Stop aborts a load, run or save. Core ends a running trial in `error`, and sets `stoppedBy: 'signal'` only when the stop kept work from starting.
- Drafts live in the memory of the server until a save. Save calls `config.save` and then `cases.save`, each only when its value changed. After a save, or a refused save, the studio loads the stored values again and keeps the draft, so the diff shows what changed. When a load or save is stopped or times out, retry the load before saving again. When a reload fails, the page keeps the draft, reports the failure, and shows the most model calls as unknown.
- Prepare trial detail, then Open trial detail, shows the HTML report of [`trialkit report`](https://github.com/lzehrung/trialkit/blob/main/packages/cli/README.md) for the last run on its own page. The link works once.

## Comparison

The page claims only what the two runs support.

- **Base.** The latest run in `eval-studio/` of the same eval whose `config` equals the saved config (canonical JSON). The run must be complete, with no `stoppedBy`, no case in `error`, and another run id than the draft. Without a base, the page offers Run saved config on this selection.
- **Comparison.** [`compareRuns`](https://github.com/lzehrung/trialkit/blob/main/packages/cli/README.md) gives the flips and the rate changes. The page says how many cases it compared.
- **Edited cases.** A case whose `input`, `expected` or `tags` differ from the cases loaded when the head run started, and a new case, leave both runs before the comparison. The page lists them as not comparable, even after a save.
- **Verdict.** The page says Regression or No regression only when every case ran in both runs and no case is edited. A selection or an edit shows flips and rates, not a verdict.

## Runs

Each run writes one JSON Lines file to `eval-studio/` in the folder where you started the studio. It records the draft config with its hash, and the label `studio: 'true'`. No documented gate reads this folder, so a studio run never becomes the head of a pull-request comparison. Add `eval-studio/` to `.gitignore`, or keep it as history. `trialkit report eval-studio --by config.model` reads the runs.

## Security

The server is reachable only from the local machine, and only the page that it served can use it.

- It binds to `127.0.0.1` and refuses a request whose `Host` header is not its own address, so open the address as printed: `localhost` and other names get 403.
- The address holds a random token of 64 hexadecimal characters. Only a GET of the page takes it from the URL, so a reload or a second tab works. The page then sends it in the `X-Studio-Token` header of every request, and the server compares it in constant time. There is no cookie: a cookie on `127.0.0.1` is shared across ports. A POST also needs an `Origin` equal to the address and `Sec-Fetch-Site: same-origin`.
- Two kinds of request need no token. The static files of the page (`/static/htmx.min.js` and `/static/studio.css`) are served by an exact list, for GET only. A trial report opens through a random id that an authenticated request creates; the id works once.
- Model output is untrusted. Every fragment of the page escapes through one helper. Responses send `Content-Security-Policy: script-src 'self'`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`, and htmx runs with `allowEval` and `allowScriptTags` off.
- The page sends data, never code or file paths. Writes go only through your `save` functions, and runs go to `eval-studio/`.
- **Remote use.** Keep the server on `127.0.0.1` and forward the port: start it with `--port 4100`, run `ssh -L 4100:127.0.0.1:4100 host`, and open the printed address. The ports must be equal, because of the `Host` check. Each person runs their own studio. A shared server needs sign-in, drafts for each person and a run lock, which belong to a platform.

## TypeScript files

The child runs with the Node.js flags and the environment of the command that started the studio. Node.js 22.23.4 strips types by itself, with these rules: imports name their `.ts` extension, type-only imports use `import type`, and Node.js does not strip types in files under `node_modules`. Syntax that needs a transform fails: `enum`, `namespace`, parameter properties, decorators, and `paths` aliases. Start the studio through your loader for them:

```sh
node --import tsx node_modules/@trialkit/studio/dist/esm/bin.js evals/triage.studio.ts
NODE_OPTIONS='--import tsx' npx trialkit-studio evals/triage.studio.ts
```

## Limits

- One run at a time, one person for each server, and drafts only in memory: a restart loses them.
- The server caps what a child sends. A stdout line over 1 MiB, more than 10,000 events, or more than 16 MiB of events ends the action with an error, and the page keeps the first 64 KiB of stderr and other stdout. Load and save children have a 60-second deadline. A child that is stopped or reaches that deadline gets one second before the server ends its process tree.
- Not in the studio: a shared server, sign-in or roles, editing code, a store of its own, run history beyond the files of `eval-studio/`, running in CI, and promotion. The test runner and `trialkit compare` stay the gate.

## Page files

The page uses htmx 2.0.11 (0BSD) from `static/htmx.min.js`, with its license in `static/htmx.LICENSE`, and `static/studio.css`. A test pins the SHA-256 of the htmx file. Biome excludes `static/htmx.min.js` so that the vendored bytes stay exact.
