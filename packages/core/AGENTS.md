# packages/core/

Pitfalls of `@trialkit/core`. The rules of [AGENTS.md](../../AGENTS.md) and [packages/AGENTS.md](../AGENTS.md) apply too.

## Known pitfalls

- **Pitfall:** `AbortSignal.timeout` does not keep a plain Node.js or Bun process alive, so a hung trial never timed out outside a test runner. **Do this:** A ref'd `setTimeout` with an `AbortController`; clear it in `finally`.
- **Pitfall:** An error handler that can throw (`String(value)` on `Object.create(null)`). **Do this:** Total functions: describe any thrown value without throwing.
- **Pitfall:** Work that outlives its trial or run (a throwing scorer left a judge call running; `finish()` left a case starting trials; `runEval` did not abort the running trials of sibling cases after one threw). **Do this:** Abort the trial signal in `finally`; check `finished` before each trial; test with a call counter.
- **Pitfall:** Two readers of one file format that disagree (the CLI skipped a bad line, the MLflow uploader skipped the file). **Do this:** One reader (`readRuns` in `@trialkit/core/node`); each consumer decides what a problem means.
- **Pitfall:** A brand on an error that a runner prints: Vitest copies every own string-keyed property, also non-enumerable, into `Serialized Error`, so `trialkit: 'infrastructure'` showed on every failed test. **Do this:** Use a symbol key (`Symbol.for('trialkit')`); the contract suite expects no string-keyed brand in any report.
- **Pitfall:** An error that we make and name `AssertionError` (the failure of `score`): Jest rewrites every such error as a failure of `node:assert`, with made-up text and without our message. **Do this:** Give a synthetic error the name `Error` and know it by identity (a `WeakSet`); run it in the contract suite on Jest.
- **Pitfall:** A text marker that user data can also hold: `describeValue` marked a non-finite number with NUL and a word, so a string or key with that text printed as the number. **Do this:** Escape what can look like the marker (double a string's NUL, tell a key by its colon); test look-alikes next to a real marker.
- **Pitfall:** A mutation survivor that only a test of one platform killed: the unreadable-file test is skipped on Windows and as root. **Do this:** Replace `createReadStream` through `vi.mock('node:fs')`, so that the branch runs everywhere.
- **Pitfall:** A timer captured in a class field and called as a method (`this.#startTimer(...)`): Deno throws `TypeError: Illegal invocation`, because the timer gets another `this`. **Do this:** Bind it (`setTimeout.bind(globalThis)`) or call it as a plain function; `pnpm smoke` runs core in Deno.
- **Pitfall:** Reporter state shared across runs (one `consoleReporter` or `jsonlFile` given to two runs mixed their output). **Do this:** Keep state per `runId`; test two runs that share one reporter, also concurrently.
- **Pitfall:** `Reporter.close()` read as "the reporter is done" (it is called once per run, and a shared reporter gets several). **Do this:** End per-run state on `RunCompleted`; do not use `close()` for run state.
- **Pitfall:** Per-trial state that waits for `TrialCompleted` (a task that calls `ctx.skip` never sends one). **Do this:** Also end it at `CaseCompleted`.
- **Pitfall:** Separate HTML escapers can drift and open an XSS hole. **Do this:** Studio and the CLI share `@trialkit/core/internal`'s `html` builder; run both packages' escaping tests when it changes.
- **Pitfall:** `stoppedBy: 'maxErrors'` set from a count of running trials that held a sibling whose work had settled, so nothing was cut. **Do this:** Set it where a guard cuts unsettled work (`Guards.trialCut`, from the deadline's abort); sweep the order of the loop steps in the test (`guards.test.ts`).
- **Pitfall:** A late `ctx.run` after the trial ended returned a bare rejection: unhandled, and blamed on the test that ran next. **Do this:** Handle a promise that nobody may await where core makes it (`endedCall`, `track`); test with an `unhandledRejection` listener.
- **Pitfall:** The test form ignored the signal that `close()` aborts, so an abandoned body ran until `trialTimeoutMs`. **Do this:** Give `start(signal)` to the run in both forms; test `close()` with a body in flight.
- **Pitfall:** A scorer started for a trial that had ended (a limit or an abort landed while the task finished), and its tokens were dropped. **Do this:** Check `frame.ended` after the task call; `trial-deadline.json` counts the scorer starts.
- **Pitfall:** AI SDK result fields (`steps`, `toolCalls`) are prototype getters, and SDK 6 copies earlier messages: `Object.hasOwn` lost every tool call. **Do this:** Read through the prototype; test real `ai` 6 and 7 `generateText` and `streamText` results (`MockLanguageModelV3`).
