# @trialkit/replay

Record real HTTP replies once, then replay them without network calls or model fees. Pass the returned `fetch` to your SDK; its request builder and parser still run.

## Install

```sh
npm install --save-dev @trialkit/replay @trialkit/core
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. Peer: `@trialkit/core`; no other dependencies. ESM and CommonJS. The root uses web APIs; `@trialkit/replay/node` provides file access. The package never patches globals or reads the environment.

## Example

Install `openai` and `vitest` for this example. Pass the cassette fetch to the SDK. Vitest closes the recorder after the test reads the reply.

```ts
import { cassetteFetch } from '@trialkit/replay/node';
import OpenAI from 'openai';
import { afterAll, expect, it } from 'vitest';

const mode = process.env['RECORD_MODELS'] === '1' ? 'record' : 'replay';
const fetch = cassetteFetch({ mode, path: 'cassettes/model.json' });
afterAll(fetch.close);

const client = new OpenAI({
  apiKey: mode === 'record' ? process.env['OPENAI_API_KEY'] : 'replay',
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

Save this as `replay.test.ts`. With `OPENAI_API_KEY` set, run `RECORD_MODELS=1 npx vitest run replay.test.ts` once to record a real reply. Then run `npx vitest run replay.test.ts` without a key or network access.

- Record and replay with the same base URL. Label replayed runs separately. See the [recording guide](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#record-and-replay-model-replies).
- A request body that holds a changing value (a timestamp, a request id) misses on replay: name its JSON path, for example `cassetteFetch({ mode, path, redactBody: ['metadata.request_id'] })`. Adding `redactBody` changes the request key, so delete the old cassette and record again (recording into it keeps the old unredacted entries).
- Review cassette diffs for secrets before committing. Assign one writer per cassette file.

## Reference

| Export                                            | Contract                                                                                                                                                                      |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cassetteFetch(options)` / `CassetteFetchOptions` | From `@trialkit/replay/node`; return a Fetch function with an async `close()`. See the setup options below.                                                                   |
| `recordingFetch(fetch, cassette, options?)`       | Wrap the supplied fetch. Use `[]` for a new recording. Await the returned fetch's `close()` after the last response.                                                          |
| `replayFetch(cassette, options?)`                 | Validate and index a cassette and return a network-free fetch.                                                                                                                |
| `Cassette` / `CassetteEntry`                      | Array of unique requests, each with at least one recorded response.                                                                                                           |
| `CassetteRequest`                                 | `method`, absolute `url`, optional matched `headers`, and either JSON `body`, text `text`, or neither.                                                                        |
| `CassetteResponse`                                | Status 200–299 except 204/205, with JSON `body` or stream `headers` and `chunks`.                                                                                             |
| `RecordingOptions` / `ReplayOptions`              | Options below.                                                                                                                                                                |
| `readCassette(path)`                              | From `@trialkit/replay/node`; read a version-1 JSON file synchronously. Accepts a UTF-8 BOM; missing, corrupt, or invalid files throw.                                        |
| `writeCassette(path, cassette)`                   | From `@trialkit/replay/node`; validate, create parent directories, and atomically replace the two-space JSON file with a final LF. A failed write leaves the old file intact. |

`cassetteFetch` requires `path` and `mode` (no defaults). `replay` serves only saved replies and tells you how to record if the file is missing. `record` serves saved replies, records misses, and saves atomically on `close()`. It starts empty if the file is missing. `live` does not read or write the file. In replay and live modes, `close()` does nothing.

`fetch` defaults to `globalThis.fetch`. The setup helper shares `matchHeaders`, `redactQuery`, `redactBody`, and `hint` with the lower-level wrappers; their defaults are below. The [setup contract](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md#file-backed-setup) defines path resolution and shutdown. Use `recordingFetch` for a custom `save` callback.

- **File envelope:** Files wrap entries in `{ "version": 1, "entries": [...] }`.
- **Plain JSON only:** Factories deep-copy plain JSON and reject getters, serialization hooks, and cycles.
- **Write check:** `writeCassette` verifies persisted JSON against an independent snapshot so hooks cannot alter data.
- **Depth limit:** Request-key depth limits do not apply to responses or the file envelope.

| Option         | Default    | Meaning                                                                                                                    |
| -------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------- |
| `matchHeaders` | `[]`       | Both wrappers: case-insensitive request header names to store and match.                                                   |
| `redactQuery`  | `[]`       | Both wrappers: replace values of the named parameters with `REDACTED` in the key.                                          |
| `redactBody`   | `[]`       | Both wrappers: replace the values at these JSON body paths with `REDACTED` in the key and the stored body.                 |
| `mode`         | `'record'` | `recordingFetch` only. `'record'` always calls upstream. `'auto'` serves saved replies first, then records misses.         |
| `save`         | None       | `recordingFetch` only. Receives the cassette on append. `close()` waits for pending saves, not unfinished response bodies. |
| `hint`         | None       | Replay only: recording advice for a miss or exhausted replies. `cassetteFetch` also uses it when the file is missing.      |

- **Match consistency:** Use identical `matchHeaders`, `redactQuery` and `redactBody` options for recording and replay.
- **Body paths:** A path joins object keys and array indexes with dots: `metadata.request_id`, `messages.0.timestamp`. A path that the body lacks does nothing, and a body that is not JSON is unchanged. A JSON body that a cassette must keep as text (nested over 500 levels, a lone surrogate, a number that is not finite) is refused while any path is set. Keys that contain a dot cannot be named.
- **Credential names:** Any name containing `authorization`, `cookie`, `key`, `password`, `secret`, `signature`, or `token`, or equal to `auth` or `sig` (ignoring case, `_`, and `-`).
- **Credential rules:** `matchHeaders` rejects credential names. Requests fail unless `redactQuery` covers each matching query parameter. Send credentials in unmatched headers, not bodies, or name their body paths in `redactBody`. Review diffs before committing.

## Matching and requests

- **Targets:**
  - Methods compare in uppercase.
  - URLs must be absolute `http://host/…` or `https://host/…` URLs; another scheme or spelling is misuse. Keys drop credentials, fragments, and default ports, and sort query names while keeping repeated-value order.
  - Scheme, host, non-default port (including `0`), path, and non-redacted query values count.
  - Literal `^` in paths is distinct from `%5E`. Pass a string URL when the spelling matters: native `URL` and `Request` can already have escaped it. Re-record cassettes that used `%5E` for literal `^` from `[]`.
  - Malformed URL errors name the field and rule without echoing the input. Map stable test URLs to real hosts in your supplied fetch.
- **Query UTF-8:**
  - Query names and values must be valid UTF-8 after percent-decoding, even when redacted.
  - Wrappers and file helpers reject cassettes with `%EF%BF%BD` in a saved query (set them aside and re-record from `[]`).
  - Live requests with genuine U+FFFD still match.
- **Bodies & headers:**
  - JSON keys ignore whitespace and key order up to 500 body containers. Deeper JSON, escaped lone surrogates, and non-finite numbers match as exact text.
  - Literal lone surrogates in `init.body` become U+FFFD before matching like native Fetch. Replay rejects cassettes with a text key holding U+FFFD that is also canonicalizable JSON (re-record from `[]`).
  - No body matches only no body. Matched headers use Fetch byte strings.
  - Text and `URLSearchParams` infer `content-type` unless set; byte bodies do not.
- **Request inputs:**
  - Accepts string, `URL`, or `Request` with Fetch `init`. Explicit `init.body` accepts strings, `URLSearchParams`, or UTF-8 bytes.
  - Rejects effective multipart headers, non-UTF-8 bytes, `FormData`, `Blob`, streams, and iterables before network access.
  - Preflight reads a native `Request` clone with **16 MiB** and **30 s** caps plus the effective abort signal (use buffered `init.body` to skip clone buffering).
- **Signals & snapshots:**
  - Each call snapshots URL, headers (native `Headers` errors propagate unchanged), form parameters, and bytes before awaiting.
  - Effective Fetch fields read once before enumerable own `init` extensions (other getter side effects are unsupported).
  - Explicit `signal: null` disables a `Request` signal; omission inherits it. Invalid signals throw `TypeError` without consuming a reply.
  - Valid `init` signals pass upstream unchanged. Only cassette keys are redacted.
- **Forwarding & ordering:**
  - Without Fetch overrides, a native `Request` miss forwards an unread clone (preserving referrer, policy, and request-scoped dispatcher on Node's bundled and npm Undici; pass other dispatchers in `init`).
  - Explicit overrides forward the original input. A consumed `Request` rejects unless `init.body` replaces it.
  - Mixed `Request` and URL/`init` calls share one queue per method and normalized target in call order.
  - Pre-selection aborts do not consume replies, selected hits resolve, and stalled bodies do not block other targets.

## Responses and saves

- **Replay & `auto`:**
  - `replayFetch` serves each request's saved replies once in order.
  - Misses and exhausted entries return 404 JSON with recording advice and optional `hint`. SDKs turn 404 into infrastructure `error`; plain fetch callers must check `response.ok` and throw `infrastructureError`.
  - In `auto` mode, misses and exhausted entries call upstream and append in capture-completion order. Keep one unmutated recorder per cassette; saves can overlap.
  - The first append to a seeded request replaces that entry and its response list; read updates from the outer cassette.
- **Capture rules & streams:**
  - Saves 2xx JSON (without a non-null `error` member) and SSE, NDJSON, or JSON-sequence streams. A reply to HEAD, and a JSON reply with an empty body, pass through unrecorded.
  - Conflicting repeated `Content-Type` media types pass through unrecorded.
  - Replay streams saved chunks and omits provider headers on JSON replies.
  - Hand-written stream headers require HTTP token names and Latin-1 values without NUL, CR, or LF (omit `content-encoding` or use `identity`).
- **Stream buffers & close:**
  - Callers receive the upstream `Response` directly. Copy live chunks before mutating a default stream so capture sees original bytes (native byte streams isolate branches; transferring a shared buffer reports a capture error).
  - A fixed **16 MiB decoded-response cap** limits capture.
  - Aborting the request signal discards unfinished capture (even if an earlier listener suppresses the event on a native signal observable by `AbortSignal.any`), while committed replies still save. Cancelling only the live body can wait for capture.
  - Always await `record.close()` after the last reply: it blocks new calls, cancels preflight without consuming caller bodies, stops unfinished captures, reports unfinished recordings without query parameters, and waits for pending saves.
  - Known capture or save failures block later requests.
- **Errors:**
  - Invalid options, arguments, cassette fields, paths, or changed serialization throw misuse `TypeError` (`error`, never quality failure; unknown options name only the option).
  - Filesystem and supplied-fetch errors keep their own classification.

See the [shared cassette contract and fixtures](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md) and the companion Python package [`trialkit-replay`](https://github.com/lzehrung/trialkit/blob/main/python/replay/README.md).
