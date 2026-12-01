# HTTP record and replay

`@trialkit/replay` and `trialkit.replay` share cassette files. The app supplies a fetch function, an httpx2/httpx transport, or the stdlib model-client byte transport. Neither package patches globals, reads environment variables, or sends a replay to the network.

Python's `trialkit.replay.httpx2` and `trialkit.replay.httpx` submodules each export `recording_transport` and `replay_transport`, using one shared implementation with the named technology's native sync and async bases. The root imports neither HTTPX module. Each integration is an optional extra; neither SDK is a package requirement.

## Files and validation

A file is UTF-8 JSON with this envelope:

```json
{ "version": 1, "entries": [] }
```

The in-memory cassette is the `entries` array. A reader allows one leading U+FEFF byte order mark. It rejects malformed JSON, a missing or unsupported version, invalid entries, and duplicate equivalent requests. A writer validates first, creates parent directories, writes a unique temporary file beside the target, and atomically replaces the target. It uses two-space indentation, LF, and one final newline. The TypeScript writer parses the exact JSON text it will write and compares it structurally with the cassette, allowing documented number normalization but rejecting omitted or changed data from serialization hooks. Validation or a failed write leaves the previous file intact. Failed temporary-file cleanup reports the temporary path and retains the original error as its cause.

A missing file and invalid JSON are file-read errors. Invalid versions, cassette fields, file paths, and changed serialization raise misuse `TypeError`s, so public eval cores record `error` / `misuse` with no quality failure. The shared fixture manifest names the exact exception class in each language; filesystem errors retain their native class where applicable. Unknown cassette fields are permitted and preserved when writing. They do not enter request matching.

Cassettes passed to a recorder or replayer must be plain JSON data: ordinary arrays and objects (exact `list` and `dict` in Python), strings, finite numbers, booleans, and `null`. Subclasses, getters, serialization hooks, sparse arrays, and cycles raise misuse `TypeError`s at creation, before any upstream or save call. Each wrapper uses a deep copy, with separate copies of repeated references.

The TypeScript file writer uses the reader's envelope and response validation on its exact parsed output, then compares it with a pre-hook snapshot. Hooks cannot hide a missing response body by mutating the in-memory cassette, or replace response values during serialization.

## Entries

Each entry has `request` and a non-empty `responses` array. A request has:

- `method`: a non-empty HTTP method string, compared in uppercase.
- `url`: an absolute URL. Matching removes user information and the fragment, lowercases the host, removes default ports, and sorts query parameters by name in UTF-16 order. Repeated values retain their order. The scheme, host, non-default port (including explicit `0`), path, and non-redacted query values count. `fixtures/replay/urls.json` pins equivalent and distinct URLs.
- Optional `headers`: an object of string values. Names compare in lowercase; two names that differ only in case are invalid.
- Optional `body`: a JSON value, including `null`; or optional `text`: a string. A request cannot have both. No body matches only no body.

HTTP(S) URL keys follow WHATWG spelling for percent-decoded hosts, backslashes in the authority/path, and numeric IPv4 forms (`127.1`, hexadecimal, octal, and one-component addresses). Backslashes in queries remain query data; percent-encoded path backslashes remain distinct from path separators. Invalid numeric hosts are refused before upstream access. The shared URL fixture pins canonical spellings and non-equivalent pairs.

Before the first release, Python's HTTP(S) cassette keys changed for literal backslashes in the authority or path. Backslashes now act as `/` separators, as WHATWG requires. Older Python recordings stored a path backslash as `%5C`; those keys do not match the new slash key. Re-record affected requests. A URL that already spells a path backslash as `%5C` remains distinct; query backslashes do not change.

JSON request bodies use core's canonical JSON: object-key order and whitespace do not matter. Text bodies match exactly. An empty byte body means no body. A JSON body with lone surrogates, non-finite numbers, or more than 500 levels is matched as text instead. Request bytes must be UTF-8; a BOM remains part of the text. Effective multipart headers are refused before reading any body or accessing upstream. TypeScript refuses `FormData`, `Blob`, streams, iterables, and non-text bodies passed directly in `init.body`. Python refuses unbuffered request streams and accepts httpx2's and httpx's buffered string, JSON, form, and UTF-8 byte bodies.

The canonical request-key limit counts only containers in the body. The key and cassette envelopes do not consume body levels. Exactly 499 and 500 nested containers use canonical JSON and match across whitespace; 501 uses exact text. `fixtures/replay/request-depths.json` pins recording, file round trips, and selection at these boundaries.

A native TypeScript `Request` does not expose its original body type. TypeScript therefore supports it by reading a clone, including when its original source was a stream. This preflight has a fixed 16 MiB raw-request cap and 30-second deadline, shortened by the effective request abort signal. Aborted or over-limit preflight fails before matching or upstream access. Use a buffered text or UTF-8 byte `init.body` to avoid clone buffering. The forwarded original body stays unread.

TypeScript snapshots the unredacted URL, effective Fetch init fields (including inherited and accessor-backed members), headers, URLSearchParams, and byte bodies at invocation. It reads each init property once, capturing known Fetch fields before copying other enumerable own extensions; extensions cannot overwrite captured Fetch fields and do not enter the key. Other getter side effects are not supported. An explicit null signal disables the source Request's signal, while an omitted signal inherits it. Matching and upstream forwarding use that same snapshot. Redaction changes only the stored key. The original opaque Request body remains unread.

Selected Fetch headers include the effective `content-type`: a string body defaults to `text/plain;charset=UTF-8`, and URLSearchParams defaults to `application/x-www-form-urlencoded;charset=UTF-8`. An explicit header wins. Byte bodies have no inferred type. Equivalent native Request and URL/init forms match.

Replay-generated option, cassette, credential, and request-body validation errors retain TypeError and carry core's misuse classification. Through a public eval core they produce `error` / `misuse` and no quality failure. Exceptions from the caller's upstream are not reclassified.

JSON recording strictly decodes UTF-8. Invalid response encoding passes through unchanged without appending or saving. File readers refuse invalid UTF-8 as a file-read error naming the path. One leading file BOM and a correctly encoded U+FFFD remain accepted. `fixtures/replay/utf8.json` pins these bytes at both boundaries.

TypeScript observes the effective signal while a call waits in its normalization queue and after asynchronous preflight. Each queue slot commits once: cancellation before delivery rejects promptly without consuming a saved reply or starting upstream; cancellation after that commit does not reject the saved hit. Removing its caller wait does not reorder later queue slots.

Malformed URL diagnostics name the request or cassette field and the failed rule: `must be an absolute URL`, `has an invalid host`, or `has an invalid port`. They never echo the raw URL, query, or user information, even when parsing fails before redaction. `invalidReasons` in `fixtures/replay/urls.json` pins the reasons in both languages.

TypeScript uses stack-independent JSON handling for cassette copies, replayed responses, and file writing. It preserves ECMAScript scalar spelling and two-space file formatting. Reader-accepted deep responses do not depend on the JavaScript stack size.

Wrappers use the copied cassette for matching and appending. The public recording cassette remains the append target for new replies.

IPv6 keys use WHATWG's compressed lowercase hexadecimal spelling, including IPv4-mapped addresses. Equivalent expanded and compressed inputs share a request and cannot occupy duplicate entries. Non-default ports remain distinct; `fixtures/replay/urls.json` pins these pairs.

Python native stream `close()` and `aclose()` wrap upstream `Exception` failures as `InfrastructureError`, with the close exception as the cause. Cancellation, `KeyboardInterrupt`, and `SystemExit` propagate unchanged. A note always names any stored iteration error's type and message. Python's `__context__` contains that earlier error only when it is still active; the note remains available after the caller has handled it.

Stream header values represent octets with the same U+0000–U+00FF code point (Latin-1), not UTF-8 decoding. Python captures native raw headers and reconstructs HTTPX headers from bytes. Fetch's byte-string headers use the same representation. `fixtures/replay/header-octets.json` pins a non-ASCII content-type parameter.

The portable stream recording cap measures decoded response bytes, before UTF-8 text decoding. Capture checks it incrementally. Python also bounds raw transport reads separately, at 16 MiB, when those bytes remain available. Already buffered content and Fetch expose decoded bytes only. Content encoding never permits a larger stored recording.

`fixtures/replay/decoded-limit.json` tests gzip streams below, at, and above a reduced recording cap in both languages. `fixtures/replay/stream-close.json` pins the production decoded and raw bounds.

Fetch live stream wrappers retain the upstream response's exposed `url`, `type`, and `redirected` metadata, including through clone(). Replay has no original URL or redirect history.

Recorded host names use ASCII, including punycode for internationalized domains. Python refuses any request or cassette host that is non-ASCII after percent-decoding, whether the Unicode was raw or escaped. This includes `café.fr` and `faß.de`. It raises a misuse `TypeError` before matching or upstream access; cassette reads refuse these hosts too. The error names only the host, never the URL, path, or query, and tells the caller to use a valid WHATWG punycode or plain ASCII host. No IDNA conversion occurs in the key path: the stdlib IDNA 2003 codec cannot match WHATWG Unicode normalization and validation. Replay adds no Unicode URL parsing dependency.

TypeScript keeps WHATWG behavior. Its keys include `xn--caf-dma.fr` for raw or escaped `café.fr`, `xn--fa-hia.de` for raw or escaped `faß.de` (not `fass.de`), and `xn--ab-y8l.test` for raw or escaped `aᎠb.test`. A leading combining mark, such as `%CC%81a.test`, has no valid WHATWG key. In `fixtures/replay/urls.json`, `cases` pins portable ASCII and punycode keys. Python refuses every `nonAsciiHosts` input; its `canonical` value pins the TypeScript key, or is `null` when TypeScript also refuses the URL.

httpx2 and httpx encode raw Unicode hosts before the replay transport receives a request, so those already-ASCII punycode hosts remain accepted. The Python stdlib `recording_http` and `replay_http` adapters receive raw hosts and refuse non-ASCII ones with the same host-only misuse `TypeError`. Use ASCII or punycode host spellings for portable calls. `fixtures/replay/hosts.json` pins these adapter rules.

A response has an integer `status` from 200 through 299, except 204 and 205, and exactly one of:

- `body`: a parsed JSON value, including `null`. Functions, symbols, undefined members, unsupported objects, and cycles are invalid. Validation rejects them before a file replacement. Replay serializes the body with `content-type: application/json`.
- `headers`: an object of string values, and `chunks`: an array of UTF-8 text chunks, which can be empty. Replay retains these headers and chunks, without timing delays.

The recorder stores only successful JSON responses without a non-null `error` member, and successful SSE, NDJSON, or JSON-sequence streams. JSON media types are `application/json` and types ending in `+json`. Stream media types are `text/event-stream`, `application/x-ndjson`, `application/ndjson`, and `application/json-seq`. Media-type comparison ignores case and parameters. A recorded stream keeps only `content-type`. The caller receives the original live response bytes and headers. Other responses pass through unread, without a recording. In particular, an httpx2 or httpx `client.stream()` call for `text/plain` does not consume any bytes until the caller reads them.

If a Python native recorder's eager JSON read fails or is cancelled, it closes the upstream response before propagating the original error. A cleanup failure is reported as a note on that error. It appends and saves nothing.

If inner HTTPX middleware already buffered a stream, the recorder captures its cached decoded bytes without reading the exhausted raw stream or decoding content twice. It retains live headers and bytes. The same stream save boundary applies: bytes remain available before a save failure rejects EOF or close.

JSON numbers follow ECMAScript double semantics. Numeric spelling and whitespace can change on replay; large integers round and `-0` becomes `0`. When reading a cassette or capturing a live response, numeric overflow outside a request key, such as `1e400`, becomes `null`. Stream bytes are preserved after strict incremental UTF-8 decoding and re-encoding, including a BOM and characters split across byte chunks.

The 500-level limit applies to request-key bodies only, not response JSON or the cassette envelope. A reader-accepted response can be replayed, recorded, and rewritten at the same depth. `fixtures/replay/response-depths.json` specifies nested-array response levels and SHA-256 hashes of the exact rewritten file bytes, including levels beyond Python's parser recursion limit.

## Matching options and credentials

`matchHeaders` / `match_headers` defaults to no names. Only the named request headers are stored and matched. Names must be HTTP header tokens, compare in lowercase, and are deduplicated. Use the same names for recording and replay. Selected values map raw octets to Latin-1 code points and combine repeated values with `, ` in order; ignored headers cannot affect their decoding. Native Python selects raw header names before decoding values; only `content-type` is also inspected for multipart refusal. `fixtures/replay/request-header-octets.json` pins distinct octets and repeated values across native, stdlib, and Fetch adapters.

`redactQuery` / `redact_query` defaults to no names. It replaces every named query value with `REDACTED` before storage and matching. Names compare in lowercase with `_` and `-` removed. A name must be a string that is non-empty after that normalization. Use the same names for recording and replay.

A header or query name can hold a credential if its normalized name contains `authorization`, `cookie`, `key`, `password`, `secret`, `signature`, or `token`, or equals `auth` or `sig`. `matchHeaders` refuses these names at creation. A request with such a query name is refused before upstream access unless `redactQuery` names it. Error messages name the parameter, not its value. Credentials in unmatched headers are not stored. Bodies are not redacted; inspect cassette diffs before committing.

## Calls, modes, and errors

Each wrapper owns independent response counters. Replay serves each request's recorded responses once each, in order. TypeScript reserves responses in invocation order, including mixed `Request` and URL/init calls. Only calls with the same uppercased method and normalized, query-redacted URL share a normalization/reservation queue. A stalled request body does not block other methods or targets. Subsequent upstream calls and saves are not serialized. A missing request and a request whose responses are used up return 404 JSON `{ "error": { "message": "..." } }`. The message distinguishes the two conditions, gives recording advice, and appends `hint` when provided. `hint` defaults to none and must be non-empty text.

A 404 thrown by an SDK or by either HTTPX module's `Response.raise_for_status()` is infrastructure under [errors.md](errors.md), not a quality failure. A trial ends in `error`. A plain fetch/HTTPX caller must check the status or raise it. No replay repeats the last answer or silently records a miss. TypeScript rejects a pre-aborted signal; Python propagates cancellation through its async transport.

Recording `mode` defaults to `record`, which always calls the supplied upstream. `auto` first consumes saved responses, then calls upstream and appends each further recordable response. A new upstream call counts as used immediately, so a repeat in the same run does not replay its first response. Concurrent identical misses each call upstream; responses append in arrival/completion order.

`save` defaults to none. It receives the changed in-memory cassette after each appended response. JSON waits for save before returning; a stream waits at its final read. After successful stream capture, a save failure does not discard unread live bytes: the caller receives them before EOF rejects. Cancel also rejects with that save failure. Capture, decoding, upstream, and limit failures can abort the stream immediately. Async Python calls can await an async save; sync calls require a sync save. Concurrent saves can overlap. A caller supplies one wrapper per cassette and does not mutate the cassette while it is in use.

The first append to a seeded request replaces that entry and its response list. The outer cassette stays the same. Read updated entries from that cassette, not from a previously held entry reference.

Python's `cassette_saver(path)` returns a synchronous file-save callback with an instance-owned lock. Share that callback for one destination. It takes each snapshot after acquiring the lock and holds it through atomic replacement, so an older overlapping save cannot replace a newer snapshot. Arbitrary callbacks still can overlap.

The TypeScript and Python native recorders fail closed after a save failure. They raise an infrastructure error with the original exception as its cause. Every later attempt through that recorder raises the same error before matching, upstream access, or save. An SDK can retry or wrap the error, but those retries cannot repeat the paid call. Create a new recorder only after fixing the save failure.

Cancellation during an async save also leaves the response unsaved. The recorder retains an `InfrastructureError` with that `CancelledError` as its cause, then re-raises the cancellation. Later attempts raise the retained infrastructure error without upstream access or another save.

The stdlib recorder also wraps a save exception as `InfrastructureError`, with its cause. The trialkit model client propagates that error without repeating the upstream request. It can still retry a connection error from the supplied upstream transport.

TypeScript records a cloned body; Python records the caller's body and drains it when the caller closes early. Closing or cancelling after an SDK's `[DONE]` marker must still capture trailing upstream bytes. The caller sees only the bytes it read. A recording contains the full response or nothing: an upstream, decoding, abort, or limit error discards the response.

Every streamed response has a fixed **16 MiB (16,777,216-byte) decoded-response cap**, including bytes the caller read and bytes the recorder drained. Early-close draining has a fixed **30-second cap**, shortened by the request's timeout or abort. Python uses the request's HTTPX read timeout when it is shorter; real synchronous upstream transports must honor that read timeout. A limit error is infrastructure, names the cap that was hit, and says the cassette was not saved and must be re-recorded. Close/cancel waits for a complete recording and its save, or surfaces the failure. Failed streams never save partial bytes. `fixtures/replay/stream-close.json` pins the caps and the `[DONE]`-with-trailing-bytes case in both languages.

After a failed async drain, Python closes the upstream first, then cancels the pending read and waits at most a further 0.25 seconds. The drain deadline bounds close for upstream transports that honor cancellation. Python cannot kill a task that ignores cancellation. Such a transport can keep its own task alive after close returns; the recorder does not await it past the bounded grace. This does not bound event-loop shutdown. A late read cannot save a partial response.

Python also exposes `recording_http` and `replay_http` for the stdlib-only `trialkit.judge.http.HttpTransport` protocol. They use the same cassette validator, request keys, response counters, modes, and credential rules as the httpx2/httpx adapters. The protocol transfers complete response bytes rather than streams; an SSE or NDJSON response becomes one text chunk. The optional `trialkit-replay[judge]` extra supplies that protocol. Model clients retain their status errors, retries, deadlines and error-body parsing; see [model-clients.md](model-clients.md#app-owned-http-transports).


Unknown replay options are misuse TypeErrors in both languages, including Python keyword arguments. Errors name the keyword, never its value, and do not count as model quality failures.

Python publishes a new cassette entry together with its first response. A concurrent file save never sees a transient empty response array. The file saver keeps validation, snapshot serialization, and replacement under its save lock.

Invalid Python cassette file paths, including cassette_saver paths, raise misuse TypeErrors. The filesystem form must be a non-empty string. Byte-returning, empty, and invalid path objects are refused before file access; valid text path objects remain supported.

## Shared fixtures

`fixtures/replay/manifest.json` lists accepted and rejected files, exact reader exception classes, and request/response byte checks. Both package test suites read it. `typescript.json` is written through `recordingFetch` and `writeCassette`; Python replays its JSON and stream bytes. `python.json` is written through `recording_transport` and `write_cassette`; TypeScript reads and replays it. Tests regenerate these cassettes in temporary files and compare their bytes with the committed files. No fixture calls a network or a model.

`fixtures/replay/seeded-append.json` describes two in-memory alias cases: entries that share a response list, and a request body that references another entry. Both languages construct the aliases in memory and test replay after saving and reopening.

`fixtures/replay/plain-inputs.json` names in-memory shapes that both languages refuse at wrapper creation.
