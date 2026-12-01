# Model clients

A model client sends text messages to a provider and returns a finished answer. Provider errors and replies that are not answers are infrastructure errors, not quality failures. The SDK owns text-client transport and retries in TypeScript. Python text clients and both languages' decision HTTP clients own the policy below.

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

Both languages have a byte-transport seam. TypeScript clients accept an app-owned SDK client or `fetch` function. Python's `openai_model`, `anthropic_model`, `openai_decisions`, and `typesafe_decisions` accept `transport=None`. `None` keeps the existing urllib path. Neither seam changes model request construction or reply parsing.

Python defines the stdlib-only protocol in `trialkit.judge.http`. `HttpRequest` has `method`, absolute `url`, `headers`, UTF-8 `body` bytes, and `timeout` in seconds (default 120). The request's repr hides headers and body. A synchronous `HttpTransport(request)` returns `HttpResponse(status, headers, body)`; its body is bytes. These clients do not stream. `urllib_transport` sends one such request without redirects, retries, or status exceptions. It can be wrapped by `trialkit.replay.recording_http`; `replay_http` needs no upstream.

The model client owns HTTP behavior for every transport. It maps non-success statuses to infrastructure errors with the same provider error type and bounded error-body read. It retries connection errors and HTTP 408, 409, 429, and 5xx twice unless `x-should-retry` overrides that rule, and honors `Retry-After` and `retry-after-ms`. One deadline covers attempts and delays; a timeout or cancellation discards late replies. A custom transport only moves bytes: it must not add retries or redirects. An exception it raises is infrastructure, including an ordinary `ValueError` or `TypeError`; cancellation and interrupts still pass through. Invalid or async transport options are rejected at creation.

Each Python attempt receives only the time remaining before that deadline, both as urllib's socket timeout and as `HttpRequest.timeout`. An attempt cannot reset the deadline, and no attempt starts after it.

Decision clients in both languages retain at most 64 KiB of a final HTTP error body. A complete 65,536-byte body can supply provider error detail; a larger or unreadable body supplies none, even when its first 65,536 bytes are valid JSON. To distinguish the boundary, TypeScript can read one additional stream chunk and Python one additional byte; the unread remainder is cancelled or closed. The HTTP status still determines the error.

Decision HTTP clients accept `requestTimeoutMs` / `request_timeout_ms`, default 120000: a finite number above 0 and at most 2147483647 milliseconds. One deadline starts before the first attempt and covers every fetch, body read and retry delay. Both languages retry connection errors and HTTP 408, 409, 429 and 5xx at most twice. `x-should-retry: false` prevents retry; `true` enables retry for another non-success status. A positive finite `retry-after-ms`, or otherwise numeric or HTTP-date `Retry-After`, supplies the delay when it is at most 60 seconds. Otherwise use exponential delays of 0.5 and 1 second, each multiplied by `1 - 0.25 * random()`. A deadline reports `<id>: no reply in <milliseconds> ms`; cancellation stops attempts and delays, and late replies are ignored. No retry follows malformed JSON, invalid answers or an infrastructure error from the transport.

Zero, negative, blank and nonfinite `retry-after-ms` values do not select that header: fall through to `Retry-After` before exponential backoff. The shared HTTP fixture pins positive seconds alongside zero and negative millisecond hints.

`fixtures/decisions/http.json` pins status sequences, retry hints, delays, one stalled-call deadline and invalid envelope constants in both languages.

An `InfrastructureError` from an injected transport passes through unchanged and is not retried. The replay recorder uses it for a local save failure, keeping the original exception as its cause. A successful paid request must not be repeated because its cassette could not be saved.

Type and code inspection is guarded. There is no cross-realm or constructor-name fallback. If inspection throws, the call is terminal and its infrastructure error keeps the original thrown value as its cause.

A transparent Proxy around a real TypeError cannot be told apart from the TypeError and is treated as one: that is a documented limit, not a bug: an injected fetch that throws TypeError-shaped connection errors opts into retries.

Retry only a transport-native connection failure, not an exception merely classified as infrastructure. For TypeScript fetch, this means a plain native `TypeError` of the current realm (`Object.getPrototypeOf(error) === TypeError.prototype`), not a subclass, with a recognized code on the error itself or its immediate `cause`: `ECONNRESET`, `ECONNREFUSED`, `ECONNABORTED`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, `EPIPE`, `EHOSTUNREACH`, `ENETUNREACH`, `UND_ERR_SOCKET`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT` or `UND_ERR_BODY_TIMEOUT`. Its message, name or a constructor named `TypeError` is not enough. Python's equivalent native signal is a non-HTTP `OSError` from the byte transport, including `ConnectionError` and `ConnectionResetError`. Every other thrown value is terminal and becomes an infrastructure error with that value as its cause. An ordinary `Error` / `RuntimeError` with a code such as `EPIPE` does not permit another request. An explicitly marked infrastructure error still passes through unchanged, even with a connection failure as its cause.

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

Python `ModelReply.usage` uses `TokenUsage` with `None` for an absent count, matching an omitted TypeScript field. A measured zero stays zero. Trial and run totals still add missing input and output counts as zero. The `missing-input-count` and `measured-zero-input-count` fixture rows distinguish these cases.

A scoring judge checks usage from a custom text or decision client before recording it. An omitted or null value (`None` in Python) means no usage was reported. Otherwise supply `TokenUsage` with at least one count or cost, including an explicit zero. Each supplied count and cost must be a finite, non-negative number. Input plus output must also be finite. An invalid shape, invalid value or unreadable field is an infrastructure error: the judge records no usage for that reply and returns no score. Errors from evidence pickers and from accumulating valid usage still follow [the error rules](errors.md).

Python requires a `TokenUsage` instance. TypeScript requires a plain record, not a `Map` or other container. TypeScript accepts `inputTokenDetails.cacheReadTokens` and `outputTokenDetails.reasoningTokens` under the same rules as `ctx.addUsage`. Provider count fields such as `prompt_tokens` and `completion_tokens` are invalid, even when `cost` is present. An empty record or a record with only metadata such as `totalTokens` or `raw` is invalid.

In Python, reading usage follows the model call's exception rules. Cancellation, `GeneratorExit`, `KeyboardInterrupt` and `SystemExit` propagate unchanged; any other exception while reading usage is infrastructure.

## Fixtures

`fixtures/model-replies.json` has `chat`, `responses` and `anthropic` arrays. Each row has `id`, HTTP `status`, `headers`, `source` (`docs` or `recorded`), and exactly one of provider `body` or `bodyText`. `bodyText` is the raw wire text; a replay sends it without parsing and reserializing it. A loader rejects a row that has both or neither. `sourceUrl` identifies a documentation source; `adapted` describes edits to a documentation example, including deliberately malformed bodies. A row has either `reply` with the expected port fields (`text`, optional `json`, `model`, optional `usage`) or `error`, a substring of the provider reason. `retried`, when present, says whether Python retries the HTTP response. The replay requests a JSON Schema; valid JSON text therefore appears in `json`.

Both implementations replay every row through their actual transport: TypeScript through each tested SDK floor and current major with a fake fetch, and Python through a local HTTP server. No test makes a paid call. A person can run the manual recorder to replace examples with recorded replies; never run it in CI.

`fixtures/custom-model-usage.json` pins scoring-judge usage validation with otherwise valid verdicts. Tests pass `raw` values through as-is and map `counts` fields to the port's `TokenUsage`. `recorded`, when present, is the expected scorer usage.
