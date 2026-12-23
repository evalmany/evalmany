# HTTP record and replay

`@trialkit/replay` and `trialkit.replay` share cassette files. The app supplies a fetch function, an httpx2/httpx transport, or the stdlib model-client byte transport. Neither package patches globals, reads environment variables, or sends a replay to the network.

Python's `trialkit.replay.httpx2` and `trialkit.replay.httpx` submodules each export `recording_transport` and `replay_transport`, using one shared implementation with the named technology's native sync and async bases. The root imports neither HTTPX module. Each integration is an optional extra; neither SDK is a package requirement.

## Files and validation

A file is UTF-8 JSON with this envelope:

```json
{ "version": 1, "entries": [] }
```

A file contains the cassette in `entries`; readers do not return extra envelope fields.

- They accept one leading U+FEFF byte order mark and correctly encoded U+FFFD.
- Missing files, malformed JSON, and invalid UTF-8 are file-read errors; invalid encoding diagnostics name the path.
- A missing or unsupported version, invalid entries, and duplicate equivalent requests are misuse `TypeError`s. The fixture manifest names each language's exact error classes; filesystem errors retain their native class where applicable.

Extra JSON fields inside entries are preserved but do not affect matching.

- Recorder and replayer inputs must be plain JSON: ordinary arrays and objects (exact `list` and `dict` in Python), strings, finite numbers, booleans, and `null`.
- Subclasses, getters, serialization hooks, sparse arrays, and cycles raise misuse `TypeError`s at creation, before upstream or save.
- Wrappers use detached copies, with separate copies of repeated references, for matching and appending.
- The public recording cassette remains the append target.

Writers validate first, create parent directories, write a unique temporary file beside the target, and atomically replace the target.

- Output uses two-space indentation, LF, and one final newline.
- Validation or write failure leaves the old file intact.
- Failed temporary-file cleanup reports the temporary path and retains the original error as its cause.

The TypeScript file writer requires defined request fields to be own and enumerable.

- Unlike the wrapper factories, it accepts stable own enumerable getters.
- It validates the exact serialized output as a reader would and checks both the output and source against an independent pre-hook snapshot.
- Hooks cannot omit or change data, including by mutating the input during serialization.
- Documented number normalization is allowed; changed serialization raises misuse `TypeError`.

Use one writer per TypeScript cassette path across worker threads and processes. Atomic replacement does not merge concurrent changes.

Python file helpers, including `cassette_saver`, require non-empty string paths or path objects whose filesystem form is a non-empty string.

- Byte-returning, empty, and invalid paths raise misuse `TypeError` before file access.
- Share one `cassette_saver(path)` callback per destination.
- It holds its instance-owned lock from validation and snapshot encoding through atomic replacement, so an older overlapping save cannot replace a newer snapshot.

## Request keys

Each entry has a `request` and a non-empty `responses` array. A request has a non-empty `method` compared in uppercase and an absolute `url`. Optional `headers` map names to strings; names compare in lowercase and cannot differ only by case. A request can have `body` (any JSON value, including `null`), `text` (a string), `bodySha256` (64 lowercase hexadecimal digits), or none of the three. No body matches only no body. `bodySha256` has the same spelling in both languages.

Request and cassette URLs start with `http://` or `https://` and a host. Any other scheme, and a spelling without exactly two slashes (`http:host/x`, `http:///host/x`), is a misuse `TypeError`. URL keys omit user information, fragments, and default ports. They lowercase the host and sort query names in UTF-16 order, retaining the order of repeated values. Scheme, host, path, non-default ports (including explicit `0`), and non-redacted query values count. HTTP(S) keys follow WHATWG spelling for percent-decoded hosts and numeric IPv4 forms such as `127.1`, hexadecimal, octal, and one-component addresses. IPv6 uses compressed lowercase hexadecimal including for IPv4-mapped addresses. Equivalent host spellings cannot appear as separate entries.

Omit leading zeros in each IPv6 group. Compress the longest run of two or more zero groups with `::`. If runs tie, compress the first.

Query names and values must be UTF-8 after percent-decoding, even when a value would be redacted. Invalid UTF-8 raises misuse `TypeError` before reply selection or upstream access. URLs in `fixtures/replay/urls.json` pin this rule. New keys encode U+FFFD as `%ef%bf%bd`. Older recorders used `%EF%BF%BD` for both literal U+FFFD and invalid UTF-8, losing which request selected each reply. Readers, writers, and wrappers refuse the old spelling in the saved query. Set the cassette aside and re-record from `[]`; do not merge the old queues. Live requests may use either escape spelling.

Literal HTTP(S) authority and path backslashes normalize to `/`. Older Python keys used `%5C` for path backslashes and will not match the new slash key. Re-record affected requests. A percent-encoded path backslash remains distinct; query backslashes remain data.

Replay keys preserve literal `^` in a path, distinct from `%5E`, even when the runtime URL parser escapes `^`. Pass a string URL to Fetch wrappers to preserve the original spelling; a native `URL` or `Request` can already have escaped it. Older Python or TypeScript recorders that mapped both spellings to `%5E` cannot recover their order; re-record affected requests from an empty cassette. A bracketed IPv6 authority must end at `]` or follow it with `:port`; a suffix like `]8000` is invalid. Scoped IPv6 hosts are refused because Fetch cannot represent them. Use an unscoped host in requests and cassettes.

Reject a scope delimiter in the raw bracketed host before percent-decoding or selecting a reply.

Recorded hosts use ASCII, including punycode. Python refuses any non-ASCII host after percent-decoding a request or cassette URL, whether the Unicode was raw or escaped. Its misuse error names only the host and advises plain ASCII or valid WHATWG punycode. Python's stdlib IDNA 2003 cannot match WHATWG Unicode normalization and validation; replay adds no Unicode URL parsing dependency. Native httpx2 and httpx requests may already have encoded the host as punycode; those hosts are accepted. The stdlib adapters receive raw hosts and refuse non-ASCII ones.

TypeScript retains WHATWG behavior: `café.fr` maps to `xn--caf-dma.fr`, `faß.de` to `xn--fa-hia.de` (not `fass.de`), and `aᎠb.test` to `xn--ab-y8l.test`, whether raw or escaped. A leading combining mark such as `%CC%81a.test` has no valid WHATWG key. `fixtures/replay/urls.json` pins portable keys and distinct pairs, as well as TypeScript's `canonical` value (or `null`) for `nonAsciiHosts` refused by Python. `fixtures/replay/hosts.json` pins the adapter boundary.

Malformed URL diagnostics name the request or cassette field and failed rule: `must be an absolute URL`, `must use the http or https scheme`, `has an invalid host`, or `has an invalid port`. This includes invalid numeric hosts. Diagnostics never echo the raw URL, query, or user information, including when parsing fails before redaction. `invalidReasons` in `fixtures/replay/urls.json` pins the reasons in both languages.

JSON request bodies use core's canonical JSON, ignoring object-key order and whitespace. The limit counts only body containers, not key or cassette envelopes. Bodies at 499 and 500 levels match canonically; at 501, or with lone surrogates or non-finite numbers, they match as exact text instead. An empty byte body means no body. In UTF-8 text, a BOM remains part of the text. `fixtures/replay/request-depths.json` pins the boundary through recording, file round trips, and replay. Name changing values in `redactBody` to keep them out of the key.

Fetch converts literal lone surrogate code units in `init.body` to U+FFFD before keying, just as it does before sending the body. An ASCII JSON escape such as `"\ud800"` still matches as exact text.

Older Fetch recordings may have stored that JSON as `text`. If that queue is separate from a `body` queue, replay can miss or select a different reply. Readers, writers, and wrappers in both languages refuse a `text` key that contains U+FFFD and can be parsed as canonical JSON. Set an affected cassette aside before replay or `auto`. Re-record in a person-initiated run from `[]`, review the new cassette, then replace the old file. Do not merge the old queues; their combined order was not saved.

A nonempty request body is binary if it is not valid UTF-8 or its effective `Content-Type` is not a text type. Without a `Content-Type`, use the UTF-8 check alone. Text types are `text/*`, `application/json`, `application/xml`, `application/x-www-form-urlencoded`, the JSON stream types below, and types that end in `+json` or `+xml`. Compare media types as for response capture. A present header with a malformed or conflicting media type selects binary handling.

- For a binary body, save only `bodySha256`, the SHA-256 of the exact bytes sent. Do not decode or store multipart fields, file names, or body bytes. JSON replies still follow the response capture rules. `redactBody` does not change binary keys.
- The boundary and part order count as bytes. Use the same buffered serialization when recording and replaying multipart; a new random boundary cannot match. Use a reader with binary-key support for these cassettes. Re-record a previously stored text key if its declared media type now selects binary.
- Python requires buffered bodies. A stdlib `HttpRequest.body` must be `bytes`; another type is misuse. In Fetch `init.body`, use a string, `URLSearchParams`, or buffered bytes; send multipart as bytes with its boundary in the header. Direct `FormData`, `Blob`, streams, and iterables remain unsupported. A native `Request` does not expose its original source type. Preflight reads a clone even when the source was a stream, with a fixed 16 MiB raw-request cap and 30-second deadline, shortened by the effective abort signal. Abort and limit failures precede matching and upstream access.

TypeScript snapshots the unredacted URL, effective Fetch fields (including inherited and accessor-backed members), headers, URLSearchParams, and byte bodies at invocation. It reads each init property once, capturing known Fetch fields before copying other enumerable own extensions. Extensions cannot overwrite captured Fetch fields and do not enter the key. Other getter side effects are not supported. An explicit null signal disables the source Request's signal; omission inherits it. Matching and forwarding use the same captured headers and effective signal. Redaction affects only the stored key.

With a native `Request` and no Fetch overrides, the recorder takes an unread clone at invocation. Preflight reads a separate clone. A miss forwards the unread clone without synthetic Fetch fields, preserving the native referrer, policy, and request-scoped dispatcher on Node and npm Undici. A detectable dispatcher the recorder cannot preserve is a misuse error; pass it explicitly in `init`. Explicit overrides go upstream with the original input. A consumed body is refused when needed; a supported replacement `init.body` can still be forwarded.

Preflight raises misuse `TypeError` if it needs a used or locked Request body. The native refusal is retained as the cause. Native `Headers` snapshots the effective headers and its exceptions propagate unchanged, as do exceptions from caller getters or the supplied upstream.

### Matching options and credentials

`matchHeaders` / `match_headers` defaults to no names.

- Only the named headers are stored and matched.
- Names must be HTTP tokens, compare in lowercase, and are deduplicated.
- Use the same names for recording and replay.
- Fetch and native Python use Latin-1 code points for selected octets and join repeats with `, ` in wire order.
- Native Python selects raw names before decoding values and also reads `content-type` to identify binary bodies.
- In a stdlib mapping, precombine each selected name and `content-type` into one value.
- Case variants of those names raise misuse `TypeError` before upstream access or reply selection.
- `fixtures/replay/request-header-octets.json` pins the portable values.

Fetch matching uses the effective `content-type`: a string defaults to `text/plain;charset=UTF-8`, and URLSearchParams to `application/x-www-form-urlencoded;charset=UTF-8`.

- An explicit header wins.
- Byte bodies have no inferred type.
- Equivalent native Request and URL/init forms match.

Older native Python matching could map different non-ASCII header octets to the same key.

- If an old cassette used non-ASCII values in selected headers, set it aside before replay or `auto`.
- Start a person-initiated `record` run with an empty cassette (`[]`), review it, then replace the affected file.
- Do not seed the new run with the old file: version 1 cannot recover the original octets.

`redactQuery` / `redact_query` defaults to no names.

- It replaces every named query value with `REDACTED` for storage and matching.
- Names compare in lowercase with `_` and `-` removed.
- Each name must be a string that is non-empty after normalization.
- Use the same list for recording and replay.

A normalized name can hold a credential if it contains `authorization`, `bearer`, `cookie`, `credential`, `csrf`, `jwt`, `key`, `passwd`, `password`, `pwd`, `secret`, `sessionid`, `signature`, `token`, or `xsrf`, or equals `auth` or `sig`. Names such as `sigma`, `signal`, `author`, `design` and `api-version` do not match.

- The header option refuses these names at creation.
- A request with such a query name is refused before upstream access unless the redaction option names it.
- Errors name the parameter, never its value.
- Unmatched headers are not stored.
- Inspect cassette diffs before committing.

`redactBody` / `redact_body` defaults to no paths.

- Each path joins object keys and array indexes with `.`, for example `metadata.request_id` or `messages.0.timestamp`, and every segment is non-empty.
- Keys that contain `.` cannot be named.
- It replaces the value at each path in a JSON request body with `"REDACTED"`, for storage and matching, as `redactQuery` does for query values.
- Use the same list for recording and replay; the replay miss message shows the redacted body.

A segment selects an own object key, or in an array a decimal index without leading zeros that is less than the length.

- A path the body does not have, including one through a scalar, changes nothing.
- A body that is not JSON stays text and is unchanged.
- A duplicate key in a JSON body keeps its last value, as `JSON.parse` and `json.loads` do, and redaction applies to that value.
- The cassette shape and version do not change.
- Adding or changing the option changes request keys: record the cassette again.

A body that is JSON but would be stored as text (see the depth, surrogate, and finite-number rules above) cannot be redacted, and its text could hide a value from a path, for example behind a duplicate key.

- When any path is set, recording and replay refuse such a body with a misuse `TypeError` that names the option, whether or not a path matches.
- This check uses the body as sent, before redaction.
- Creation raises a misuse `TypeError` that names the option, the path and its index for a value that is not a list of strings, for an empty segment, or for a hole in a TypeScript array.
- The list is read once at creation.

## Responses

A saved response has an integer `status` from 200 through 299, except 204 and 205, and exactly one of:

- `body`: a parsed JSON value, including `null`. Functions, symbols, undefined members, unsupported objects, and cycles are invalid. Replay serializes the body with `content-type: application/json`, without provider headers.
- `headers`: an object of string values, and `chunks`: an array of UTF-8 text chunks, possibly empty. Replay retains the headers and chunks, without timing delays.

Saved stream header names must be nonempty HTTP tokens with no case-insensitive duplicates.

- Values map Latin-1 code points to octets, excluding NUL, CR, and LF.
- Since chunks are decoded, `content-encoding` must be absent or `identity`, ignoring case and surrounding spaces and tabs.
- Invalid saved headers are misuse.
- `fixtures/replay/header-octets.json` pins a non-ASCII parameter.

Recorders store only successful JSON without a non-null `error` member, or successful SSE, NDJSON, and JSON-sequence streams.

- Recorders skip HEAD responses and empty JSON bodies. An empty body is not a capture failure: the reply passes through and later requests are served.
- JSON media types are `application/json` and types ending in `+json`; stream media types are `text/event-stream`, `application/x-ndjson`, `application/ndjson`, and `application/json-seq`.
- Media comparison strips parameters, trims ECMAScript whitespace, and ignores case.
- `fixtures/replay/response-media.json` pins that U+0085 is not trimmed.

Recorders compare the media types of all `Content-Type` values, including case variants in Python stdlib mappings.

- Native HTTPX values are decoded from raw octets; Fetch and `urllib_transport` join repeated fields.
- Coalesced values split at commas outside quoted parameters.
- A response qualifies only if all values name a single eligible media type.
- A saved stream keeps the first value.
- Noneligible responses, including conflicting media types or nonportable values, pass through unread where possible.
- Callers keep the live headers, including live content encoding.

JSON numbers follow ECMAScript double semantics.

- Numeric spelling and whitespace can change: large integers round and `-0` becomes `0`.
- File reads and live capture normalize overflow outside a request key, such as `1e400`, to `null`.
- The 500-level request-key limit does not apply to responses or the envelope.
- TypeScript cassette copies, replay, and file writing do not depend on the JavaScript stack size.
- Reader-accepted responses can be replayed, recorded, and rewritten at the same depth.
- `fixtures/replay/response-depths.json` pins file byte hashes at levels including those beyond Python's parser recursion limit.

Capture strictly decodes UTF-8 and parses eligible JSON before saving.

- Incremental decoding and re-encoding preserve stream bytes, including a BOM and characters split across chunks.
- Capture omits empty decoded fragments; replay still accepts explicitly stored empty chunks.
- A truncated final character is invalid.
- `fixtures/replay/utf8.json` pins the exact bytes.

Every recorder caps capture of eligible JSON and streams at **16 MiB (16,777,216 bytes)** after content decoding. A reply over the cap is not recorded. The low-level stdlib recorder raises an error instead of returning it.

- Native Python also checks a separate 16 MiB raw-read cap when it can see wire bytes.
- Other recorders return the live bytes even past the capture cap.
- `fixtures/replay/decoded-limit.json` tests gzip below, at, and above a reduced cap; `fixtures/replay/stream-close.json` pins the production byte bounds.

Fetch recording returns the upstream `Response` itself and captures a clone, copying each chunk on read.

- The live response keeps its identity, headers, URL and native cancellation behavior.
- Replay has no original URL or redirect history.
- A default stream can share chunk buffers across the branches.
- Mutating a buffer before capture reads it can alter the recording.
- An upstream must not reuse or modify a buffer after enqueueing it; a caller must copy a live chunk before editing it.
- Native byte streams isolate the branches.
- If the live branch transfers a shared buffer before capture reads it, capture fails rather than saving partial bytes.

Python's stdlib `recording_http` and `replay_http` use the same validation, keys, counters, and modes but transfer complete responses: a non-empty stream becomes one text chunk. The optional `trialkit-replay[judge]` extra supplies that `HttpTransport` protocol. Model clients keep their status checks, retries, deadlines, and error-body parsing; see [model-clients.md](model-clients.md#app-owned-http-transports).

`recording_http` raises `InfrastructureError` on the call that detects a capture or save failure. Later calls raise the first failure before checking the cassette or calling upstream. Ineligible and empty JSON replies still pass through.

Replayed stdlib stream replies get their own header mapping. Changes to that mapping do not change the saved reply or what a later `auto` append writes.

## Recording modes

One run is the lifetime of one wrapper. Use `auto` to fill gaps and `record` to refresh replies.

| Mode     | Makes real calls?       | Uses saved replies?                      | What is saved                            | Costs money?                         |
| -------- | ----------------------- | ---------------------------------------- | ---------------------------------------- | ------------------------------------ |
| `replay` | No                      | Yes, once each                           | Nothing                                  | No                                   |
| `auto`   | On a miss or exhaustion | Yes, once each from the initial cassette | Append new replies for the next run      | Only real calls can cost money       |
| `record` | Every request           | No                                       | Replace each refreshed request's replies | Every call can cost money, every run |
| `live`   | Every request           | No                                       | Nothing                                  | Every call can cost money, every run |

File-backed helpers require one of these modes. `recordingFetch`, `recording_transport` and `recording_http` take `record` (default) or `auto`. `replayFetch`, `replay_transport` and `replay_http` only replay. See [init](init.md#the-example-eval) for the switches in generated tests.

- In `record`, the first complete recordable response for a request replaces its whole saved queue. Further responses for that request append in capture-completion order. Requests match by [key](#request-keys), not test name. Two tests with identical requests share a queue.
- Keep the request, extra entry fields and position of each existing key. Append new keys in order of first capture. A key with no new recordable response keeps its old replies, even when a request failed. A filtered run therefore keeps other requests. Check the file diff after close. To remove stale keys, set the file aside, record the full run from empty and review the replacement.
- An eval failure does not roll back a recording. If a run stops early and closes successfully, a request it already refreshed keeps only its new replies. A later replay can run out. Use `auto` to fill the gaps. Low-level saves that already succeeded also stand.

## File-backed setup

Pass `mode` and `path` to `cassetteFetch` on `@trialkit/replay/node` or to Python's `cassette_transport`. Both optional HTTPX modules also provide `cassette_async_transport` for async clients; the stdlib byte transport is synchronous. No helper reads the environment.

- `replay` reads the file at creation. A missing file raises misuse with advice to use `auto` to add replies or `record` to refresh them.
- `record` and `auto` load an existing file or start empty if absent. They write once on successful close with the atomic file writer and keep the native recorder's context and shutdown rules.
- `live` does not access the filesystem or check `path`. Close does nothing in `live` and `replay`. In Python live mode, the caller owns the inner transport's lifecycle.

While a recorder's close is running, another close raises misuse at once.

- This includes reentrant calls from shutdown or the file writer.
- After close finishes, later closes report its outcome without repeating shutdown or the write.
- A recorder refuses requests and context entry once close starts; on failure it gives the earlier diagnostic.
- A capture, shutdown, or file-write failure leaves the previous file intact.
- The stdlib `cassette_transport` returns the live reply on a capture failure. It reports the failure as `InfrastructureError` on the next request and on close.
- The TypeScript file-write error keeps the original error, including any temporary-file cleanup path.
- A Python context exit preserves the exception already unwinding the context, including cancellation.
- A secondary close failure may add a note, but cannot replace that exception.
- Wait for all Python requests to finish before closing.

In every mode except `live`, `path` must name a file, not an existing directory or a spelling that ends with a separator, `.` or `..` path segment.

- Setup binds an absolute path at creation.
- It resolves the deepest existing parent to its real path before appending any missing parent folders and the file name.
- Reads and writes use that same path.
- Use one writer per cassette file; atomic replacement does not merge writes from another recorder or process.
- Files that exist but cannot be read or parsed are not treated as missing.

Fetch defaults to `globalThis.fetch`.

- Python's HTTPX setup uses the matching native HTTP transport by default in `record` and `auto`, without using settings from the environment.
- Pass `inner` in Python live mode or when using the stdlib recorder.
- The usual matching options apply except in `live`; `hint` adds the app's recording instructions to replay errors.
- Use the lower-level recorder for a custom `save` callback.
- Setup rejects unknown options at creation and names the key.

## Calls, modes, and errors

Each wrapper owns independent response counters.

- Replay serves recorded responses once each, in order.
- TypeScript reserves replies in invocation order, including mixed `Request` and URL/init calls.
- Only calls with the same uppercased method and normalized, query-redacted URL share a normalization/reservation queue.
- A stalled body does not block other methods or targets; upstream calls and saves are not serialized.

In replay, a missing request or exhausted response list returns 404 JSON `{ "error": { "message": "..." } }`.

- The message distinguishes the conditions. File-backed helpers recommend `auto` to add missing replies and `record` to refresh them. Replay-only helpers say to record the request again. Both append the app's `hint` if provided (non-empty text, by default absent). The app knows whether calls cost money.
- No replay repeats the last reply or silently records a miss.
- A 404 thrown by an SDK or HTTPX `raise_for_status()` is infrastructure under [errors.md](errors.md); plain callers must check the status or raise it.

An empty Fetch cassette tells the caller to close an ongoing recorder and create a new replayer. A replayer uses the cassette it received at creation, not later appends.

TypeScript rejects an invalid `signal` with `TypeError` before selecting a saved reply or calling upstream.

- It rejects a pre-aborted signal and listens for abort while queued or reading a request body.
- When `AbortSignal.any` can compose the native signal, it listens to a private dependent signal so an earlier caller listener cannot suppress cancellation.
- It checks the signal again after each body read and before selecting a saved reply or calling upstream.
- It rejects with the original abort reason.
- An earlier abort does not consume a saved reply or start upstream.
- A saved hit selected before abort still resolves.
- Removing an aborted caller's wait does not reorder later slots.
- Python propagates cancellation through its async transport.

The [recording modes](#recording-modes) determine when a low-level recorder calls upstream.

- A recordable upstream reply is appended for future wrappers, not added to the current `auto` seed.
- Concurrent identical misses each call upstream; responses append in capture-completion order.
- A first append to a seeded request replaces the entry and response list, not the outer cassette.
- Read updated entries from that cassette rather than a previously held entry reference.
- Python publishes new entries with their first response already present.

`save` defaults to none.

- It receives the same cassette after append.
- Native Python calls it in the request's own thread or task before delivery.
- The async transport awaits an awaitable result in that task.
- Fetch reads, appends, and saves on a separate branch.
- The live Fetch reply never waits for persistence, and abort does not cancel a Fetch save that has started.
- An aborted request does not append unless its response was already committed.
- Concurrent saves can overlap.
- Share one recorder per cassette and do not mutate it during use.

For Fetch and native Python, capture or save failure does not change a completed upstream reply.

- The caller still gets all live bytes, even past the capture cap.
- An over-limit body, invalid UTF-8, or invalid JSON is not appended or saved.
- If the save callback fails, it has already received the in-memory append.
- The built-in atomic file writers preserve the previous file on failure.
- Do not reuse the failed recording as a seed.

Both recorders report the first capture or save failure as `InfrastructureError`.

- Detection blocks later requests before upstream access.
- Fetch `close()` stops accepting requests, cancels recorder-owned request-body preflight and unfinished capture branches, and discards recordings waiting for upstream headers.
- It reports incomplete recordings with a bounded request description, without the query.
- It waits for pending saves, not for the network.
- In native Python, wait for all requests before closing the client.
- Shutdown closes the inner transport and reports failures already known; it does not wait for saves in other requests.
- The native recorders retain bounded text, not the original exception, response, or traceback.
- Live reads keep genuine upstream errors unchanged.

Live Fetch replies keep the native response and stream behavior.

- A request-signal abort cancels capture, including when a caller listener suppresses the event and `AbortSignal.any` can observe the native signal.
- Cancelling only the live body can wait for its capture branch to finish; calling `record.close()` releases that branch.
- Capture can still reach EOF after the caller stops reading, for example at `[DONE]` without aborting.
- Use the upstream transport's cancellation and timeouts.
- Await `record.close()` after receiving the last reply and reading it through EOF or otherwise confirming that capture finished.
- `fixtures/replay/stream-close.json` pins trailers and early-cancel behavior.

Native Python returns an eligible response buffered when capture succeeds.

- It keeps the live headers and decoded bytes; raw iteration on the resulting cache raises `StreamConsumed`.
- The first invalid UTF-8 chunk or byte-cap violation stops capture of JSON and streams.
- On a failure before EOF, the recorder drops its capture buffer and returns the native response with the wire bytes already read followed by the rest of the upstream stream.
- Read or close it normally.
- Replay still streams.
- Custom upstream transports must honor read timeouts and async cancellation.

Python stores live status numbers and selected stdlib header values as exact built-in `int` and `str`, including when the upstream uses enum members. This does not change the live reply or relax the plain JSON input rule.

The native recorder owns cleanup for responses it buffers and for inner transport shutdown.

- Responses handed back unread or after an incomplete capture keep live stream cleanup.
- The caller receives live cleanup errors separately from retained capture errors.
- A recorder-owned response-close failure becomes a bounded note when a read or capture failure came first.
- If both the wire iterator and stream close fail after handoff, a control-flow exception takes precedence and the other failure becomes a bounded note.
- Shutdown calls the inner transport directly in the caller's task or thread.
- An exception that interrupts shutdown does not replace a control-flow exception already unwinding an HTTPX context.
- SDK wrappers that call explicit close do not forward the unwinding exception.
- Cancellation of an asyncio save propagates unchanged and leaves a bounded failure diagnostic for subsequent attempts.

Native recorder contexts delegate entry and exit to the matching inner transport context. Exit forwards the active exception to the inner context. Explicit close calls the inner transport's `close()` or `aclose()` directly.

For ordinary native Python shutdown failures, the first retained diagnostic stays primary. Only the first additional shutdown failure becomes a bounded note.

The stdlib model client does not retry the capture or save errors of [`recording_http`](#responses).

Replay validation errors for options, cassettes, file paths, credentials, and request bodies are misuse `TypeError`s. Each error message starts with the name of the function that the caller used, such as `replay_http`, `cassette_async_transport` or `cassetteFetch`. Unknown options (including Python keywords) name the option, not its value. Eval cores report `error` / `misuse`, not quality failure. Exceptions from supplied upstream calls are not reclassified.

## Shared fixtures

`fixtures/replay/setup.json` pins the file-backed modes, missing-file behavior and replay advice for helpers with and without a mode.

`fixtures/replay/redact-body.json` pins `redactBody` / `redact_body`: the stored request, the replies that match or miss after redaction, invalid paths, and JSON bodies that are kept as text. Tests also check that the upstream receives the original body.

`fixtures/replay/binary-requests.json` pins the digest, the text/JSON boundary, exact-byte misses and refusal of invalid or ambiguous saved keys.

`fixtures/replay/manifest.json` lists accepted and rejected files, exact reader exception classes, and request/response byte checks.

- Both package test suites read it.
- `typescript.json` is written through `recordingFetch` and `writeCassette`; Python replays its JSON and stream bytes.
- `python.json` is written through `recording_transport` and `write_cassette`; TypeScript reads and replays it.
- Tests regenerate these cassettes in temporary files and compare their bytes with the committed files.
- No fixture calls a network or a model.

`fixtures/replay/capture-failure.json` compares complete live bytes, capture and save counts, and deferred failure reporting in Fetch and both native Python integrations.

`fixtures/replay/head-reply.json` holds a JSON and a stream body that every recorder must not record when the reply answers HEAD.

`fixtures/replay/seeded-append.json` describes two in-memory alias cases: entries that share a response list, and a request body that references another entry. Both languages construct the aliases in memory and test replay after saving and reopening.

`fixtures/replay/plain-inputs.json` names in-memory shapes that both languages refuse at wrapper creation.
