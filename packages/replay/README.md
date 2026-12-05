# @trialkit/replay

Record real HTTP replies once, then replay them without network calls or model fees. Pass the returned `fetch` to your SDK; its request builder and parser still run.

## Install

```sh
npm install --save-dev @trialkit/replay @trialkit/core
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. Peer: `@trialkit/core`; no other dependencies. ESM and CommonJS. The root uses web APIs; `@trialkit/replay/node` provides file access. The package never patches globals or reads the environment.

## Example

Use one recorder for the whole run and a fresh file, such as `cassettes/model-new.json`. Recording again with the same path replaces the previous file.

```ts
import { infrastructureError } from '@trialkit/core';
import { type Cassette, recordingFetch, replayFetch } from '@trialkit/replay';
import { readCassette, writeCassette } from '@trialkit/replay/node';

export async function recordReplies(path: string, urls: readonly string[]): Promise<void> {
  const cassette: Cassette = [];
  const record = recordingFetch(globalThis.fetch, cassette, {
    save: (updated) => writeCassette(path, updated),
  });
  try {
    for (const url of urls) {
      const reply = await record(url);
      if (!reply.ok) throw infrastructureError(`HTTP ${reply.status}`);
      await reply.json();
    }
  } finally {
    await record.close();
  }
}

export function replayer(path: string): typeof fetch {
  return replayFetch(readCassette(path));
}
```

Pass the returned `fetch` into your SDK client, such as `new OpenAI({ fetch })` or `createOpenAI({ fetch })`.

- Record and replay with the same base URL. Label replayed runs separately from real runs.
- Review cassette diffs for secrets before committing; request and response bodies are stored.
- Assign one writer per cassette file across Node.js worker threads and processes.
- See the [recording guide](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#record-and-replay-model-replies).

## Reference

| Export                                      | Contract                                                                                                                                                                      |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recordingFetch(fetch, cassette, options?)` | Wrap the supplied fetch. Use `[]` for a new recording. Await the returned fetch's `close()` after the last response.                                                          |
| `replayFetch(cassette, options?)`           | Validate and index a cassette and return a network-free fetch.                                                                                                                |
| `Cassette` / `CassetteEntry`                | Array of unique requests, each with at least one recorded response.                                                                                                           |
| `CassetteRequest`                           | `method`, absolute `url`, optional matched `headers`, and either JSON `body`, text `text`, or neither.                                                                        |
| `CassetteResponse`                          | Status 200–299 except 204/205, with JSON `body` or stream `headers` and `chunks`.                                                                                             |
| `RecordingOptions` / `ReplayOptions`        | Options below.                                                                                                                                                                |
| `readCassette(path)`                        | From `@trialkit/replay/node`; read a version-1 JSON file synchronously. Accepts a UTF-8 BOM; missing, corrupt, or invalid files throw.                                        |
| `writeCassette(path, cassette)`             | From `@trialkit/replay/node`; validate, create parent directories, and atomically replace the two-space JSON file with a final LF. A failed write leaves the old file intact. |

- **File envelope:** Files wrap entries in `{ "version": 1, "entries": [...] }`.
- **Plain JSON only:** Factories deep-copy plain JSON and reject getters, serialization hooks, and cycles.
- **Write check:** `writeCassette` verifies persisted JSON against an independent snapshot so hooks cannot alter data.
- **Depth limit:** Request-key depth limits do not apply to responses or the file envelope.

| Option         | Default    | Meaning                                                                                                                                |
| -------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `matchHeaders` | `[]`       | Both wrappers: case-insensitive request header names to store and match.                                                               |
| `redactQuery`  | `[]`       | Both wrappers: replace values of the named parameters with `REDACTED` in the key.                                                      |
| `mode`         | `'record'` | Always call the supplied fetch. `'auto'` serves only replies present at creation, then calls upstream and appends for future wrappers. |
| `save`         | None       | Receives the changed cassette after a background append. `close()` waits for pending saves, not unfinished response bodies.            |
| `hint`         | None       | Replay only: non-empty text appended to a miss or exhaustion message.                                                                  |

- **Match consistency:** Use identical `matchHeaders` and `redactQuery` options for recording and replay.
- **Credential names:** Any name containing `authorization`, `cookie`, `key`, `password`, `secret`, `signature`, or `token`, or equal to `auth` or `sig` (ignoring case, `_`, and `-`).
- **Credential rules:** `matchHeaders` rejects credential names. Requests fail unless `redactQuery` covers each matching query parameter. Send credentials in unmatched headers, not bodies, and review diffs before committing.

## Matching and requests

- **Targets:**
  - Methods compare in uppercase.
  - Absolute URL keys drop credentials, fragments, and default ports, and sort query names while keeping repeated-value order.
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
  - Saves 2xx JSON (without a non-null `error` member) and SSE, NDJSON, or JSON-sequence streams.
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
