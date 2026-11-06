# Example: replay

Record the HTTP calls of the OpenAI client, then replay them with the server closed.
`pnpm test` and `pnpm replay` stay on this machine. A local server writes the replies.
Nothing calls a hosted model, and there is no API key.

The client always uses `https://replay.invalid/v1`. During a recording, `fetchLocal`
sends that call to the local server. The cassette keeps the placeholder URL, so the
port is not part of the request. Replay uses `replayFetch` and does not use the network.

```ts
export function createClient(fetchImpl: typeof fetch): OpenAI {
  return new OpenAI({
    apiKey: API_KEY,
    baseURL: BASE_URL,
    fetch: fetchImpl,
    // A missing recording is a 404. A retry would get the same 404.
    maxRetries: 0,
  });
}
```

`API_KEY` is `not-a-real-key`. `BASE_URL` is `https://replay.invalid/v1`. Recording
passes `recordingFetch(fetchLocal(origin), cassette)` to `createClient`. Replay passes
`replayFetch(cassette, { hint: HINT })` to `createClient`. Both are in `src/session.ts`.

| Command       | What it does                                                    |
| ------------- | --------------------------------------------------------------- |
| `pnpm test`   | Records, then checks order, cycling, and a missing prompt.      |
| `pnpm replay` | Prints the cycled replies and the 404 message.                  |
| `pnpm record` | Does what `pnpm replay` does, and writes `cassettes/chat.json`. |

Run the commands in this directory. They need Node.js 22.23.4 or later.

`pnpm replay` prints:

```text
cycle: recorded-cycle-1 | recorded-cycle-2 | recorded-cycle-1
other: recorded-other-1 | recorded-other-2 | recorded-other-1
```

- Each prompt and each new `replayFetch` keeps its own count.
- A missing prompt gets HTTP 404 `{ "error": { "message" } }`. The client throws
  `NotFoundError`, and `runEval` ends that case in `error`. The message names the
  request and ends with the hint.
- The assistant text is the fixed strings in `src/replies.ts`, served once each.
  A further call is an HTTP error, and the cassette does not keep it. `pnpm record`
  writes that JSON to `cassettes/chat.json`. That file is not a hosted model, and it
  is not in the repository until that command runs.
