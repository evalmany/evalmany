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

- Record and replay with the same base URL. Label replayed runs separately from real runs.
- Review cassette diffs for secrets before committing; request and response bodies are stored.
- See the [recording guide](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#record-and-replay-model-replies).

Assign one writer per cassette file across Node.js worker threads and processes.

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

Files wrap entries in `{ "version": 1, "entries": [...] }`. Factories accept plain JSON only, not getters, serialization hooks, or cycles, and use a deep copy. The writer checks the exact JSON it will persist against an independent snapshot; hooks cannot omit or change data. The request-key depth limit does not apply to responses or the file envelope.

| Option         | Default    | Meaning                                                                                                                                |
| -------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `matchHeaders` | `[]`       | Both wrappers: case-insensitive request header names to store and match.                                                               |
| `redactQuery`  | `[]`       | Both wrappers: replace values of the named parameters with `REDACTED` in the key.                                                      |
| `mode`         | `'record'` | Always call the supplied fetch. `'auto'` serves only replies present at creation, then calls upstream and appends for future wrappers. |
| `save`         | None       | Receives the changed cassette after a background append. `close()` waits for pending saves, not unfinished response bodies.            |
| `hint`         | None       | Replay only: non-empty text appended to a miss or exhaustion message.                                                                  |

Use identical matching options for recording and replay. A header or query parameter name can hold a credential if it contains `authorization`, `cookie`, `key`, `password`, `secret`, `signature`, or `token`, or equals `auth` or `sig`, ignoring case, `_`, and `-`. `matchHeaders` refuses such names; the request is refused unless `redactQuery` covers each such query name. Send credentials in unmatched headers, not in bodies, and review cassette diffs before committing.

## Matching and requests

Methods compare in uppercase. Absolute URL keys omit credentials, fragments, and default ports, and sort query names without reordering repeated values. Scheme, host, non-default port (including `0`), path, and non-redacted query values count. Malformed URL errors name the field and rule but do not echo the input. To use a stable test URL across machines, map it to the actual host in the supplied fetch.

Query names and values must be UTF-8 after percent-decoding, even when a value would be redacted. Older cassettes with `%EF%BF%BD` in a saved query may have merged replies from different requests. The wrappers and file helpers refuse those cassettes. Set them aside and re-record from `[]`. A live request with genuine U+FFFD still matches.

JSON keys ignore whitespace and object-key order, with a limit of 500 body containers. Deeper JSON, escaped lone surrogates, and non-finite numbers fall back to exact text. A literal lone surrogate in `init.body` becomes U+FFFD before matching, as in native Fetch. No body matches only no body. Matched headers use Fetch byte strings; text and URLSearchParams infer a `content-type` unless explicitly set. Byte bodies have no inferred type.

Older Fetch cassettes from requests with literal lone surrogates inside JSON can miss or select a different reply. The old text key and new JSON key can have separate queues, and the file does not retain their combined order. Replay refuses cassettes with a text key that contains U+FFFD and is also canonicalizable JSON. Set the affected cassette aside before replay or `auto`. Start a person-initiated recording from `[]`, review it, then replace the old file. Do not seed the new run with the old file.

Requests accept a string, `URL`, or `Request` with Fetch `init`. Explicit `init.body` accepts strings, URLSearchParams, or UTF-8 bytes. Effective multipart headers, non-UTF-8 bytes, `FormData`, `Blob`, streams, and iterables are refused before network access. Preflight reads a clone of a native `Request` with fixed **16 MiB** and **30 s** caps and the effective abort signal. Use buffered `init.body` to avoid clone buffering.

Each call snapshots the URL, headers, form parameters, and bytes before awaiting. Effective Fetch fields are read once, before other enumerable own init extensions. Other getter side effects are not supported. An explicit null signal disables a source Request's signal; omission inherits it. An invalid signal throws `TypeError` without consuming a saved reply. A valid signal supplied in `init` goes upstream unchanged. Only cassette keys are redacted.

Native `Headers` snapshots supplied headers before matching or forwarding. Its exceptions propagate unchanged.

Without Fetch overrides, a native `Request` miss forwards an unread clone, preserving referrer, policy, and the request-scoped dispatcher on Node's bundled and npm Undici implementations. The original remains reusable. If another implementation's dispatcher cannot be preserved, pass the dispatcher explicitly in `init`. Explicit overrides go upstream with the original input. A consumed `Request` rejects if its original body is needed; a supported replacement `init.body` can still be forwarded.

Mixed Request and URL/init calls select saved replies in invocation order. Only the same method and normalized, query-redacted target share a queue. Abort before reply selection or upstream dispatch does not consume a saved reply. A saved hit selected before abort still resolves. Other methods and targets are not blocked by a stalled body.

## Responses and saves

Each `replayFetch` instance gives each request its saved replies once each, in order. A miss or exhausted reply list returns 404 JSON with recording advice and optional `hint`. SDKs that throw on 404 produce an infrastructure `error`; plain fetch callers must check `response.ok` and throw `infrastructureError`. Re-record if the run needs more identical calls. A recorder in `auto` calls upstream when a saved reply is missing or exhausted instead of returning a synthetic 404.

The recorder keeps successful JSON without a non-null `error` member, and successful SSE, NDJSON, and JSON-sequence streams. Repeated `Content-Type` fields must agree on the media type; conflicting types pass through without recording. Replay streams the saved chunks; JSON replay has no provider headers. Hand-written stream headers need HTTP token names and Latin-1 values without NUL, CR, or LF. Omit `content-encoding` or use `identity` because the chunks are decoded.

The caller gets the upstream `Response` itself. A default stream can share its chunk buffers with capture: mutating a chunk before capture reads it can change what gets saved. Do not reuse or change a buffer after enqueueing it in an upstream default stream. Copy a live chunk before editing it. A native byte stream isolates the branches. If transferring a shared buffer prevents capture, the recorder reports a capture error instead of saving partial bytes.

The **16 MiB decoded-response cap** limits capture, not the live body. Aborting the request signal discards unfinished capture, even if an earlier listener suppresses the event on a native signal that `AbortSignal.any` can observe. A reply already committed still saves. Cancelling only the live body can wait for capture to finish. After reading the last reply, await `record.close()` before replaying. Close refuses new calls, cancels request-body preflight without consuming the caller's body, and stops unfinished captures. It reports unfinished recordings without query parameters and waits for pending saves, not the network. A known capture or save failure also blocks later requests.

Use one recorder per cassette and do not mutate it during use. Concurrent `auto` misses each call upstream and append in capture-completion order; saves can overlap. The first append to a seeded request replaces that entry and its response list. Read updated entries from the outer cassette, not a previously held entry reference.

Invalid options, arguments, cassette fields, paths, or changed serialization throw misuse `TypeError`s: evals report `error`, not a quality failure. Unknown options name only the option. Filesystem errors and errors from the supplied fetch retain their own classification.

See the [shared cassette contract and fixtures](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md) and the companion Python package [`trialkit-replay`](https://github.com/lzehrung/trialkit/blob/main/python/replay/README.md).
