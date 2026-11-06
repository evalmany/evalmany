# Example: black-box

A black-box eval calls a service over HTTP and does not import it. This service routes a support
note. Behind `POST /route` is a deterministic fake model (`src/model.ts`): the same note always
gets the same JSON, and the call never leaves the machine. [`examples/support-triage`](../support-triage)
is the same lesson with a real model. The guide's black-box section is
[Level 3](../../docs/guide.md#level-3-a-black-box-eval).

The service is the product. `GET /health` says it is up. `POST /route` with `{"note":"<text>"}`
returns `{"queue","urgency","title"}`. Each response has an `x-request-id` header. The rules are in
`src/route.ts`. There is no route and no response field that exists for the eval.

## Run it

Run these commands in this directory. From the repository root,
`pnpm --filter example-blackbox test` runs the same `pnpm test`.

| Command         | What it does                                                                              |
| --------------- | ----------------------------------------------------------------------------------------- |
| `pnpm test`     | Starts the service on a free port, runs the eval, and runs the regression tests. No cost. |
| `pnpm serve`    | Listens on `127.0.0.1:8787`. `PORT` overrides the port. No cost.                          |
| `pnpm blackbox` | Runs the eval against `BLACKBOX_URL`. A missing URL fails the run. No cost.               |

In PowerShell, set the variable first: `$env:BLACKBOX_URL = 'http://127.0.0.1:8787'`.

`pnpm test` is the `local` Vitest project. It clears `BLACKBOX_URL` and refuses `fetch` to any host
but the loopback interface, so a URL in your shell cannot send the run off this machine. The tests
listen on port 0, so two services never pick the same port.

## What the eval treats as what

- **Setup.** The task calls `GET /health` once, with a limit of 10 seconds. When that fails, every
  case skips with the reason. Skipped tests do not fail a Vitest run by themselves. The suite sets
  `partialChecks: 'fail'`, so the set check fails and the run is not a pass. The test
  `setup: <target> is ready` throws the same reason, because Vitest does not print a skip reason.
- **A bad response is an error.** A status other than 2xx, a body that is not JSON, and a body that
  is not a route end the trial in `error`. `fetch` does not throw for an HTTP status, so the task
  throws `infrastructureError`. The trial limit is 20 seconds, longer than the setup limit, so a
  service that does not answer skips instead of timing the trial out.
- **A wrong value is a failure.** Each case is `expect(await run(note)).toEqual(expected)`. A wrong
  queue, urgency, or title fails that assertion. It does not end the trial in `error`.
- **The record.** Each trial stores the request and the response. `traceId` is the `x-request-id`
  from the response.

The set check `regressions` requires every case tagged `regression` to pass. The service is
deterministic, so each case runs once (`trials: 1`).

## What the output shows

Each case is a Vitest test named by the case id. The verbose reporter prints the trial counts under
the test. The last test of the suite is `set checks`. The suite writes one JSON Lines file per run,
`eval-results/note-router.<run id>.jsonl` (Git ignores that directory). `pnpm report` reads it after
a build of the repository.

Case results observed from `pnpm test`:

```text
double-charge: 1/1 trials passed
upload-down: 1/1 trials passed
locked-out: 1/1 trials passed
thanks: 1/1 trials passed
long-export: 1/1 trials passed
set checks: pass
```

## Files

- `src/route.ts` holds the routing rules. `src/model.ts` is the fake model. `src/server.ts` is the
  HTTP service, and `src/main.ts` is the process (`pnpm serve`).
- `evals/notes.json` is the dataset. `evals/blackbox.ts` is the HTTP task. It imports the dataset
  and not the service. `evals/suite.ts` declares the `describeEval` suite: `expect` checks the route.
- `evals/router.local.test.ts` starts the service, runs the eval, and closes the service.
  `evals/router.remote.test.ts` runs the same eval against `BLACKBOX_URL`.
- `test/` checks the rules, the HTTP interface, and the pass, fail, error, and setup outcomes.
