# Model clients

A model client sends text messages to a provider and returns a finished answer. Provider errors and replies that are not answers are infrastructure errors, not quality failures. The SDK owns transport and retries in TypeScript. Python retries transient HTTP errors as described by its client and includes the provider's error type and message in the raised infrastructure error.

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

## App-owned HTTP transports

Both languages have a byte-transport seam. TypeScript clients accept an app-owned SDK client or `fetch` function. Python's `openai_model`, `anthropic_model`, `openai_decisions`, and `typesafe_decisions` accept `transport=None`. `None` keeps the existing urllib path. Neither seam changes model request construction or reply parsing.

Python defines the stdlib-only protocol in `trialkit.judge.http`. `HttpRequest` has `method`, absolute `url`, `headers`, UTF-8 `body` bytes, and `timeout` in seconds (default 120). The request's repr hides headers and body. A synchronous `HttpTransport(request)` returns `HttpResponse(status, headers, body)`; its body is bytes. These clients do not stream. `urllib_transport` sends one such request without redirects, retries, or status exceptions. It can be wrapped by `trialkit.replay.recording_http`; `replay_http` needs no upstream.

The model client owns HTTP behavior for every transport. It maps non-success statuses to infrastructure errors with the same provider error type and bounded error-body read. It retries connection errors and HTTP 408, 409, 429, and 5xx twice unless `x-should-retry` overrides that rule, and honors `Retry-After` and `retry-after-ms`. One deadline covers attempts and delays; a timeout or cancellation discards late replies. A custom transport only moves bytes: it must not add retries or redirects. An exception it raises is infrastructure, including an ordinary `ValueError` or `TypeError`; cancellation and interrupts still pass through. Invalid or async transport options are rejected at creation.

An `InfrastructureError` from an injected transport passes through unchanged and is not retried. The replay recorder uses it for a local save failure, keeping the original exception as its cause. A successful paid request must not be repeated because its cassette could not be saved.

The TypeScript SDK owns these HTTP policies around the injected fetch; Python owns them around the injected transport. A replay miss is 404 in both languages, so a replayed model or judge call ends in `error`, not `fail`. The cassette contract and shared byte fixtures are in [replay.md](replay.md).


## Replies

A client returns text only for a finished answer: Chat `stop`, Responses `completed`, Anthropic `end_turn` or `stop_sequence`, and AI SDK `stop`. A cut, refused, filtered, failed, unfinished or empty reply throws an infrastructure error named with the client id and the provider's reason when present. A refusal is an error even if text is also present. Responses diagnostics quote a nonempty string refusal; an empty or non-string refusal is reported as `refusal: "refused"`, as in Python. A non-success finish reason is an error even if text is present. HTTP errors retain the provider's reason; TypeScript lets SDK errors propagate.

Chat reads the first choice's message text. Responses concatenates `output_text` parts of `message` output items, ignoring other items and parts, and rejects refusal parts. Anthropic concatenates text blocks and ignores thinking blocks. Whitespace-only text is not an answer. These clients require the reported model; the AI SDK adapter falls back to the requested model when the SDK has none. When JSON Schema was requested, Chat, Responses and Anthropic include `json` if the text is valid JSON. The AI SDK supplies its validated structured output when available. Otherwise the judge decides whether the text is a valid verdict.

| Usage        | Chat                                         | Responses                                | Anthropic                                                                  |
| ------------ | -------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------- |
| input        | `prompt_tokens`                              | `input_tokens`                           | `input_tokens` + `cache_creation_input_tokens` + `cache_read_input_tokens` |
| cached input | `prompt_tokens_details.cached_tokens`        | `input_tokens_details.cached_tokens`     | `cache_read_input_tokens`                                                  |
| output       | `completion_tokens`                          | `output_tokens`                          | `output_tokens`                                                            |
| reasoning    | `completion_tokens_details.reasoning_tokens` | `output_tokens_details.reasoning_tokens` | not reported                                                               |

Keep token counts only when they are finite, non-negative whole numbers. Keep `cost` only when it is a finite, non-negative number; fractions are valid. Drop any other value as absent, not as an error. A missing usage field is absent, not zero. For Anthropic's input sum, missing or invalid input counts contribute zero when any input count is present; an overflowing sum is absent. Chat also preserves a reported `cost`.

## Fixtures

`fixtures/model-replies.json` has `chat`, `responses` and `anthropic` arrays. Each row has `id`, HTTP `status`, `headers`, `source` (`docs` or `recorded`), and exactly one of provider `body` or `bodyText`. `bodyText` is the raw wire text; a replay sends it without parsing and reserializing it. A loader rejects a row that has both or neither. `sourceUrl` identifies a documentation source; `adapted` describes edits to a documentation example, including deliberately malformed bodies. A row has either `reply` with the expected port fields (`text`, optional `json`, `model`, optional `usage`) or `error`, a substring of the provider reason. `retried`, when present, says whether Python retries the HTTP response. The replay requests a JSON Schema; valid JSON text therefore appears in `json`.

Both implementations replay every row through their actual transport: TypeScript through each tested SDK floor and current major with a fake fetch, and Python through a local HTTP server. No test makes a paid call. A person can run the manual recorder to replace examples with recorded replies; never run it in CI.
