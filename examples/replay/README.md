# Example: replay

Record the HTTP calls of the OpenAI client once, then replay them with the server closed. A local server writes the replies, so no command uses a hosted model or an API key.

Run these in this directory. Node.js 22.23.4 or later.

| Command       | What it does                                                    |
| ------------- | --------------------------------------------------------------- |
| `pnpm test`   | Records, then checks order, cycling, and a missing prompt.      |
| `pnpm replay` | Prints the cycled replies and the 404 message.                  |
| `pnpm record` | Does what `pnpm replay` does, and writes `cassettes/chat.json`. |

`pnpm replay` prints:

```text
cycle: recorded-cycle-1 | recorded-cycle-2 | recorded-cycle-1
other: recorded-other-1 | recorded-other-2 | recorded-other-1
missing: 404 No recording matches POST https://replay.invalid/v1/chat/completions with the body {"model":"local-reply","messages":[{"role":"user","content":"missing"}]}. The cassette has 2 recordings for this method and URL, and none has the same body. The request changed since the recording. If that is on purpose, record the cassette again. Run `pnpm record` in examples/replay. It records the local server in src/backend.ts, not a hosted model.
```

- The client always uses `https://replay.invalid/v1`. During a recording, `fetchLocal` sends that call to the local server, and the cassette keeps the placeholder URL, so the port is not part of the request. Replay uses `replayFetch` and no network.
- The server gives each fixed string of `src/replies.ts` once, in order. A further call is an HTTP error, and the cassette does not keep it. `cassettes/chat.json` does not exist until `pnpm record` writes it.
- Replay answers the recorded replies of a prompt in order, then starts again. Each prompt and each new `replayFetch` keeps its own count. A missing prompt gets HTTP 404 `{ "error": { "message" } }`: the message names the request and ends with the hint. The client throws `NotFoundError`, and `runEval` ends that case in `error`. `maxRetries` is 0, because a retry would get the same 404.

## Files

| File                | Role                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------- |
| `src/session.ts`    | `createClient`. `API_KEY` is `not-a-real-key`. Recording and replay pass different `fetch` wrappers. |
| `src/backend.ts`    | Local server for `POST /v1/chat/completions`.                                                        |
| `src/replies.ts`    | Fixed assistant strings. Not a hosted model.                                                         |
| `scripts/replay.ts` | `pnpm replay` and `pnpm record`.                                                                     |
| `replay.test.ts`    | Records, then replays.                                                                               |
