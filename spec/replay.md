# HTTP record and replay

`@trialkit/replay` and `trialkit.replay` share cassette files. The app supplies a fetch function, an httpx2/httpx transport, or the stdlib model-client byte transport. Neither package patches globals, reads environment variables, or sends a replay to the network.

Python's `trialkit.replay.httpx2` and `trialkit.replay.httpx` submodules each export `recording_transport` and `replay_transport`, using one shared implementation with the named technology's native sync and async bases. The root imports neither HTTPX module. Each integration is an optional extra; neither SDK is a package requirement.

## Files and validation

A file is UTF-8 JSON with this envelope:

```json
{ "version": 1, "entries": [] }
```

The in-memory cassette is the `entries` array. A reader allows one leading U+FEFF byte order mark. It rejects malformed JSON, a missing or unsupported version, invalid entries, and duplicate equivalent requests. A writer validates first, creates parent directories, writes a unique temporary file beside the target, and atomically replaces the target. It uses two-space indentation, LF, and one final newline. Validation or a failed write leaves the previous file intact. Failed temporary-file cleanup reports the temporary path and retains the original error as its cause.

A missing file and invalid JSON are file-read errors. Invalid versions and cassette fields raise `TypeError`. The shared fixture manifest names the exact exception class in each language; filesystem errors retain their native class where applicable. Unknown cassette fields are permitted and preserved when writing. They do not enter request matching.

## Entries

Each entry has `request` and a non-empty `responses` array. A request has:

- `method`: a non-empty HTTP method string, compared in uppercase.
- `url`: an absolute URL. Matching removes user information and the fragment, lowercases the host, removes default ports, and sorts query parameters by name in UTF-16 order. Repeated values retain their order. The scheme, host, non-default port, path, and non-redacted query values count.
- Optional `headers`: an object of string values. Names compare in lowercase; two names that differ only in case are invalid.
- Optional `body`: a JSON value, including `null`; or optional `text`: a string. A request cannot have both. No body matches only no body.

JSON request bodies use core's canonical JSON: object-key order and whitespace do not matter. Text bodies match exactly. An empty byte body means no body. A JSON body with lone surrogates, non-finite numbers, or more than 500 levels is matched as text instead. Request bytes must be UTF-8; a BOM remains part of the text. Multipart and unbuffered request streams are refused before upstream access. TypeScript also refuses `FormData`, `Blob`, and non-text fetch bodies. Python accepts httpx2's and httpx's buffered string, JSON, form, and UTF-8 byte bodies.

Recorded host names use ASCII, including punycode for internationalized domains. TypeScript, httpx2 and httpx encode `faß.de` as `xn--fa-hia.de`, not `fass.de`. The Python stdlib `recording_http` and `replay_http` adapters refuse a non-ASCII request host with a misuse `TypeError` that tells the caller to pass its punycode form. They do not apply Python's IDNA 2003 codec. `fixtures/replay/hosts.json` pins the Unicode and punycode calls in both languages.

A response has an integer `status` from 200 through 299, except 204 and 205, and exactly one of:

- `body`: a parsed JSON value, including `null`. Replay serializes it with `content-type: application/json`.
- `headers`: an object of string values, and `chunks`: an array of UTF-8 text chunks, which can be empty. Replay retains these headers and chunks, without timing delays.

The recorder stores only successful JSON responses without a non-null `error` member, and successful SSE, NDJSON, or JSON-sequence streams. JSON media types are `application/json` and types ending in `+json`. Stream media types are `text/event-stream`, `application/x-ndjson`, `application/ndjson`, and `application/json-seq`. Media-type comparison ignores case and parameters. A recorded stream keeps only `content-type`. The caller receives the original live response bytes and headers. Other responses pass through unread, without a recording. In particular, an httpx2 or httpx `client.stream()` call for `text/plain` does not consume any bytes until the caller reads them.

JSON numbers follow ECMAScript double semantics. Numeric spelling and whitespace can change on replay; large integers round, `-0` becomes `0`, and overflow such as `1e400` is written as `null`. Stream bytes are preserved after strict incremental UTF-8 decoding and re-encoding, including a BOM and characters split across byte chunks.

## Matching options and credentials

`matchHeaders` / `match_headers` defaults to no names. Only the named request headers are stored and matched. Names must be HTTP header tokens, compare in lowercase, and are deduplicated. Use the same names for recording and replay.

`redactQuery` / `redact_query` defaults to no names. It replaces every named query value with `REDACTED` before storage and matching. Names compare in lowercase with `_` and `-` removed. A name must be a string that is non-empty after that normalization. Use the same names for recording and replay.

A header or query name can hold a credential if its normalized name contains `authorization`, `cookie`, `key`, `password`, `secret`, `signature`, or `token`, or equals `auth` or `sig`. `matchHeaders` refuses these names at creation. A request with such a query name is refused before upstream access unless `redactQuery` names it. Error messages name the parameter, not its value. Credentials in unmatched headers are not stored. Bodies are not redacted; inspect cassette diffs before committing.

## Calls, modes, and errors

Each wrapper owns independent response counters. Replay serves each request's recorded responses once each, in order. A missing request and a request whose responses are used up return 404 JSON `{ "error": { "message": "..." } }`. The message distinguishes the two conditions, gives recording advice, and appends `hint` when provided. `hint` defaults to none and must be non-empty text.

A 404 thrown by an SDK or by either HTTPX module's `Response.raise_for_status()` is infrastructure under [errors.md](errors.md), not a quality failure. A trial ends in `error`. A plain fetch/HTTPX caller must check the status or raise it. No replay repeats the last answer or silently records a miss. TypeScript rejects a pre-aborted signal; Python propagates cancellation through its async transport.

Recording `mode` defaults to `record`, which always calls the supplied upstream. `auto` first consumes saved responses, then calls upstream and appends each further recordable response. A new upstream call counts as used immediately, so a repeat in the same run does not replay its first response. Concurrent identical misses each call upstream; responses append in arrival/completion order.

`save` defaults to none. It receives the changed in-memory cassette after each appended response. JSON waits for save before returning; a stream waits at its final read. TypeScript save exceptions propagate. Async Python calls can await an async save; sync calls require a sync save. Concurrent saves can overlap. A caller supplies one wrapper per cassette and does not mutate the cassette while it is in use.

The Python native recorder fails closed after a save failure. It raises a non-retryable `InfrastructureError` with the original exception as its cause. Every later transport attempt through that recorder raises the same error before matching, upstream access, or save. An SDK can retry or wrap the error, but those retries cannot repeat the paid call. Create a new recorder only after fixing the save failure.

Cancellation during an async save also leaves the response unsaved. The recorder retains an `InfrastructureError` with that `CancelledError` as its cause, then re-raises the cancellation. Later attempts raise the retained infrastructure error without upstream access or another save.

The stdlib recorder also wraps a save exception as `InfrastructureError`, with its cause. The trialkit model client propagates that error without repeating the upstream request. It can still retry a connection error from the supplied upstream transport.

TypeScript records a cloned body; Python records the caller's body and drains it when the caller closes early. Closing or cancelling after an SDK's `[DONE]` marker must still capture trailing upstream bytes. The caller sees only the bytes it read. A recording contains the full response or nothing: an upstream, decoding, abort, or limit error discards the response.

Every streamed response has a fixed **16 MiB (16,777,216-byte) raw-response cap**, including bytes the caller read and bytes the recorder drained. Early-close draining has a fixed **30-second cap**, shortened by the request's timeout or abort. Python uses the request's HTTPX read timeout when it is shorter; real synchronous upstream transports must honor that read timeout. A limit error is infrastructure, names the cap that was hit, and says the cassette was not saved and must be re-recorded. Close/cancel waits for a complete recording and its save, or surfaces the failure. Failed streams never save partial bytes. `fixtures/replay/stream-close.json` pins the caps and the `[DONE]`-with-trailing-bytes case in both languages.

After a failed async drain, Python closes the upstream first, then cancels the pending read and waits at most a further 0.25 seconds. The drain deadline bounds close for upstream transports that honor cancellation. Python cannot kill a task that ignores cancellation. Such a transport can keep its own task alive after close returns; the recorder does not await it past the bounded grace. This does not bound event-loop shutdown. A late read cannot save a partial response.

Python also exposes `recording_http` and `replay_http` for the stdlib-only `trialkit.judge.http.HttpTransport` protocol. They use the same cassette validator, request keys, response counters, modes, and credential rules as the httpx2/httpx adapters. The protocol transfers complete response bytes rather than streams; an SSE or NDJSON response becomes one text chunk. The optional `trialkit-replay[judge]` extra supplies that protocol. Model clients retain their status errors, retries, deadlines and error-body parsing; see [model-clients.md](model-clients.md#app-owned-http-transports).


## Shared fixtures

`fixtures/replay/manifest.json` lists accepted and rejected files, exact reader exception classes, and request/response byte checks. Both package test suites read it. `typescript.json` is written through `recordingFetch` and `writeCassette`; Python replays its JSON and stream bytes. `python.json` is written through `recording_transport` and `write_cassette`; TypeScript reads and replays it. Tests regenerate these cassettes in temporary files and compare their bytes with the committed files. No fixture calls a network or a model.
