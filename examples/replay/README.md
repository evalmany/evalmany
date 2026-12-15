# Example: replay

Record the HTTP calls of the OpenAI client once, then replay them with the server closed. A local server writes the replies, so no command uses a hosted model or an API key.

Run `pnpm install && pnpm build` once at the repository root: the example imports the built packages. Then run these in `examples/replay` (Node.js 22.23.4 or later).

| Command       | What it does                                                                                              |
| ------------- | --------------------------------------------------------------------------------------------------------- |
| `pnpm test`   | Checks the committed cassette against a new local recording, then checks reply order and both 404 errors. |
| `pnpm record` | Records the local server, closes it, and writes `cassettes/chat.json`.                                    |
| `pnpm replay` | Reads `cassettes/chat.json` without starting a server. Prints the replies and both 404 messages.          |

`pnpm replay` prints:

```text
cycle: recorded-cycle-1 | recorded-cycle-2
other: recorded-other-1 | recorded-other-2
used up: 404 No recorded response is left for POST https://replay.invalid/v1/chat/completions with the body {"model":"local-reply","messages":[{"role":"user","content":"cycle"}]}. The recorded responses are used up: the cassette has 2, and the run made more identical calls than that. If that is on purpose, record the cassette again. Run `pnpm record` in examples/replay. It records the local server in src/backend.ts, not a hosted model.
missing: 404 No recording matches POST https://replay.invalid/v1/chat/completions with the body {"model":"local-reply","messages":[{"role":"user","content":"missing"}]}. The cassette has 2 recordings for this method and URL, and none has the same body. The request changed since the recording. If that is on purpose, record the cassette again. Run `pnpm record` in examples/replay. It records the local server in src/backend.ts, not a hosted model.
```

- The client always uses `https://replay.invalid/v1`. During a recording, `fetchLocal` sends that call to the local server, and the cassette keeps the placeholder URL, so the port is not part of the request. Replay uses `replayFetch` and no network.
- The server returns each reply from `src/replies.ts` once, in order. The cassette does not keep HTTP errors. The recorder always closes, including when an SDK call fails. If a client, prompt or reply change makes the committed cassette stale, run `pnpm record`, then `pnpm format` at the repository root.
- Each `replayFetch` counts calls per prompt. A call after the last reply gets HTTP 404 and a message that the recorded responses are used up. A missing prompt also gets 404, with the request and recording hint. The client throws `NotFoundError`, and `runEval` marks the case `error`. `maxRetries` is 0 because a retry would get the same 404.

See [what a reviewer sees on a pull request](../../docs/guide.md#what-a-reviewer-sees-on-a-pull-request) for a replay miss after a prompt edit, beside a quality regression and a provider outage, with the next action for each.

## Files

| File                  | Role                                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------------------- |
| `src/session.ts`      | `createClient`. `API_KEY` is `not-a-real-key`. Recording and replay pass different `fetch` wrappers. |
| `src/backend.ts`      | Local server for `POST /v1/chat/completions`.                                                        |
| `src/replies.ts`      | Fixed assistant strings. Not a hosted model.                                                         |
| `scripts/record.ts`   | `pnpm record`: records the local server and writes the cassette.                                     |
| `scripts/replay.ts`   | `pnpm replay`: replays the cassette with no server.                                                  |
| `cassettes/chat.json` | The recording. Two replies for each of two prompts.                                                  |
| `replay.test.ts`      | Records, then replays. Reloads a file, and checks the committed cassette.                            |
