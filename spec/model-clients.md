# Model clients

A model client sends messages to a provider and returns a finished answer.

- Provider errors and replies that are not answers are infrastructure errors, not quality failures.
- App-supplied SDKs own transport and retries for the TypeScript adapters that accept them.
- The OpenAI-compatible factory, Python text clients and both languages' decision, embedding and transcription HTTP clients own the HTTP policy below.

Evalmany does not know the key of an app-supplied SDK client or model port, so errors from those pass through as the SDK made them: redact them in the app.

Image metrics use the separate [vision port](image-metrics.md). They reuse the same reply and usage rules.

Embedding scorers use the separate app-owned port below. They do not send a text-generation request.

## HTTP base URLs

Use `baseURL` in TypeScript and `base_url` in Python. Give the complete API base URL, including any required version path. Evalmany removes surrounding whitespace and trailing slashes from validated HTTP base URLs and appends the endpoint path, not a version segment. SDK clients supplied by the app still own their URLs.

TypeScript uses the URL parser's normalized path, including resolved dot segments. Decision and OpenAI-compatible factories reject user info, queries and fragments in the base URL, including empty components.

| Factory (TypeScript / Python)              | Base URL if omitted            | Endpoint path                                                                               |
| ------------------------------------------ | ------------------------------ | ------------------------------------------------------------------------------------------- |
| `openaiCompatible` / `openai_compatible`   | Required                       | `/chat/completions` (text and vision), `/decisions`, `/embeddings`, `/audio/transcriptions` |
| `openaiEmbedding` / `openai_embedding`     | Required                       | `/embeddings`                                                                               |
| `openaiDecisions` / `openai_decisions`     | `https://api.openai.com/v1`    | `/decisions`                                                                                |
| `typesafeDecisions` / `typesafe_decisions` | `https://api.typesafe.ai/v1`   | `/systemone`                                                                                |
| Python `openai_model`                      | Required                       | `/chat/completions` or `/responses`                                                         |
| Python `anthropic_model`                   | `https://api.anthropic.com/v1` | `/messages`                                                                                 |

When the final HTTP response has status 404 and the normalized base URL path is empty or has only slashes, append: `Check the API base URL: your provider may require a version path such as /v1.` Resolve dot segments for this check. Keep any provider detail and replay advice. Do not quote the URL, change it or make another attempt for the hint.

Both languages run `fixtures/model-client-routes.json` against fake HTTP transports.

## One OpenAI-compatible endpoint

TypeScript exports `openaiCompatible(options)` from `@evalmany/judge/openai`. Python exports `openai_compatible(*, base_url, api_key, models, headers=None, request_timeout_ms=120_000, transport=None)` from `evalmany.judge`. Neither factory makes a request at creation, needs a provider SDK or reads the environment.

| TypeScript option  | Python option        | Default and meaning                                                                                                                                                                                                                                                                                                                               |
| ------------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseURL`          | `base_url`           | Required HTTP(S) URL with a host and no credentials, query or fragment, even when their values would be empty. TypeScript uses WHATWG `URL` and Python uses `urllib.parse.urlsplit` (including its port check). Parser acceptance can differ. Example: `https://api.openai.com/v1`.                                                               |
| `apiKey`           | `api_key`            | Required nonempty string of visible ASCII characters. Sent as `Authorization: Bearer <key>` on each request. Do not include the key in validation errors.                                                                                                                                                                                         |
| `models`           | `models`             | Required nonempty object (mapping in Python) of model ids. Only `text`, `decisions`, `vision`, `embedding` and `transcription` are allowed. A present id must be a nonblank string. Pass it unchanged, without trimming.                                                                                                                          |
| `headers`          | `headers`            | No extra headers. A record or mapping of string names and values, copied at creation. Names are HTTP field-name tokens; values contain only tabs or printable ASCII. Trim leading and trailing spaces and tabs from values. Names are case-insensitive. Spell each name once. Do not set `Authorization` or `Content-Type`; the client sets them. |
| `requestTimeoutMs` | `request_timeout_ms` | `120000`. One deadline per call, in milliseconds, finite and above 0 through 2147483647.                                                                                                                                                                                                                                                          |
| `fetch`            | `transport`          | Global `fetch` in TypeScript, `None` (urllib) in Python. See [HTTP transports](#app-owned-http-transports).                                                                                                                                                                                                                                       |

The factory accepts short keys, including placeholders used by local servers. [Diagnostic redaction](#diagnostic-redaction) does not scrub keys shorter than 8 characters.

The result is an object in TypeScript and a dictionary in Python.

- It contains only the keys for the supplied ids, not keys with empty values.
- TypeScript infers these keys from `models`.
- For example, `{ text: 'judge' }` returns a required `model` and no `vision`, `decisions` or `embedding` property.

| Model key       | Result key      | Port construction                                                                | Path under the API base |
| --------------- | --------------- | -------------------------------------------------------------------------------- | ----------------------- |
| `text`          | `model`         | `openaiModel` with the built-in HTTP Chat client, or `openai_model` in chat mode | `/chat/completions`     |
| `decisions`     | `decisions`     | `openaiDecisions` / `openai_decisions`                                           | `/decisions`            |
| `vision`        | `vision`        | The [vision Chat client](#vision-chat-completions) below                         | `/chat/completions`     |
| `embedding`     | `embedding`     | `openaiEmbedding` / `openai_embedding`                                           | `/embeddings`           |
| `transcription` | `transcription` | The [transcription client](#audio-model-ports) below                             | `/audio/transcriptions` |

- Text and vision use the text client id rule (`<server>:<model>`); decisions and embeddings retain `openai:<model>`.
- The built-in Chat client uses the same non-streaming HTTP deadlines, retry, error and cancellation rules as decisions.
- Embeddings retain their own limits, including the 8 MiB success body limit.

Invalid factory options fail at creation as misuse (`TypeError`), not as a quality failure.

- TypeScript accepts options from class instances as well as plain objects.
- The factory rejects unknown top-level options by name: own enumerable keys in TypeScript, and extra keyword arguments in Python.
- In Python this check runs before validating required options, so a misspelled required keyword reports `openai_compatible: <name> is not an option`.
- Report invalid connection options without exposing header values or credentials. All HTTP clients describe a rejected nonempty URL or URL object as `a redacted URL`.

For invalid `models`, the message starts with `openaiCompatible:` or `openai_compatible:`.

- The suffix is `models must be a nonempty object, got <value>` for an empty or non-object value, `unknown model option models.<key>, got <value>` for an unknown key, or `models.<key> must be a nonblank string, got <value>` for a bad id.
- Render values with `describeValue` / `describe_value`.
- Check known and present model keys before constructing ports.

The factory discards late replies from every port after caller cancellation, including when cancellation races with transport completion.

- TypeScript propagates the caller's original abort reason, even a `SyntaxError`.
- The standalone `openaiModel` adapter also checks after awaiting Chat or Responses.
- Python propagates `asyncio.CancelledError`.

### Vision Chat Completions

Vision accepts the [same text and image parts as the vision port](image-metrics.md#port-and-evidence).

- It rejects invalid parts as misuse before transport, with the part position in the error.
- It does not decode images, fetch remote images, resize images or add size limits.
- It leaves the request and its bytes unchanged.

Send a system message with string `content`, followed by one user message with an array of `content` parts, in the original order.

- A text part is `{ "type": "text", "text": "..." }`.
- Encode the exact image bytes as standard padded base64 and send `{ "type": "image_url", "image_url": { "url": "data:<media type>;base64,<base64>" } }`.
- Send the request's schema as Chat `response_format` with `strict: true`.
- Do not send a temperature, token limit or image detail option.
- Reuse Chat reply validation, including the reported model, structured JSON when the text parses, redacted provider diagnostics, and metered errors for rejected replies with usage.

Chat reply validation treats a provider `error` object at the top level or on the first choice as infrastructure, even with HTTP status 200 and partial text.

- A top-level error object takes precedence.
- Report `provider error` followed by the nonempty string `type`, then the nonempty string or finite numeric `code`, then `: <message>` for a nonempty string `message`.
- Omit missing fields.
- Retain reported usage on the error.
- Apply this in the shared Chat reader, for text as well as vision.

## Requests

The OpenAI client defaults to Chat Completions. `api: responses` selects Responses, requires `openai` 4.87.0 or later in TypeScript, and rejects `maxOutputTokensParam`. It always sends `store: false`. Chat sends the configured token-limit field, default `max_completion_tokens`.

| Port field        | Chat Completions                                                      | Responses                                                         | Anthropic Messages                                                                                                                                   |
| ----------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| messages          | `messages`                                                            | `input`                                                           | Leading system messages become `system`, joined by two newlines. A system message after another role is misuse. Remaining messages go in `messages`. |
| max output tokens | `max_completion_tokens` or `max_tokens`                               | `max_output_tokens`                                               | `max_tokens`, default 4096                                                                                                                           |
| JSON Schema       | `response_format` with `json_schema`, name, schema and `strict: true` | `text.format` with `json_schema`, name, schema and `strict: true` | `output_config.format` with `json_schema` and schema, without a name                                                                                 |
| temperature       | Sent only when given                                                  | Sent only when given                                              | Both adapters refuse a supplied value before transport; leave it unset.                                                                              |

The Anthropic TypeScript adapter accepts an app-owned SDK client. Its default id is `anthropic:<model>`; a caller can set an id for another route. Python sends `anthropic-version: 2026-10-21`. SDK 1.x uses that version too. It [rejects all sampling parameters](https://platform.claude.com/docs/en/api/migration-2026-10-21#sampling-parameters-are-removed), including `temperature: 0`, on every model. The TypeScript adapter also refuses temperature with SDK 0.x so both languages have one rule. A direct client call raises a misuse `TypeError` naming `temperature` and its value; a judge wraps it as an infrastructure error with the original cause.

Free text can contain a lone surrogate. Python escapes it after JSON serialization, as `JSON.stringify` does, so the request body remains valid UTF-8 without changing its decoded text.

A request deadline reports `InfrastructureError("<id>: no reply in <milliseconds> ms")`. Its cause is the last observed request or reply failure, including a reply that exceeds its size limit or is not JSON, or the timeout itself if no failure was observed. An HTTP response whose body was not read supplies its status and reason. In Python, a terminal HTTP exchange completed before the deadline keeps its reply or rejection even if the event loop resumes after the deadline. A final non-HTTP `OSError` becomes `InfrastructureError("<id>: <reason>")` with that error as cause. These errors remain infrastructure errors when a judge wraps them.

The default Python transport and `urllib_transport` reject a truncated HTTP success body, even when the bytes received form complete JSON. This includes a truncated chunk or an EOF before all bytes declared by `Content-Length` arrive. The protocol exception is the cause of a terminal infrastructure error. It is not retried: only the specified `OSError` rule enables connection retries.

## App-owned HTTP transports

Both languages have a byte-transport seam.

- TypeScript clients accept an app-owned SDK client or `fetch` function.
- Python's `openai_model`, `anthropic_model`, `openai_decisions`, `typesafe_decisions`, `openai_embedding` and `openai_compatible` accept `transport=None`.
- `None` keeps the existing urllib path.
- The standard urllib opener honors its normal system and environment proxy settings.
- Neither seam changes request construction or reply parsing.

Python defines the stdlib-only protocol in `evalmany.judge.http`.

- `HttpRequest` has `method`, absolute `url`, `headers`, buffered `body` bytes, and `timeout` in seconds (default 120).
- The request's repr hides headers and body.
- A synchronous `HttpTransport(request)` returns `HttpResponse(status, headers, body)`; its body is bytes.
- These clients do not stream.
- `urllib_transport` sends one such request without redirects, retries, or status exceptions.
- It can be wrapped by `evalmany.replay.recording_http`; `replay_http` needs no upstream.

The model client owns HTTP behavior for every transport.

- It maps non-success statuses to infrastructure errors with the same provider error type and bounded error-body read.
- It retries connection errors and HTTP 408, 409, 429, and 5xx twice unless `x-should-retry` overrides that rule, and honors `Retry-After` and `retry-after-ms`.
- One deadline covers attempts and delays; a timeout or cancellation discards late replies.
- A custom transport only moves bytes: it must not add retries or redirects.
- An exception it raises is infrastructure, including an ordinary `ValueError` or `TypeError`; cancellation and interrupts still pass through.
- Invalid or async transport options are rejected at creation.
- `urllib_transport` reads at most 65,537 bytes of a non-success response, then closes it.
- It returns the known status and headers with an empty body when the body is oversized or unreadable.
- The status and retry headers still determine whether to retry.

### Diagnostic redaction

HTTP clients that take a key scrub it from provider, transport and configured-URL diagnostics when the key is at least 8 characters long. Keys shorter than 8 characters are not scrubbed from diagnostics.

- Scrub the key in its raw, JSON-escaped and Python `repr` spellings before a diagnostic reaches a message, cause or recorded trial.
- An HTTP(S) URL loses its user information and its query values.
- The walk reads at most 100 links of an error's cause chain (`cause` in TypeScript, `__cause__` and `__context__` in Python). If a message among them holds the key or a URL secret, or more links follow, the chain is rebuilt from copies with redacted text, and links past the 100th are dropped. A copy of an `InfrastructureError` is one and keeps its message. Any other copy is a plain `Error` (TypeScript, with the original `name`) or `Exception` (Python) whose message starts with the class: `RangeError: <text>`, `builtins.ValueError: <text>`. A copy is never linked to the original through `cause`, `__cause__` or `__context__`. Other chains are left untouched.
- Chat and Responses `error` objects in a successful reply are redacted too. Successful replies and reported usage do not change otherwise.

### Deadlines and retries

Each Python attempt receives only the time remaining before that deadline, both as urllib's socket timeout and as `HttpRequest.timeout`. An attempt cannot reset the deadline, and no attempt starts after it.

Decision and embedding HTTP clients retain at most 64 KiB of a final HTTP error body.

- A complete 65,536-byte body can supply provider error detail; a larger or unreadable body supplies none, even when its first 65,536 bytes are valid JSON.
- To distinguish the boundary, TypeScript can read one additional stream chunk and Python one additional byte.
- If the body exceeds the cap, TypeScript cancels the stream and aborts the request; Python closes the response.
- The HTTP status still determines the error.

Decision HTTP clients accept `requestTimeoutMs` / `request_timeout_ms`, default 120000: a finite number above 0 and at most 2147483647 milliseconds.

- One deadline starts before the first attempt and covers every fetch, body read and retry delay.
- TypeScript starts cancellation of an intermediate reply body without waiting for it. A body cancellation rejection does not prevent a retry.
- Both languages retry connection errors and HTTP 408, 409, 429 and 5xx at most twice.
- `x-should-retry: false` prevents retry; `true` enables retry for another non-success status. The header value is case-insensitive.
- A positive finite `retry-after-ms`, or otherwise numeric or HTTP-date `Retry-After`, supplies the delay when it is at most 60 seconds.
- Otherwise use exponential delays of 0.5 and 1 second, each multiplied by `1 - 0.25 * random()`.
- A deadline reports `<id>: no reply in <milliseconds> ms`; cancellation stops attempts and delays, and late replies are ignored.
- No retry follows malformed JSON, invalid answers or an infrastructure error from the transport.

Zero, negative, blank and nonfinite `retry-after-ms` values do not select that header: fall through to `Retry-After` before exponential backoff. The shared HTTP fixture pins positive seconds alongside zero and negative millisecond hints.

`fixtures/decisions/http.json` pins status sequences, retry hints, delays, one stalled-call deadline and invalid envelope constants in both languages.

An `InfrastructureError` from an injected transport keeps its classification and redacted message and is not retried.

- The Python stdlib recorder uses it for save errors.
- The Fetch and native HTTPX recorders report capture and save errors on the next request or close instead of failing a completed HTTP reply.
- See [replay.md](replay.md#calls-modes-and-errors).

TypeScript retries only a current-realm `TypeError` with exact prototype `TypeError.prototype` and a recognized code on the error or its immediate cause: `ECONNRESET`, `ECONNREFUSED`, `ECONNABORTED`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, `EPIPE`, `EHOSTUNREACH`, `ENETUNREACH`, `UND_ERR_SOCKET`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT` or `UND_ERR_BODY_TIMEOUT`. A transparent proxy has the same observable type. If inspection throws, the error is terminal and retains the original thrown value as its cause.

Python retries a non-HTTP `OSError` from the byte transport, including `ConnectionError` and `ConnectionResetError`. It does not retry permanent local errors: certificate verification, permission denied or file not found, including when urllib wraps one in a `URLError`. Other thrown values are terminal and become infrastructure errors with the original cause. An explicitly marked infrastructure error is not retried, even with a connection failure as its cause.

An app-supplied TypeScript SDK owns these HTTP policies around its injected fetch.

- The OpenAI-compatible factory and the other SDK-free clients own them around their byte transports.
- A replay miss is 404 in both languages, so a replayed model or judge call ends in `error`, not `fail`.
- The cassette contract and shared byte fixtures are in [replay.md](replay.md).

## Replies

A client returns text only for a finished answer: Chat `stop`, Responses `completed`, Anthropic `end_turn` or `stop_sequence`, and AI SDK `stop`.

- A cut, refused, filtered, failed, unfinished or empty reply throws an infrastructure error named with the client id and the provider's reason when present.
- A refusal is an error even if text is also present.
- Responses diagnostics quote a nonempty string refusal; an empty or non-string refusal is reported as `refusal: "refused"`, as in Python.
- A non-success finish reason is an error even if text is present.
- HTTP errors retain the provider's reason after redaction; TypeScript SDK adapters let SDK errors propagate.

Chat reads the first choice's message text.

- Responses concatenates `output_text` parts of `message` output items, ignoring other items and parts, and rejects refusal parts.
- Anthropic concatenates text blocks and ignores thinking blocks.
- Whitespace-only text is not an answer.
- These clients require the reported model; the AI SDK adapter falls back to the requested model when the SDK has none.
- When JSON Schema was requested, Chat, Responses and Anthropic include `json` if the text is valid JSON.
- The AI SDK supplies its validated structured output when available.
- Otherwise the judge decides whether the text is a valid verdict.

Every successful HTTP envelope must be JSON. Bare `NaN`, `Infinity` and `-Infinity` are invalid even in unused fields; the client rejects the reply before reading the answer. Numbers decode as in ECMAScript: integers within ±2^53 stay exact and larger integers decode as doubles. A numeric overflow such as `1e400`, or an integer with thousands of digits, is valid JSON syntax and can decode to a non-finite number.

| Usage        | Chat                                         | Responses                                | Anthropic                                                                  |
| ------------ | -------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------- |
| input        | `prompt_tokens`                              | `input_tokens`                           | `input_tokens` + `cache_creation_input_tokens` + `cache_read_input_tokens` |
| cached input | `prompt_tokens_details.cached_tokens`        | `input_tokens_details.cached_tokens`     | `cache_read_input_tokens`                                                  |
| output       | `completion_tokens`                          | `output_tokens`                          | `output_tokens`                                                            |
| reasoning    | `completion_tokens_details.reasoning_tokens` | `output_tokens_details.reasoning_tokens` | not reported                                                               |

Built-in text adapters, including the Chat reader used by vision, keep token counts only when they are finite, non-negative whole numbers.

- They keep `cost` only when it is a finite, non-negative number; fractions are valid.
- They treat other wire values as absent, including a token count that overflowed during decoding.
- A missing usage field is absent, not zero.
- For Anthropic's input sum, missing or invalid input counts contribute zero when any input count is present; an overflowing sum is absent.
- Chat also preserves a reported `cost`.

[Decision HTTP clients](decisions.md#providers) reject invalid wire usage, including non-finite counts, even when the answer is valid.

Valid reported usage survives a rejected text envelope, including refusals and unfinished replies.

- The adapter carries it on the infrastructure error; the judge charges it once to that scorer before propagating the error.
- Missing usage remains unknown.
- A cancelled scoring judge starts no more model calls and gives no score from a late reply. It records valid usage reported by such a reply if the trial can still record usage.
- `fixtures/text-refusals.json` pins metered refusals and both judge boundaries test an unmetered control.
- A judge also charges valid usage from a model reply object with invalid text or an invalid model id. If the envelope and usage are both invalid, report the envelope error. A judge does not read the payload JSON of an invalid envelope.
- `fixtures/text-envelope-usage.json` pins the usage and error of rejected model reply objects in both languages.

For scoring judges and case generation, the following rules apply to the usage returned by the model port, not to the provider wire fields:

- An omitted or null value (`None` in Python) means no usage was reported.
- Otherwise supply `TokenUsage` with at least one count or cost, including an explicit zero.
- Each supplied value must be finite and non-negative, and input plus output must be finite.
- An invalid report is infrastructure: it produces no score or draft and adds no usage.
- Errors from evidence pickers and from accumulating valid usage still follow [the error rules](errors.md).
- Python requires a `TokenUsage` instance.
- TypeScript requires a plain record, not a `Map` or other container.
- If flat `cachedInputTokens` or `reasoningTokens` is absent, read `inputTokenDetails.cacheReadTokens` or `outputTokenDetails.reasoningTokens`, respectively.
- Flat zero takes precedence.
- Provider count fields such as `prompt_tokens` and `completion_tokens` are invalid, even when `cost` is present.
- Empty usage and usage with only metadata such as `totalTokens` or `raw` are invalid.

Case generation returns a flat copy of checked usage: missing fields stay omitted (`None` in Python), and reported zero and fractions stay as given. Trial totals round counts and use zero for missing input or output. Built-in adapters still apply their own wire rules before exposing port usage.

In Python, reading usage follows the model call's exception rules. Cancellation, `GeneratorExit`, `KeyboardInterrupt` and `SystemExit` propagate unchanged; any other exception while reading usage is infrastructure.

## Embeddings

`@evalmany/judge/embedding` and `evalmany.judge.embedding` define `EmbeddingClient`: an `id` and an async `embed(texts, signal?)` in TypeScript or `embed(texts)` in Python.

- `EmbeddingReply` returns vectors in input order and optional checked port `usage`.
- TypeScript forwards the trial's `AbortSignal`; Python propagates task cancellation.
- The scorer discards a reply that arrives after cancellation.

`openaiEmbedding` / `openai_embedding` takes an explicit ASCII HTTP(S) `baseURL` / `base_url` (including any API version path), a nonblank `model`, and an `apiKey` / `api_key` of visible ASCII characters.

- It posts to `<base URL>/embeddings` with a bearer key and `{model, input: texts, encoding_format: "float"}`.
- The URL cannot contain credentials, a query or a fragment.
- The client id is `openai:<model>`.
- Evalmany does not load credentials or model settings from the environment.
- `fetch` / `transport` and `requestTimeoutMs` / `request_timeout_ms` follow the decision HTTP transport, deadline and retry rules above.
- Cancellation does not wait for an in-flight synchronous Python transport to return; its late result is discarded.

A batch contains 1 to 256 nonempty strings totaling at most 65,536 UTF-16 units.

- An invalid batch is misuse.
- A successful HTTP body is UTF-8 JSON, at most 8 MiB.
- Its `data` array must have exactly one entry per input, with distinct integer `index` values covering the input positions.
- Reorder by `index`.
- The vectors must have equal dimensions from 1 to 8,192, at most 262,144 coordinates in total, and only finite numbers.
- HTTP and reply errors are infrastructure.
- Wire usage retains valid `prompt_tokens` as input tokens, `prompt_tokens_details.cached_tokens` as cached input, and `cost`; it neither adds `total_tokens` nor assumes zero when usage is absent.
- Valid metered usage survives a rejected vector payload and is charged once at the scorer boundary.

On an oversized success body, TypeScript cancels the response stream, releases its reader without waiting for cancellation to finish, and aborts the request. The default Python transport reads at most one byte beyond the cap and closes the response.

`embeddingSimilarity` / `embedding_similarity` embeds the selected output and expected strings in one call. It returns their cosine clipped to `[0, 1]`, with negative cosine reported as zero; it rejects zero vectors or invalid dimensions as infrastructure. It scales each vector before computing the cosine to avoid overflow or underflow.

`threshold` is required from 0 through 1 inclusive, and a value at or above it passes.

- The scorer is uncalibrated: a useful threshold depends on the embedding model.
- `name` defaults to `embeddingSimilarity` and version is `1`.
- Optional synchronous `output` and `expected` pickers select strings from the task output and the case's expected value.
- Without pickers the scorer uses those values directly.
- Missing expected data, empty strings, other non-string results and an oversized pair are misuse; whitespace is not trimmed.
- Usage is counted in trial totals and against `tokenBudget` / `token_budget`.

The scorer snapshots and validates the app client's reply once. A throw while reading it produces a new infrastructure error that names the field and retains the original only as its cause. Python accepts only built-in `int` and `float` coordinates, never `bool` or a numeric subclass, and requires picker results to be built-in `str`.

A picker must return a string synchronously. A returned promise is misuse and is never observed; its rejection belongs to the app.

`fixtures/embeddings.json` pins the wire reply, usage, error classification and cosine in both languages with fake transports.

## Audio model ports

Use `TranscriptionClient` and `AudioEmbeddingClient` from `@evalmany/core` / `evalmany.core`. Each has a nonblank `id` and takes in-memory, single-speaker [`Pcm16`](audio.md#pcm16-and-wav) clips. `fromTranscriptionFunction` / `from_transcription_function` and `fromAudioEmbeddingFunction` / `from_audio_embedding_function` adapt an app's function to these ports. The function can be synchronous or asynchronous; Python runs a synchronous function in a worker thread. There is no bundled model or audio embedding HTTP adapter.

- `transcribe(clip, signal?)` in TypeScript, `transcribe(clip)` in Python, returns `TranscriptionReply` with a string `text`, optional `segments` of `SpeechSegment`, and optional `usage`. A blank string is a valid transcription that recognized no words, not a provider refusal.
- `embed(clips, signal?)` in TypeScript, `embed(clips)` in Python, returns `AudioEmbeddingReply` with `vectors` in input order and optional `usage`. The audio embedding port takes clips, not text. [Voice Consistency](audio.md#voice-consistency) validates the vectors against the same size limits as text embeddings and rejects zero vectors.
- `SpeechSegment` holds `startMs` and `endMs` (`start_ms`, `end_ms`) relative to the first frame of the clip. They are nonnegative, safe integer milliseconds. End is exclusive and greater than start. Starts are nondecreasing. Supply word or segment times, not both. Coalesce overlapping intervals before measuring their duration. An empty list means observed no speech. Omission means no timing report. Timing scorers require an array (list or tuple in Python) even for no speech. Reject intervals beyond the clip end, rounded up to a millisecond.
- The port rules for [reported usage](#replies) apply. Invalid replies, refusals and missing requested timings are infrastructure errors. TypeScript audio function adapters check the signal before calling the app and after it settles. They keep the original abort reason. Scorers do not dispatch more work or use a late reply or its usage after the trial ends. Python audio scorers also discard a reply if the app catches cancellation and returns it.

### OpenAI-compatible transcription

Set `models.transcription` to a model that supports `verbose_json` and segment timestamps, for example `whisper-1`. No model is selected by default. The client's id is `openai:<model>`. POST multipart `file` (`clip.wav`, `audio/wav`), `model`, `response_format=verbose_json` and `timestamp_granularities[]=segment` to the configured `/audio/transcriptions` route. Validate the clip before sending it. Encode PCM16 as a WAV file without resampling or channel mixing. The same model and PCM format/bytes produce identical multipart bytes in both languages; choose a boundary that does not occur in any part.

- The compatible connection's headers, transport, deadline, retry and redaction rules apply. The client controls the multipart Content-Type. Replay can match the [body digest](replay.md#request-keys); the cassette stores the reply JSON but not the WAV. Review transcripts in recordings before sharing them.
- Parse a UTF-8 JSON envelope within 8 MiB. It must have string `text` and `segments` with finite, nonnegative `start` and `end` seconds. Reject an end before its start. No provider-reported model is required.
- Convert times to milliseconds. Snap a value within `1e-6` ms of a whole millisecond to that integer. Drop segments that start at or after the clip end, and clamp later ends to the clip end. Use the clip duration rounded up to a millisecond as that boundary. Round remaining starts down and ends up. Ignore empty intervals.
- Explicit refusals, error objects and incomplete answers take precedence over any text. Keep valid usage from an answer that is rejected. Map valid reported `input_tokens`, `output_tokens` and `cost` as for text clients; duration-only billing is not token usage. Do not infer token counts or price.

`fixtures/transcription.json` pins the shared multipart body, reply fields, refused and malformed envelopes, and replay against the real factories on fake transports.

## Fixtures

[`fixtures/openai-compatible.json`](fixtures/openai-compatible.json) pins factory creation, port selection and the HTTP contract with fake transports. `connection` holds the common settings in TypeScript spelling; Python uses the corresponding option names above.

- `creation`: Pass `models` as given. Check the exact port keys, or check the exact `error` suffix for a creation error. No transport call is made.
- `connectionErrors`: Apply `overrides` to `connection` and pass the fixture's `models`. Check creation misuse, the `option` name (rename for Python), the `error` substring, absence of all `redacts` strings and of the connection key, and no transport call.
- `wire`: Construct the ports together from `models` and `connection`. Invoke `port` with `input`: rename Python fields to snake case, construct the port's request type, and decode a vision part's `base64` into its `bytes` field. Check the client `id`, HTTP `method`, the API URL without trailing slashes plus `path`, case-insensitive `requestHeaders` and parsed `request` body. Return the row's `response` as JSON with HTTP status 200. Compare `reply` as port data, converting Python fields to the fixture's TypeScript spelling.
- `chatReplyErrors`: Send each port's wire input with both `model` and `vision`. Serve the row's `response` as JSON with HTTP status 200. Check infrastructure error classification, the `error` substring and the metered `usage` when given.
- `cancellation`: Start each named port's call on a fake transport with the corresponding wire input. After transport starts, cancel the call. TypeScript aborts with `new SyntaxError(message)` and checks the rejection is that same object. Python cancels the task and checks `asyncio.CancelledError` propagates. No reply is returned.
- `invalidVisionParts`: Use the vision wire case's system and schema with the row's single `part`. Decode image bytes as for `wire`. Check misuse, the `error` substring and no transport call.

`fixtures/model-replies.json` has `chat`, `responses` and `anthropic` arrays.

- Each row has `id`, HTTP `status`, `headers`, `source` (`docs` or `recorded`), and exactly one of provider `body` or `bodyText`.
- `bodyText` is the raw wire text; a replay sends it without parsing and reserializing it.
- A loader rejects a row that has both or neither.
- `sourceUrl` identifies a documentation source; `adapted` describes edits to a documentation example, including deliberately malformed bodies.
- A row has either `reply` with the expected port fields (`text`, optional `json`, `model`, optional `usage`) or `error`, a substring of the provider reason.
- `retried`, when present, says whether Python retries the HTTP response.
- The replay requests a JSON Schema; valid JSON text therefore appears in `json`.

Both implementations replay every row through their actual transport: TypeScript through each tested SDK floor and current major with a fake fetch, and Python through a local HTTP server. No test makes a paid call. A person can run the manual recorder to replace examples with recorded replies; never run it in CI.

`fixtures/custom-model-usage.json` pins usage validation for valid scoring and case-draft payloads. Tests pass `raw` values through as-is and map `counts` to `TokenUsage`. `recorded` pins the trial total; `draft` pins the unrounded port snapshot.

`fixtures/model-client-diagnostics.json` pins diagnostic redaction in both languages. `apiKey` has quote and backslash characters; `spellings` lists its raw, JSON-escaped and `repr` forms. Put `detail` and every spelling into a provider error message, a transport exception and its cause, and a Chat `error` object (at the top level and on the first choice), then check that `detail` stays and no spelling does. Each row of `keyLengths` has a `key` that is hidden in text only when `hidden` is true (the limit is 8 characters). `copyPrefixes` holds the message prefix of the copy of a `RangeError` in TypeScript and of a `ValueError` in Python, and `maxLinks` the link limit. Each row of `urls` is a configured URL: creating a client with it fails with `a redacted URL` and none of its `hides` strings.
