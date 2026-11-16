# packages/core/

Pitfalls of `@trialkit/core`. The rules of [AGENTS.md](../../AGENTS.md) and [packages/AGENTS.md](../AGENTS.md) apply too.

## Known pitfalls

- **Pitfall:** `AbortSignal.timeout` does not keep a plain Node.js or Bun process alive, so a hung trial never timed out outside a test runner. **Do this:** A ref'd `setTimeout` with an `AbortController`; clear it in `finally`.
- **Pitfall:** An error handler that can throw (`String(value)` on `Object.create(null)`). **Do this:** Total functions: describe any thrown value without throwing.
- **Pitfall:** Work that outlives its trial or run (a throwing scorer left a judge call running; `finish()` left a case starting trials; `runEval` did not abort the running trials of sibling cases after one threw). **Do this:** Abort the trial signal in `finally`; check `finished` before each trial; test with a call counter.
- **Pitfall:** Two readers of one file format that disagree (the CLI skipped a bad line, the MLflow uploader skipped the file). **Do this:** One reader (`readRuns` in `@trialkit/core/node`); each consumer decides what a problem means.
- **Pitfall:** A brand on an error that a runner prints: Vitest copies every own string-keyed property of an error, also a non-enumerable one, into its `Serialized Error` block, so `trialkit: 'infrastructure'` showed on every failed test. **Do this:** A brand that no runner needs to show goes under a symbol key (`Symbol.for('trialkit')`, `quietInfrastructureError`); the contract suite expects no string-keyed brand in any report.
- **Pitfall:** An error that we make and name `AssertionError` (the failure of `score`): Jest rewrites every such error as a failure of `node:assert`, with made-up text and without our message. **Do this:** Give a synthetic error the name `Error` and know it by identity (a `WeakSet`); run it in the contract suite on Jest.
- **Pitfall:** A text marker that user data can also hold: `describeValue` marked a number that is not finite with NUL and a word, so a string or key with that text printed as the number, and a key lost its quotes. **Do this:** Escape what can look like the marker (double the NUL of a string, tell a key by its colon); test a string and a key that look like each marker next to a real one.
- **Pitfall:** A mutation survivor that only a test of one platform killed: the unreadable-file test is skipped on Windows and as root. **Do this:** Replace `createReadStream` through `vi.mock('node:fs')`, so that the branch runs everywhere.
- **Pitfall:** A timer captured in a class field and called as a method (`this.#startTimer(...)`): Deno throws `TypeError: Illegal invocation`, because the timer gets another `this`. **Do this:** Bind a captured global to `globalThis` (`setTimeout.bind(globalThis)`) or call it as a plain function; `pnpm smoke` runs core in Deno.
- **Pitfall:** Reporter state shared across runs (one `consoleReporter` or `jsonlFile` given to two runs mixed their output). **Do this:** Keep state per `runId`; test two runs that share one reporter, also concurrently.
- **Pitfall:** `Reporter.close()` read as "the reporter is done" (it is called once per run, and a shared reporter gets several). **Do this:** End per-run state on `RunCompleted`; do not use `close()` for run state.
- **Pitfall:** Per-trial state that waits for `TrialCompleted` (a task that calls `ctx.skip` never sends one). **Do this:** Also end it at `CaseCompleted`.
- **Pitfall:** Separate HTML escapers can drift and open an XSS hole. **Do this:** Studio and the CLI share `@trialkit/core/util`'s `html` builder; run both packages' escaping tests when it changes.
