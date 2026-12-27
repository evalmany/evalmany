# @evalmany/replay

Record HTTP replies once and replay them without a network or model fees. Give the wrapped `fetch` to your SDK so it still builds requests and parses replies.

## Install

Until the first release, [install the tarballs](https://github.com/evalmany/evalmany/blob/main/README.md#before-the-first-release). After release:

```sh
npm install --save-dev @evalmany/replay @evalmany/core
```

Requires Node.js 22.23.4 or later on Node, and TypeScript 5.4 or later for type checking. Supports ESM and CommonJS. The root uses web APIs; `@evalmany/replay/node` adds file access. The package does not patch globals or read environment variables.

## Example

Save this as `replay.mjs` and run `node replay.mjs`. The supplied fetch returns a fake reply and the replayer serves it from memory.

```js
import assert from 'node:assert/strict';
import { recordingFetch, replayFetch } from '@evalmany/replay';

const cassette = [];
const url = 'https://model.test/reply';
const record = recordingFetch(async () => Response.json({ label: 'billing' }), cassette);
await (await record(url)).json();
await record.close();

const response = await replayFetch(cassette)(url);
assert.deepEqual(await response.json(), { label: 'billing' });
```

For a cassette on disk, use [`cassetteFetch`](#file-backed-sdk-example). These files also work with [evalmany-replay for Python](https://github.com/evalmany/evalmany/blob/main/python/replay/README.md).

### File-backed SDK example

Install `openai` and `vitest`. Save this as `replay.test.ts` and save the [example cassette](https://github.com/evalmany/evalmany/blob/main/spec/fixtures/replay/onboarding-openai.json) as `cassettes/model.json`.

```ts
import { cassetteFetch } from '@evalmany/replay/node';
import OpenAI from 'openai';
import { afterAll, expect, it } from 'vitest';

const setting = process.env['EVALMANY_RECORD'];
const recording = setting === '1' ? 'record' : 'replay';
const mode = setting === 'auto' ? 'auto' : recording;
const fetch = cassetteFetch({ mode, path: 'cassettes/model.json' });
afterAll(fetch.close);

const client = new OpenAI({
  apiKey: mode === 'replay' ? 'replay' : process.env['OPENAI_API_KEY'],
  baseURL: 'https://api.openai.com/v1',
  fetch,
});

it('reads a model reply', async () => {
  const reply = await client.chat.completions.create({
    model: 'gpt-4.1-mini',
    messages: [{ role: 'user', content: 'Reply with exactly the word billing.' }],
    stream: false,
  });
  expect(reply.choices[0]?.message.content).toMatch(/billing/i);
});
```

Run `npx vitest run replay.test.ts` offline. With `OPENAI_API_KEY` set, use `EVALMANY_RECORD=auto` to add missing replies or `EVALMANY_RECORD=1` to refresh every request. Each real call can cost money. The example reads the switch, not the library. Keep the base URL the same and [label replayed runs separately](https://github.com/evalmany/evalmany/blob/main/docs/guide.md#record-and-replay-model-replies).

## Reference

| Export                                                             | Use                                                                                                                                                           |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cassetteFetch(options)` / `CassetteFetchOptions`                  | From `@evalmany/replay/node`. Return a file-backed fetch with async `close()`.                                                                                |
| `recordingFetch(fetch, cassette, options?)` / `RecordingOptions`   | Wrap a supplied fetch. Use `[]` to start a new cassette. Await `close()` after reading the last reply.                                                        |
| `replayFetch(cassette, options?)` / `ReplayOptions`                | Return a network-free fetch with its own reply counters.                                                                                                      |
| `readCassette(path)`                                               | From `@evalmany/replay/node`. Read and validate version-1 JSON synchronously, with or without a UTF-8 BOM.                                                    |
| `writeCassette(path, cassette)`                                    | From `@evalmany/replay/node`. Validate, create parent folders, and atomically replace the JSON file.                                                          |
| `Cassette`, `CassetteEntry`, `CassetteRequest`, `CassetteResponse` | Typed request and response entries. See the [file format and validation](https://github.com/evalmany/evalmany/blob/main/spec/replay.md#files-and-validation). |

| Option         | Default            | Use                                                                                                                                       |
| -------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `path`         | Required           | File-backed helper: path to the cassette.                                                                                                 |
| `mode`         | Required           | File-backed helper: [choose a recording mode](#recording-modes).                                                                          |
| `fetch`        | `globalThis.fetch` | File-backed helper: upstream for live calls.                                                                                              |
| `matchHeaders` | `[]`               | Store and match these case-insensitive request headers.                                                                                   |
| `redactQuery`  | `[]`               | Replace matched query values with `REDACTED` in storage and matching. Case, `_`, and `-` do not count in names.                           |
| `redactBody`   | `[]`               | Replace values at these JSON paths with `REDACTED` in storage and matching.                                                               |
| `hint`         | None               | Append recording advice to HTTP 404 responses for a miss or exhausted recording, and to the missing-cassette error in file-backed replay. |
| `mode`         | `'record'`         | `recordingFetch` only: `record` or `auto`.                                                                                                |
| `save`         | None               | `recordingFetch` only: callback after each append. Saves can overlap. `close()` waits for saves, not unfinished requests.                 |

## Recording modes

| Mode     | Makes real calls?                     | Uses saved replies?                  | What is saved                            | Costs money?                           |
| -------- | ------------------------------------- | ------------------------------------ | ---------------------------------------- | -------------------------------------- |
| `replay` | No                                    | Yes, once each                       | Nothing                                  | No                                     |
| `auto`   | Only for missing or exhausted replies | Yes, once each from the initial file | Append new replies for the next run      | Only real calls can cost money         |
| `record` | Every request                         | No                                   | Replace each refreshed request's replies | Every call can cost money on every run |
| `live`   | Every request                         | No                                   | Nothing                                  | Every call can cost money on every run |

Use `auto` to fill gaps and `record` to refresh. One run lasts as long as one wrapper. Identical requests share a queue, even across filtered tests. The first capture replaces the old queue in `record`; later replies append in capture order. A run that stops early can leave fewer replies, so replay can run out. Use `auto` to add the missing ones.

File-backed `auto` and `record` start empty if the file is missing. They save once on successful close, even if an eval failed. A capture or close failure leaves the old file intact. A request with no new capture keeps its old replies. Check the file diff for retained requests. To remove stale ones, set the file aside and record a full run from empty.

Use one writer per file and the same matching options across runs. In `replay` a missing file is an error. Closing `replay` or `live` does nothing. See [file-backed setup](https://github.com/evalmany/evalmany/blob/main/spec/replay.md#file-backed-setup) for paths and shutdown.

## Matching and requests

- **Key:** Same method, normalized HTTP(S) URL, body, and selected headers. JSON matching ignores key order and whitespace when the body can be canonicalized. See [request keys](https://github.com/evalmany/evalmany/blob/main/spec/replay.md#request-keys) for URL, UTF-8, depth, and legacy cassette rules. Set aside an affected cassette and re-record from empty rather than merging old queues.
- **Secrets and changing values:** Keep credentials in unmatched headers. Credential names such as `X-Amz-Credential` and `Session_ID` cannot be matched as headers and require redaction in queries. For changing or sensitive JSON values, give paths like `metadata.request_id` to `redactBody`. Changing redaction changes the key: record into a new cassette and review the diff. See [matching and credentials](https://github.com/evalmany/evalmany/blob/main/spec/replay.md#matching-options-and-credentials).
- **Binary bodies:** Match the exact buffered bytes by `CassetteRequest.bodySha256`. The cassette stores a SHA-256 digest, not the upload bytes. A new multipart boundary changes the digest. `redactBody` applies only to JSON. Replies can still contain private data.
- **Fetch inputs:** Accepts string URLs, `URL`, or `Request`. Use strings, `URLSearchParams`, or buffered bytes for `init.body`. To send multipart, pass bytes with a matching boundary in `Content-Type`, not `FormData`. Native `Request` preflight uses a 16 MiB cap and a 30 s deadline. See [request keys](https://github.com/evalmany/evalmany/blob/main/spec/replay.md#request-keys) for snapshots and forwarding, and [calls and errors](https://github.com/evalmany/evalmany/blob/main/spec/replay.md#calls-modes-and-errors) for ordering and aborts.

## Responses and saves

- **Replay:** Serves each saved reply once in order. Misses and exhausted entries return HTTP 404 with recording advice. SDKs raise on that status. With plain Fetch, check `response.ok` and throw `infrastructureError` so a miss is an `error`, not a quality `fail`.
- **Capture:** Records eligible 2xx JSON and SSE, NDJSON, or JSON-sequence streams, up to 16 MiB decoded. Replay drops provider headers on JSON replies. See [response rules](https://github.com/evalmany/evalmany/blob/main/spec/replay.md#responses) for skipped responses, stream headers, and safe buffer use.
- **Shutdown:** Read replies through EOF before awaiting `close()`. It stops unfinished captures, waits for pending saves, and reports capture and save failures. Invalid input raises misuse `TypeError`; supplied-fetch errors keep their class. See [calls, modes, and errors](https://github.com/evalmany/evalmany/blob/main/spec/replay.md#calls-modes-and-errors) for failure and cleanup details.
