# MLflow

[Reporter fixtures](fixtures/mlflow/) give each case's options, fake experiments, events and expected HTTP requests in order. `{{mlflowRunId}}` and `{{experimentId}}` are ids assigned by the fake server. Metric values match within 1e-12. See the [TypeScript mapping](../packages/report-mlflow/README.md#mlflow-mapping) for the wire names; the reporter sends the config hash, not config contents.

## Connection and cancellation

Both packages validate `host` and literal `token` options before any request. Use an HTTP(S) URL without user info or a literal query or fragment delimiter, even a bare `?` or `#`. `%3F` and `%23` are allowed in proxy paths. [Host cases](fixtures/mlflow-hosts.json) cover both refusals and encoded paths.

Omit `token`, set it to `undefined` in TypeScript, or set it to `None` in Python for anonymous requests. A token function runs before each request and must return a nonblank string; `undefined` and `None` are invalid results. Literal and returned tokens are checked with JavaScript `trim()` or Python `strip()`, which recognize different whitespace. The bearer header uses the original string, not its trimmed form.

Errors about `host` or `token` identify the kind of value, not the value. In server text and transport causes, replace exact and trimmed tokens with `[redacted]` before clipping the displayed body, including within decoded JSON strings (also complete strings in malformed replies). Redact percent-encoded credentials with either hex case and form-encoded spaces (`+`). Leave unrelated encoded text unchanged. [Redaction cases](fixtures/mlflow-redaction.json) pin those rules.

A request deadline covers the token callback, transport and reply body. An uncooperative callback cannot extend it or resume delivery. Compare the absolute deadline before dispatch and when a callback or reply settles, whether it resolves or rejects. Only a timely token rejection propagates the callback's own error. Once the complete body arrives on time, local parsing and error formatting cannot turn it into a timeout. The default Python transport rejects EOF when a declared body still has bytes outstanding, even if the prefix is valid JSON. Complete empty, unknown-length and chunked bodies remain accepted within the read deadline.

[Dispatch deadline cases](fixtures/mlflow-deadlines.json) exercise the same boundary in both clients: the client can invoke the transport before the deadline, but not at it. Python also checks before starting a coroutine returned by the transport. On expiry it calls `cancel()` on a returned `asyncio.Future` or `Task` and ignores late results. The transport owns any work it defers. The client cannot stop a running thread, detached work or a task that ignores cancellation.

When a Python HTTP reply exceeds the JSON decoder's nesting limit, distinguish valid JSON from invalid syntax. A non-success status still reports the HTTP failure if the client cannot decode its error code.

Abandoning delivery removes local state and stops ordinary requests for that run, not a shared experiment lookup used by other runs. TypeScript aborts an in-flight ordinary request's signal and stops waiting even if `fetch` or the token function ignores cancellation. Python propagates the original cancellation.

If the client knows the remote id, it attempts one best-effort `FAILED` update unless it has already accepted a successful `FINISHED` reply. Abandonment limits cleanup to 250 ms or the shorter request timeout. In TypeScript this shortens the absolute deadline of a failure update already in progress without dispatching a second one; it never extends the original deadline. Python waits for known-id cancellation cleanup within the bound even on repeated cancellation. Backend receipt is not acknowledgement: if the `FINISHED` reply is outstanding, cleanup can race it and the final status is not guaranteed. After acknowledgement, abandonment stops unsent assessments without a `FAILED` update.

Cancellation during token lookup never dispatches the request. An already-dispatched create can supply an id for cleanup only, within its original deadline including token lookup. Abandoned delivery does not wait for that reply or resume ordinary work. Late cleanup affects only its own remote run, not a replacement delivery with the same local id. An expired, invalid or failed reply cannot supply an id. Cleanup may be impossible if no valid id arrives, the event loop closes or the backend is unavailable.

## Run upload

Before any request for a completed history, check the fields used by the mapping and match summary case and check counts to distinct completion events. Match each case's pass/fail/error counts to its observed `TrialCompleted` events. Every case with a `TrialCompleted` needs a `CaseCompleted`, even if the summary omits it. Require `CaseStarted` unless the case was skipped before starting with no observed trials. A started trial can lack `TrialCompleted`; do not require a full trial schedule.

Validate JSONL structure, not verdict policy: reject trial events after their case completion, duplicate completed trial numbers within a case and `pass`/`fail` cases with no counted trial verdict. Do not recompute the outcome. A missing or duplicate completion, missing required start, nonnumeric count or nonboolean `ok` skips that run with its file and event in the diagnostic. Unknown optional fields and valid early stopping remain accepted. [Upload cases](fixtures/mlflow-invalid-histories.json) pin these checks and a stopped run with start-only trials and no trial rate.

An omitted or `null` summary `usage` object or measurement means unreported. Emit no metric for it; emit an explicit zero. Other malformed values in the usage object or its mapped measurements still skip the run before any request.

The first file from which the [reader](run-files.md) yields a run reserves its id, even if the uploader rejects that history. A run the reader rejects outright, such as one without `RunStarted`, does not reserve its id. Check the upload result before retrying: the restored copy may already have uploaded. If it did not, upload the restored file alone. Skipping an upload does not change an eval verdict.

For both live reporting and upload, `runs/create` and `runs/log-batch` fit within 1,000,000 encoded bytes including the envelope. Creation keeps the tag prefix that fits, up to 100 tags. Remaining tags go with initial params in log batches of at most 1000 metrics, 100 params, 100 tags and 1000 total entries. An envelope or single entry too large to fit is refused before its request; shorten the named fields or value.

Serialize each entry once, retaining its encoded form when a byte boundary defers it to the next request, including from creation to the first log batch. Advance through each kind in order without rescanning or copying the remaining suffix. [Batch cases](fixtures/mlflow-batch-bytes.json) check this with quotes, control characters and Unicode.

## Keys and metrics

In user-derived key segments, every character except Unicode letters or numbers, `_`, `-`, `.`, and space becomes `_`, including `/` and `:`. Keys fit within 250 UTF-16 code units without cutting a surrogate pair. [Odd names](fixtures/mlflow/odd-names.json) include an astral character at the cut.

Label and judge keys depend only on the original name, not sibling names or observation order. Ordinary safe names that fit stay unchanged. A changed or shortened name, or one ending in the reserved `_h<64 lowercase hex digits>` suffix, uses a safe prefix plus `_h` and the SHA-256 of the original name's ECMAScript JSON string, fitted to the limit. This changes stored sanitized or shortened label and judge keys. [Dimension cases](fixtures/mlflow-dimension-keys.json) check forward, reversed and isolated observations.

Run-label tags follow ECMAScript property order: canonical array-index keys from `0` through `4294967294` first in numeric order, then other keys in insertion order. [Label order](fixtures/mlflow/label-order.json) includes `01` and `4294967295`, which are not array indices. Param and tag values are sent unchanged: MLflow limits those values to 6,000 and 8,000 characters, respectively, and may truncate or reject excessive values. [Fake-server cases](fixtures/mlflow-fake.json) pin key/value boundaries and assessment timestamp precision.

Rates count only `pass` and `fail` cases; their trial rate divides passing by passing plus failing trials. A case counts once per distinct sanitized tag. Fit tag-group keys in UTF-16 order, reserving keys even when the denominator is zero and no rate is emitted. [Rate groups](fixtures/mlflow-rate-groups.json) check a long tag whose preferred key is reserved by a skipped group.

Trial rates describe observed trials, not equally sampled cases. When `policy.earlyStop` is true and `policy.trials > 1`, run-start tags include `trialkit.trials.sampling=adaptive` and `trialkit.trials.interval=inappropriate for adaptive sampling; descriptive observed-trial fraction only`. All trial Wilson bounds, including tag-group bounds, are nominal arithmetic, not valid adaptive-sampling inference. Case rates and bounds are unchanged. [Adaptive](fixtures/mlflow/adaptive-sampling.json) and [fixed](fixtures/mlflow/fixed-sampling.json) schedules for the same cases give `3/4` and `3/6` observed passes, respectively.

## Assessments

After accepting the `FINISHED` reply, send assessments one at a time, in trial-completion order and then score order. Trials without trace ids add no assessments. A traced error trial sends `trialkit_error` instead of its scores. Cut `stack_trace` to 1000 UTF-16 code units without splitting a surrogate pair.

An HTTP-status failure does not stop later assessments. A transport failure, timeout or invalid successful reply stops the remainder. Report one aggregate infrastructure error with the failed and unsent count. The run remains `FINISHED`. Cancellation instead follows the connection contract above.

For protobuf JSON, uppercase lowercase `t` and `z` and keep the original timezone offset. Keep at most the first nine fractional digits in `create_time` and `last_update_time` without rounding. This does not change recorded events or metric timestamps. [Traced trials](fixtures/mlflow/traced-trials.json) pin requests accepted by the installed protobuf parser.

## Prompt lookup

The model-version and alias endpoints return a prompt only when `mlflow.prompt.is_prompt` is `true` (case-insensitive) and `mlflow.prompt.text` is present. `_mlflow_prompt_type: chat` makes the text a JSON array of objects; a missing or other type leaves it as text. An explicit-version reply must match that version, and `model_version.name`, when present, must match the requested name. Mismatches are infrastructure errors. Aliases use the returned immutable version.

[Prompt cases](fixtures/mlflow-prompts.json) pin loader requests, results and errors. A fixture `reply` replaces the normal response with that JSON at status 200. `peerCases` call both fake registries directly with raw GET paths and queries and check HTTP status and either the refusal code and message or expected model-version fields.

[Prompt JSON cases](fixtures/mlflow-prompt-json.json) pin both JSON parse sites and config limits. Reject `NaN`, `Infinity` and `-Infinity` even in nested values. Invalid HTTP JSON is infrastructure; invalid embedded chat text is a prompt error. Retain the finite binary64 values that core records, including rounding large integers and underflow to zero. Before returning, validate canonical JSON at `RunStarted.config.prompt` depth. A number outside the finite range, lone surrogate or depth overflow prevents returning the prompt; the prompt error names its identity and why it cannot fit.

If Python cannot decode otherwise valid chat JSON because of nesting, it reports its decoder limit, not a config-depth violation. The prompt fixture pins one language difference: a later duplicate member can replace a value too deep for Python's decoder. TypeScript returns the surviving shallow value; Python reports the decoder limit. When both can decode the text, both keep the last value. Invalid syntax or a template that is not an array of objects still gets the invalid-template diagnostic.
