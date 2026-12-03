# Model clients

A model client sends text messages to a provider and returns a finished answer. Provider errors and replies that are not answers are infrastructure errors, not quality failures. The SDK owns text-client transport and retries in TypeScript. Python text clients and both languages' decision HTTP clients own the policy below.

Image metrics use the separate app-owned [vision port](image-metrics.md). They reuse the same reply and usage rules.

Embedding scorers use the separate app-owned port below. They do not send a text-generation request.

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

Python reports a request deadline as `InfrastructureError("<id>: no reply in <milliseconds> ms")`. Its cause is the last connection error when one occurred, otherwise the timeout. A final non-HTTP `OSError` becomes `InfrastructureError("<id>: <reason>")` with that error as cause. These errors remain infrastructure errors when a judge wraps them.

The default Python transport and `urllib_transport` reject a truncated HTTP success body, even when the bytes received form complete JSON. This includes a truncated chunk or an EOF before all bytes declared by `Content-Length` arrive. The protocol exception is the cause of a terminal infrastructure error. It is not retried: only the specified `OSError` rule enables connection retries.

## App-owned HTTP transports

Both languages have a byte-transport seam. TypeScript clients accept an app-owned SDK client or `fetch` function. Python's `openai_model`, `anthropic_model`, `openai_decisions`, `typesafe_decisions` and `openai_embedding` accept `transport=None`. `None` keeps the existing urllib path. The standard urllib opener honors its normal system and environment proxy settings. Neither seam changes request construction or reply parsing.

Python defines the stdlib-only protocol in `trialkit.judge.http`. `HttpRequest` has `method`, absolute `url`, `headers`, UTF-8 `body` bytes, and `timeout` in seconds (default 120). The request's repr hides headers and body. A synchronous `HttpTransport(request)` returns `HttpResponse(status, headers, body)`; its body is bytes. These clients do not stream. `urllib_transport` sends one such request without redirects, retries, or status exceptions. It can be wrapped by `trialkit.replay.recording_http`; `replay_http` needs no upstream.

The model client owns HTTP behavior for every transport. It maps non-success statuses to infrastructure errors with the same provider error type and bounded error-body read. It retries connection errors and HTTP 408, 409, 429, and 5xx twice unless `x-should-retry` overrides that rule, and honors `Retry-After` and `retry-after-ms`. One deadline covers attempts and delays; a timeout or cancellation discards late replies. A custom transport only moves bytes: it must not add retries or redirects. An exception it raises is infrastructure, including an ordinary `ValueError` or `TypeError`; cancellation and interrupts still pass through. Invalid or async transport options are rejected at creation.
`urllib_transport` reads at most 65,537 bytes of a non-success response, then closes it. It returns the known status and headers with an empty body when the body is oversized or unreadable. The status and retry headers still determine whether to retry.

Each Python attempt receives only the time remaining before that deadline, both as urllib's socket timeout and as `HttpRequest.timeout`. An attempt cannot reset the deadline, and no attempt starts after it.

Decision and embedding HTTP clients retain at most 64 KiB of a final HTTP error body. A complete 65,536-byte body can supply provider error detail; a larger or unreadable body supplies none, even when its first 65,536 bytes are valid JSON. To distinguish the boundary, TypeScript can read one additional stream chunk and Python one additional byte. If the body exceeds the cap, TypeScript cancels the stream and aborts the request; Python closes the response. The HTTP status still determines the error.

Decision HTTP clients accept `requestTimeoutMs` / `request_timeout_ms`, default 120000: a finite number above 0 and at most 2147483647 milliseconds. One deadline starts before the first attempt and covers every fetch, body read and retry delay. Both languages retry connection errors and HTTP 408, 409, 429 and 5xx at most twice. `x-should-retry: false` prevents retry; `true` enables retry for another non-success status. A positive finite `retry-after-ms`, or otherwise numeric or HTTP-date `Retry-After`, supplies the delay when it is at most 60 seconds. Otherwise use exponential delays of 0.5 and 1 second, each multiplied by `1 - 0.25 * random()`. A deadline reports `<id>: no reply in <milliseconds> ms`; cancellation stops attempts and delays, and late replies are ignored. No retry follows malformed JSON, invalid answers or an infrastructure error from the transport.

Zero, negative, blank and nonfinite `retry-after-ms` values do not select that header: fall through to `Retry-After` before exponential backoff. The shared HTTP fixture pins positive seconds alongside zero and negative millisecond hints.

`fixtures/decisions/http.json` pins status sequences, retry hints, delays, one stalled-call deadline and invalid envelope constants in both languages.

An `InfrastructureError` from an injected transport passes through unchanged and is not retried. The Python stdlib recorder uses it for save errors. The Fetch and native HTTPX recorders report capture and save errors on the next request or close instead of failing a completed HTTP reply. See [replay.md](replay.md#calls-modes-and-errors).

TypeScript retries only a current-realm `TypeError` with exact prototype `TypeError.prototype` and a recognized code on the error or its immediate cause: `ECONNRESET`, `ECONNREFUSED`, `ECONNABORTED`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, `EPIPE`, `EHOSTUNREACH`, `ENETUNREACH`, `UND_ERR_SOCKET`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT` or `UND_ERR_BODY_TIMEOUT`. A transparent proxy has the same observable type. If inspection throws, the error is terminal and retains the original thrown value as its cause.

Python retries a non-HTTP `OSError` from the byte transport, including `ConnectionError` and `ConnectionResetError`. Other thrown values are terminal and become infrastructure errors with the original cause. An explicitly marked infrastructure error passes through unchanged without retry, even with a connection failure as its cause.

The TypeScript SDK owns these HTTP policies around an injected text-client fetch; Python and the SDK-free decision clients own them around their byte transports. A replay miss is 404 in both languages, so a replayed model or judge call ends in `error`, not `fail`. The cassette contract and shared byte fixtures are in [replay.md](replay.md).


## Replies

A client returns text only for a finished answer: Chat `stop`, Responses `completed`, Anthropic `end_turn` or `stop_sequence`, and AI SDK `stop`. A cut, refused, filtered, failed, unfinished or empty reply throws an infrastructure error named with the client id and the provider's reason when present. A refusal is an error even if text is also present. Responses diagnostics quote a nonempty string refusal; an empty or non-string refusal is reported as `refusal: "refused"`, as in Python. A non-success finish reason is an error even if text is present. HTTP errors retain the provider's reason; TypeScript lets SDK errors propagate.

Chat reads the first choice's message text. Responses concatenates `output_text` parts of `message` output items, ignoring other items and parts, and rejects refusal parts. Anthropic concatenates text blocks and ignores thinking blocks. Whitespace-only text is not an answer. These clients require the reported model; the AI SDK adapter falls back to the requested model when the SDK has none. When JSON Schema was requested, Chat, Responses and Anthropic include `json` if the text is valid JSON. The AI SDK supplies its validated structured output when available. Otherwise the judge decides whether the text is a valid verdict.

Every successful HTTP envelope must be JSON. Bare `NaN`, `Infinity` and `-Infinity` are invalid even in unused fields; the client rejects the reply before reading model text or decisions. A numeric overflow such as `1e400` is valid JSON syntax; usage validation drops its non-finite decoded count.

| Usage        | Chat                                         | Responses                                | Anthropic                                                                  |
| ------------ | -------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------- |
| input        | `prompt_tokens`                              | `input_tokens`                           | `input_tokens` + `cache_creation_input_tokens` + `cache_read_input_tokens` |
| cached input | `prompt_tokens_details.cached_tokens`        | `input_tokens_details.cached_tokens`     | `cache_read_input_tokens`                                                  |
| output       | `completion_tokens`                          | `output_tokens`                          | `output_tokens`                                                            |
| reasoning    | `completion_tokens_details.reasoning_tokens` | `output_tokens_details.reasoning_tokens` | not reported                                                               |

Built-in text adapters keep token counts only when they are finite, non-negative whole numbers. They keep `cost` only when it is a finite, non-negative number; fractions are valid. They drop any other wire value as absent, not as an error. A missing usage field is absent, not zero. For Anthropic's input sum, missing or invalid input counts contribute zero when any input count is present; an overflowing sum is absent. Chat also preserves a reported `cost`.

Valid reported usage survives a rejected text envelope, including refusals and unfinished replies. The adapter carries it on the infrastructure error; the judge charges it once to that scorer before propagating the error. Missing usage remains unknown. `fixtures/text-refusals.json` pins metered refusals and both judge boundaries test an unmetered control.

Scoring judges and case generation check port usage, not raw wire data. An omitted or null value (`None` in Python) means no usage was reported. Otherwise supply `TokenUsage` with at least one count or cost, including an explicit zero. Each supplied value must be finite and non-negative, and input plus output must be finite. An invalid report is infrastructure: it produces no score or draft and adds no usage. Errors from evidence pickers and from accumulating valid usage still follow [the error rules](errors.md).

Python requires a `TokenUsage` instance. TypeScript requires a plain record, not a `Map` or other container. If flat `cachedInputTokens` or `reasoningTokens` is absent, read `inputTokenDetails.cacheReadTokens` or `outputTokenDetails.reasoningTokens`, respectively. Flat zero takes precedence. Provider count fields such as `prompt_tokens` and `completion_tokens` are invalid, even when `cost` is present. Empty usage and usage with only metadata such as `totalTokens` or `raw` are invalid.

Case generation returns a flat copy of checked usage: missing fields stay omitted (`None` in Python), and reported zero and fractions stay as given. Trial totals round counts and use zero for missing input or output. Built-in adapters still apply their own wire rules before exposing port usage.

In Python, reading usage follows the model call's exception rules. Cancellation, `GeneratorExit`, `KeyboardInterrupt` and `SystemExit` propagate unchanged; any other exception while reading usage is infrastructure.

## Embeddings

`@trialkit/judge/embedding` and `trialkit.judge.embedding` define `EmbeddingClient`: an `id` and an async `embed(texts, signal?)` in TypeScript or `embed(texts)` in Python. `EmbeddingReply` returns vectors in input order and optional checked port `usage`. TypeScript forwards the trial's `AbortSignal`; Python propagates task cancellation. The scorer discards a reply that arrives after cancellation.

`openaiEmbedding` / `openai_embedding` takes an explicit ASCII HTTP(S) `baseUrl` / `base_url` (including any API version path), a nonblank `model`, and an `apiKey` / `api_key` of visible ASCII characters. It posts to `<base URL>/embeddings` with a bearer key and `{model, input: texts, encoding_format: "float"}`. The URL cannot contain credentials, a query or a fragment. The client id is `openai:<model>`. Trialkit does not load credentials or model settings from the environment. `fetch` / `transport` and `requestTimeoutMs` / `request_timeout_ms` follow the decision HTTP transport, deadline and retry rules above. Cancellation does not wait for an in-flight synchronous Python transport to return; its late result is discarded.

A batch contains 1 to 256 nonempty strings totaling at most 65,536 UTF-16 units. An invalid batch is misuse. A successful HTTP body is UTF-8 JSON, at most 8 MiB. Its `data` array must have exactly one entry per input, with distinct integer `index` values covering the input positions. Reorder by `index`. The vectors must have equal dimensions from 1 to 8,192, at most 262,144 coordinates in total, and only finite numbers. HTTP and reply errors are infrastructure. Wire usage retains valid `prompt_tokens` as input tokens, `prompt_tokens_details.cached_tokens` as cached input, and `cost`; it neither adds `total_tokens` nor assumes zero when usage is absent. Valid metered usage survives a rejected vector payload and is charged once at the scorer boundary.

On an oversized success body, TypeScript cancels the response stream, releases its reader without waiting for cancellation to finish, and aborts the request. The default Python transport reads at most one byte beyond the cap and closes the response.

`embeddingSimilarity` / `embedding_similarity` embeds the selected output and expected strings in one call. It returns their cosine clipped to `[0, 1]`, with negative cosine reported as zero; it rejects zero vectors or invalid dimensions as infrastructure. It scales each vector before computing the cosine to avoid overflow or underflow.

`threshold` is required from 0 through 1 inclusive, and a value at or above it passes. The scorer is uncalibrated: a useful threshold depends on the embedding model. `name` defaults to `embeddingSimilarity` and version is `1`. Optional synchronous `output` and `expected` pickers select strings from the task output and the case's expected value. Without pickers the scorer uses those values directly. Missing expected data, empty strings, other non-string results and an oversized pair are misuse; whitespace is not trimmed. Usage is counted in trial totals and against `tokenBudget` / `token_budget`.

The scorer snapshots and validates the app client's reply once. A throw while reading it produces a new infrastructure error that names the field and retains the original only as its cause. Python accepts only built-in `int` and `float` coordinates, never `bool` or a numeric subclass, and requires picker results to be built-in `str`.

A picker must return a string synchronously. A returned promise is misuse and is never observed; its rejection belongs to the app.

`fixtures/embeddings.json` pins the wire reply, usage, error classification and cosine in both languages with fake transports.

## Fixtures

`fixtures/model-replies.json` has `chat`, `responses` and `anthropic` arrays. Each row has `id`, HTTP `status`, `headers`, `source` (`docs` or `recorded`), and exactly one of provider `body` or `bodyText`. `bodyText` is the raw wire text; a replay sends it without parsing and reserializing it. A loader rejects a row that has both or neither. `sourceUrl` identifies a documentation source; `adapted` describes edits to a documentation example, including deliberately malformed bodies. A row has either `reply` with the expected port fields (`text`, optional `json`, `model`, optional `usage`) or `error`, a substring of the provider reason. `retried`, when present, says whether Python retries the HTTP response. The replay requests a JSON Schema; valid JSON text therefore appears in `json`.

Both implementations replay every row through their actual transport: TypeScript through each tested SDK floor and current major with a fake fetch, and Python through a local HTTP server. No test makes a paid call. A person can run the manual recorder to replace examples with recorded replies; never run it in CI.

`fixtures/custom-model-usage.json` pins usage validation for valid scoring and case-draft payloads. Tests pass `raw` values through as-is and map `counts` to `TokenUsage`. `recorded` pins the trial total; `draft` pins the unrounded port snapshot.
