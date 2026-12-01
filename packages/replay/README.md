# @trialkit/replay

Record real HTTP replies once, then replay them without network calls or model fees. Pass the returned `fetch` to your SDK; its request builder and parser still run.

## Install

```sh
npm install --save-dev @trialkit/replay @trialkit/core
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. Peer: `@trialkit/core`; no other dependencies. ESM and CommonJS. The root uses web APIs; `@trialkit/replay/node` provides file access. The package never patches globals or reads the environment.

## Example

```ts
import { type Cassette, recordingFetch, replayFetch } from '@trialkit/replay';
import { readCassette, writeCassette } from '@trialkit/replay/node';

const path = 'cassettes/model.json';

export function recorder(): typeof fetch {
  const cassette: Cassette = [];
  return recordingFetch(globalThis.fetch, cassette, {
    save: () => writeCassette(path, cassette),
  });
}

export function replayer(): typeof fetch {
  return replayFetch(readCassette(path), { hint: 'Record the cassette again.' });
}
```

- Record and replay with the same base URL. Label replayed runs separately from real runs.
- Review cassette diffs for secrets before committing; request and response bodies are stored.
- See the [recording guide](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#record-and-replay-model-replies).

## Reference

| Export                                      | Contract                                                                                                                                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recordingFetch(fetch, cassette, options?)` | Returns a `fetch` wrapper; supply the real fetch and a `Cassette`, or `[]` for a new recording. Use one wrapper for all clients sharing a cassette and do not mutate it while in use.       |
| `replayFetch(cassette, options?)`           | Returns a network-free `fetch`; validates and indexes the cassette at creation. Do not mutate the cassette while the wrapper is in use.                                                     |
| `Cassette` / `CassetteEntry`                | JSON array of unique requests, each with at least one recorded response.                                                                                                                    |
| `CassetteRequest`                           | `method`, absolute `url`, optional matched `headers`, and either JSON `body`, text `text`, or neither.                                                                                      |
| `CassetteResponse`                          | `status` 200–299 except 204/205, with JSON `body` or stream `headers` and `chunks`.                                                                                                         |
| `RecordingOptions` / `ReplayOptions`        | Options below.                                                                                                                                                                              |
| `readCassette(path)`                        | From `@trialkit/replay/node`; synchronously reads and validates JSON, allowing a BOM. Missing or invalid files throw.                                                                       |
| `writeCassette(path, cassette)`             | From `@trialkit/replay/node`; validates, makes parent directories, and atomically replaces the file with two-space JSON and a final newline. A failed write leaves the old cassette intact. |

Cassette files use `{ "version": 1, "entries": [...] }`. Response bodies must be JSON values: unsupported values and cycles fail validation before a file is replaced.

`recordingFetch` and `replayFetch` accept only plain JSON data: ordinary arrays and objects, strings, finite numbers, booleans, and `null`. Subclasses, getters, serialization hooks, sparse arrays, and cycles raise misuse `TypeError`s at creation, before upstream or save. The wrapper uses a deep copy.

Before writing, `writeCassette` applies the reader's checks to the exact serialized output and compares it with an independent pre-hook snapshot. If a hook omits or changes data, the writer raises `TypeError` and leaves the old file in place. Documented number normalization still applies.

Python's [`trialkit-replay`](https://github.com/lzehrung/trialkit/blob/main/python/replay/README.md) reads and writes the same cassettes. The [shared contract and byte fixtures](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md) pin both implementations.

Python's `cassette_saver(path)` provides a serialized file-save callback for overlapping requests. Share one callback per destination; arbitrary save callbacks can overlap.

| Option         | Default    | Meaning                                                                                                                                                                                          |
| -------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `matchHeaders` | `[]`       | Both wrappers: case-insensitive request header names to match and store; a name that can hold a credential is refused (see below).                                                               |
| `redactQuery`  | `[]`       | Both wrappers: replace named query values with `REDACTED` in the cassette; use the same names for record and replay. A query parameter whose name can hold a credential must be named here.      |
| `mode`         | `'record'` | Recording only: `'record'` always calls the supplied fetch; `'auto'` replays the recorded responses of a request once each, in order, and sends each further call to the network and records it. |
| `save`         | None       | Recording only: callback with the changed cassette; JSON waits before fetch resolves, streams wait at their final read.                                                                          |
| `hint`         | None       | Replay only: non-empty text appended to the message of a miss and of a request whose recorded responses are used up.                                                                             |

The first append to a seeded request replaces that entry and its response list. The outer cassette stays the same. Read updated entries from that cassette, not from a previously held entry reference.

## Matching and responses

| Part    | Rule                                                                                                                                                                                                                                        |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Method  | Uppercase comparison.                                                                                                                                                                                                                       |
| URL     | Absolute; host is lowercase, default port, fragment and credentials are removed, query sorted by name with repeated values in order. Scheme, host, non-default port (including `0`), path and non-redacted query values count.              |
| Body    | JSON uses canonical JSON; non-JSON text matches exactly; no body matches only no body. The body alone can have 500 container levels; key and file envelopes do not count. JSON with lone surrogates or more body levels is treated as text. |
| Headers | Ignored unless named in `matchHeaders`.                                                                                                                                                                                                     |

HTTP(S) URL normalization includes ASCII host escapes, path backslashes, and numeric IPv4 forms such as `127.1`. Python refuses request and cassette hosts that are non-ASCII after percent-decoding, raw or escaped, including `café.fr` and `faß.de`. Errors name only the host, never the URL, path, or query. Use plain ASCII or WHATWG punycode instead (`xn--caf-dma.fr` for `café.fr`, `xn--fa-hia.de` for `faß.de`). No IDNA conversion occurs in Python's key path: the stdlib IDNA 2003 codec cannot match WHATWG Unicode rules, and replay adds no Unicode URL parsing dependency. TypeScript keeps WHATWG behavior. Native Python clients may encode raw Unicode to ASCII punycode before the transport receives it. Query backslashes remain data; a percent-encoded path backslash is not a separator.

Python cassette-key change before the first release: literal HTTP(S) authority/path backslashes now normalize to `/`. Older Python path recordings used `%5C`, so re-record those requests. Literal `%5C` inputs remain distinct from slash paths; query backslashes are unchanged.

Requests accept a string, `URL`, or `Request` plus fetch `init`; explicit `init.body` accepts strings, `URLSearchParams`, or UTF-8 bytes. Effective multipart headers, `FormData`, `Blob`, streams, iterables, and non-UTF-8 bytes are refused before network access. A native `Request` hides its original body type, so its clone is buffered instead, including streamed sources, with fixed **16 MiB** and **30 s** preflight caps and the effective abort signal. Use buffered `init.body` to avoid clone buffering. The forwarded original body stays unread.

Each call reads effective Fetch fields before copying other enumerable own init extensions, once per property, then snapshots mutable URLs, headers, form parameters, and byte bodies before awaiting. Other getter side effects are not supported. The same unredacted snapshot goes upstream; only cassette keys are redacted. An explicit null signal disables a source Request's signal; omission inherits it. Opaque original `Request` bodies remain unread.

With `matchHeaders: ['content-type']`, matching includes Fetch's inferred text or form media type. Explicit headers win; byte bodies remain untyped. Native `Request` and URL/init forms use the same rule.

Replay-generated validation errors, including invalid cassette versions, file paths, and changed serialization, are misuse `TypeError`s: evals report `error`, not a model quality failure. Exceptions from your upstream keep their original classification.

Invalid UTF-8 JSON responses pass through unchanged and are not saved. Cassette files use strict UTF-8; a corrupt file raises a path-naming read error. A leading BOM and a correctly encoded replacement character remain valid.

Abort before a queue slot commits rejects promptly without consuming a saved reply or starting upstream. A committed saved hit is delivered even if the signal then aborts; later calls keep their invocation order.

Malformed URL errors name the field and failed rule: absolute URL, valid host, or valid port. They never echo the original URL, query, or user information, including values selected for redaction.

Cassette copies, replay, and file writing handle deep responses without recursion. The request's 500-level key limit never limits response bodies.

Python also validates every seeded JSON response at factory creation, including unused entries, before upstream or save. Cycles, unsupported values, and non-string object keys are refused.

Both languages compress equivalent IPv6 spellings, including IPv4-mapped addresses, to the same lowercase hexadecimal key. Non-default ports remain distinct.

Python native stream close wraps ordinary upstream exceptions as `InfrastructureError`, preserving the close exception as cause. Cancellation, `KeyboardInterrupt`, and `SystemExit` propagate unchanged. A note always names a stored iteration error's type and message; exception context contains that earlier error only while it is active.

Selected request and stream response header values use Latin-1 code points for their original octets, as Fetch byte strings do. Repeated request values combine with `, ` in order; Python ignores unmatched raw names without decoding them.

The fixed 16 MiB stream cap measures decoded bytes, before UTF-8 text decoding. Python also applies a separate 16 MiB raw-read bound when raw bytes remain available. Compressed content cannot bypass the recording cap.

Live stream wrappers retain the upstream `url`, `type`, and `redirected` values, including on `clone()` results. Only replay lacks original response URL and redirect history.

A header or query parameter name can hold a credential when it contains `authorization`, `cookie`, `key`, `password`, `secret`, `signature` or `token`, or is `auth` or `sig`; case, `_`, and `-` do not count (`x-goog-api-key`, `x-amz-security-token`, `client_secret`). `matchHeaders` refuses such a header, because the cassette keeps the value of each header that it names. A request whose URL has such a query parameter is refused unless `redactQuery` names the parameter. Send credentials in headers that `matchHeaders` does not name, not in bodies; do not record token-fetch responses.

The recorder keeps only 2xx valid JSON without a non-null `error` member, or SSE, NDJSON, and JSON-sequence streams. It returns JSON unchanged; for streams it reads a clone and retains status, only `content-type`, and text chunks. Other responses are not recorded. Concurrent `save` calls can overlap. A save failure rejects the JSON fetch or final stream read with an infrastructure error and its original cause. The recorder then fails closed: every later call raises the same error before matching, upstream access, or save, even if an SDK retries. Fix the save failure before creating a new recorder.

Closing a stream early, including at an SDK's `[DONE]` marker, drains and records the full upstream body, including trailing bytes; the caller sees only what it read. Every streamed response has a fixed **16 MiB decoded-response cap**. Early-close draining has a fixed **30 s cap**, shortened by the request's timeout or abort signal. Cancel waits for recording and save. A failed, aborted, or over-limit stream is discarded; a cap error names the cap and says the cassette was not saved and must be re-recorded. A save failure after capture preserves unread live chunks and rejects only EOF or cancel. These limits have no options.

Replay gives each request's recorded responses in order, with independent counters per wrapper. A call after the last recorded response gets a 404 like a miss, and its message says that the recorded responses are used up: the run made more identical calls than the recording, and answers that start again would hide that. Record the cassette again for a run with more calls. JSON replies use the recorded status and body with `content-type: application/json`; streams retain status, headers and chunks without timing delays. A pre-aborted signal rejects. A miss returns 404 JSON `{ "error": { "message": "..." } }` with request details, recording advice and optional `hint`. SDKs that throw on 404 produce an infrastructure `error`; plain `fetch` callers must check `response.ok` and throw `infrastructureError` themselves.

JSON follows JavaScript number spelling: whitespace can change, large integers lose precision, and `-0` becomes `0` on replay. File reads and captured live responses normalize numeric overflow outside a request key, such as `1e400`, to `null`. Live upstream bytes do not change.

Python's native adapters close upstream when an eager JSON read fails or is cancelled, without appending or saving a partial response.

Python captures already buffered native streams from their decoded cache, without reading an exhausted stream or decoding content twice. Live bytes remain available before a save failure rejects EOF or close.

The 500-level limit applies only to request bodies used as canonical keys. Response JSON and cassette envelopes do not use that limit; accepted responses can be replayed and rewritten at the same depth in both languages.

Invalid arguments, options, cassette fields, or duplicate equivalent requests throw a `TypeError` naming the problem. Request-read errors reject before a real call; file operations also propagate filesystem errors. Use a stable placeholder base URL and forward to the real host in the supplied fetch if a host differs between machines.

In `auto` mode, concurrent identical misses each call the network; their responses are appended in arrival order. Replays have no original response URL or redirect history, and JSON replays omit provider headers such as request ids. Stream error events are recorded as stream content, so review them before saving a cassette for CI. A consumed `Request` rejects before network access with the runtime's request-read error.

`auto` counts a response that it records as used. A repeat of that call in the same run goes to the network and gets its own response, so the cassette holds one response for each call of the run (three trials of one prompt record three responses), and `replayFetch` serves the same calls from it. Mixed `Request` and URL/init calls reserve saved responses in invocation order. Only calls with the same uppercased method and normalized, query-redacted URL wait for earlier normalization and reservation. A stalled body does not block other methods or targets; upstream calls and saves can overlap.

Unknown option keys raise misuse `TypeError`s naming only the option, never its value. Python applies the same rule to unknown factory keywords.

Python publishes each new entry with its first response already present. Its file saver keeps snapshot creation and replacement under the same lock.

Python's `cassette_saver` requires a non-empty string filesystem form. Byte-returning and invalid path objects raise misuse `TypeError`s before file access.
