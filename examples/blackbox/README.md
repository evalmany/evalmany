# Example: black-box

Score an HTTP service without importing it. The service routes a support note to a queue, an urgency and a title. A deterministic fake model gives the same JSON for the same note. For a real model, copy [support-triage](../support-triage). The guide's section is [Level 3](../../docs/guide.md#level-3-a-black-box-eval).

`pnpm test` and the bundled loopback service need no provider or fee. `pnpm blackbox` calls the URL you specify; its billing and data-handling rules apply. Use synthetic data and review attachments before sharing results.

Run `pnpm install && pnpm build` once at the repository root: the example imports the built packages. Then run these in `examples/blackbox` (Node.js 22.23.4 or later). From the repository root, `pnpm --filter example-blackbox test` is the same as `pnpm test`.

| Command         | What it does                                                                                                                                                                           |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm test`     | Project `local`: starts the service on a free port, runs the eval, and runs the regression tests. It clears `BLACKBOX_URL` and refuses `fetch` to any host but the loopback interface. |
| `pnpm serve`    | Listens on `127.0.0.1:8787`. `PORT` overrides the port.                                                                                                                                |
| `pnpm blackbox` | Project `remote`: the eval against `BLACKBOX_URL`. A missing URL fails the run.                                                                                                        |

To score a running service, start it in one terminal and run the eval from another. In PowerShell, set the variable first: `$env:BLACKBOX_URL = 'http://127.0.0.1:8787'`.

```sh
pnpm serve
BLACKBOX_URL=http://127.0.0.1:8787 pnpm blackbox
```

`pnpm test evals/router.local` runs the eval alone:

```text
 ✓ |local| evals/router.local.test.ts > setup: local is ready 17ms
 ✓ |local| evals/router.local.test.ts > note-router > double-charge 12ms

   ❯ trials
     ↳ 1/1 trials passed

 …
 ✓ |local| evals/router.local.test.ts > note-router > set checks 1ms
```

- Setup calls `GET /health` once, with a limit of 10 seconds. When that fails, every case skips and `partialChecks: 'fail'` fails the run. The test `setup: <target> is ready` throws the same reason, because Vitest does not print a skip reason.
- A non-2xx status, unreadable body or invalid response shape is infrastructure. A valid response with the wrong queue, urgency or title fails a scorer. If the health check passes but the POST hangs, the 20-second trial deadline applies; this is not a setup skip.
- Each trial stores the request and the response, and `traceId` is the `x-request-id` header. The set check `regressions` requires every case tagged `regression` to pass. The service is deterministic (`trials: 1`). The suite writes `eval-results/note-router.<run id>.jsonl` (Git ignores the folder), and `pnpm report` reads it after a build of the repository.

## Files

| File                           | Role                                                                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/route.ts`                 | Routing rules. The eval does not import this file.                                                                                          |
| `src/model.ts`                 | Deterministic fake model.                                                                                                                   |
| `src/server.ts`, `src/main.ts` | `GET /health` and `POST /route` (`{"note": "…"}` in, `{"queue", "urgency", "title"}` out). `pnpm serve`. No route exists only for the eval. |
| `evals/notes.json`             | Dataset.                                                                                                                                    |
| `evals/blackbox.ts`            | `blackboxEval`: the HTTP task, the scorers, and the set check. Imports the dataset, not the service.                                        |
| `evals/suite.ts`               | `evalSuite(blackboxEval(service))`, and the `setup:` test.                                                                                  |
| `evals/router.local.test.ts`   | Starts the service, runs the eval, and closes the service.                                                                                  |
| `evals/router.remote.test.ts`  | The same eval against `BLACKBOX_URL`.                                                                                                       |
| `test/`                        | The rules, the HTTP interface, and the pass, fail, error, and setup outcomes of `blackboxEval`.                                             |
