# MLflow

[Reporter fixtures](fixtures/mlflow/) give each case's options, fake experiments, events and expected HTTP requests in order.

- `{{mlflowRunId}}` and `{{experimentId}}` are ids assigned by the fake server.
- Metric values match within 1e-12.
- See the [TypeScript mapping](../packages/report-mlflow/README.md#mlflow-mapping) for the wire names; the reporter sends the config hash, not config contents.

## Connection and cancellation

Both packages validate `host` and literal `token` options before any request.

The `host` is `http` or `https` (any case), `://`, a server and an optional path. Both packages apply this one rule, with no URL library:

- Spaces, tabs and line breaks at either end are removed. Inside the text, every character is printable ASCII (`!` to `~`) and not `\`. Write a host name in punycode and percent-encode a path.
- The server is a name of ASCII letters, digits, `_`, `-` and `.`, a dotted quad, or an IPv6 literal in brackets, with an optional `:` and port of 0 to 65535. A name made of digits and dots only must be a dotted quad: four numbers of 0 to 255 without a leading zero. An IPv6 literal must be a valid address, without a zone; each platform's standard library decides (`URL` in TypeScript, `ipaddress` in Python).
- The server has no user info (`@`).
- The text has no query or fragment delimiter, even a bare `?` or `#`. `%3F` and `%23` are allowed in proxy paths.
- [Host cases](fixtures/mlflow-hosts.json) pin each refusal, with the text after `got` in the message, and each accepted form with its base URL.

Omit `token`, set it to `undefined` in TypeScript, or set it to `None` in Python for anonymous requests.

- A token provider runs before each request, including a terminal update, and must return a nonblank string.
- Literal and returned tokens are checked with JavaScript `trim()` or Python `strip()`, which recognize different whitespace.
- The bearer header uses the original string, not its trimmed form.

Errors about `host` or `token` identify the kind of value, not the value.

The text options `experimentId`, `experimentName`, `runName`, and the `name` and `alias` of the prompt loader must be non-empty and well formed. A literal `token` must be well formed too. A lone surrogate is a `TypeError` when the function is called, because a request cannot carry it; the message for a token never shows the token.

- In server error text and TypeScript transport error text, replace exact and trimmed tokens with `[redacted]` before clipping the displayed body, including within decoded JSON strings (also complete strings in malformed replies).
- Redact percent-encoded credentials with either hex case and form-encoded spaces (`+`).
- Leave unrelated encoded text unchanged.
- Redact and show only the first 65,536 characters of a reply body: the body of a non-2xx reply, and the body of a successful reply that is not JSON. The client still reads the whole body from the transport. Show at most 300 characters, with `…` when any text is left out. A body of exactly 65,536 characters is not cut; one more character cuts it. On a cut, drop up to 18 characters per UTF-8 byte of the token from the end of the redacted text. This covers three percent-encoded characters per byte, each of which can use a six-character JSON escape.
- [Redaction cases](fixtures/mlflow-redaction.json) and [cut tokens](fixtures/mlflow-redaction-cut.json) pin those rules.

The client builds authorization headers per request. A transport failure becomes an infrastructure error without the original exception, its cause chain, or a traceback into the transport.

Both clients include token lookup in the request budget and do not invoke transport at or after its deadline. [Deadline cases](fixtures/mlflow-deadlines.json) pin this boundary and the TypeScript reply cutoff.

- TypeScript bounds token lookup, `fetch`, and the reply body with one deadline. Only the request's own timeout aborts `fetch`. The client must observe the complete body before the cutoff; parsing and later delivery can finish afterward.
- Python calls synchronous token providers and transports on an executor thread and awaits callback results in separate tasks. The caller's wait includes time in the executor queue. Once the wait expires, no queued callback starts. A synchronous transport's reply counts when it returns on the worker thread. The client accepts a reply received before the deadline even if it processes the reply later. An exception from a provider or transport, including its own cancellation, becomes an infrastructure error with fixed text, without the original message, exception, or traceback. Caller cancellation still propagates unchanged. Abandoned work may finish in the background; the client ignores its result and does not log its exception. It closes returned coroutines it cannot await and reads exceptions from completed futures, even if the executor returns after the loop closes.

The default Python transport uses a timeout per socket operation.

- It also checks the whole body against the remaining request budget, including chunk framing and EOF.
- Earlier EOF still fails if declared bytes are missing, even if the prefix is valid JSON.
- A custom transport gets the remaining seconds in `HttpRequest.timeout`.

If Python's JSON decoder reaches its nesting limit on an HTTP reply, distinguish valid JSON from invalid syntax. This is a decoder limit, not a fixed MLflow limit. A non-success status still reports the HTTP failure if the client cannot decode its error code.

Abandoning delivery does not interrupt a request already in flight, including its token lookup. The reporter does not deliver another event or start another ordinary request for that run. A shared experiment lookup can continue for its other waiters.

After the in-flight request settles, the reporter attempts at most one `FAILED` update if it knows the run ID and has not accepted a successful `FINISHED` reply.
The `FAILED` end time is the wall-clock time when the reporter abandons the run, or the recorded start time if later ([failure-time cases](fixtures/mlflow-failed-times.json)).

- This request has its own budget: the shorter of 250 ms and the configured request timeout.
- It uses the configured token provider or literal token like any request.
- If the update cannot complete, including when the provider cannot return a token, the reporter warns with the MLflow run ID left `RUNNING`.
- It cannot update a run whose ID it did not receive.

Python warns instead of sending a terminal update if its exchange is still in flight when it stops waiting. A timeout does not prove that a server has finished an abandoned request. Work beyond its timeout may overlap a `FAILED` update.

Warnings show a server-returned run ID only if it matches `[A-Za-z0-9_-]{1,64}` and does not contain the bearer token used to create it. Otherwise they say `a run with an unprintable ID`.

After abandonment, the reporter waits at most the request timeout plus the cleanup timeout. If it cannot finish within that budget, it stops waiting and warns with any known MLflow run ID that may remain `RUNNING`. Python propagates the caller's original `CancelledError` unchanged.

## Run upload

Before any request for a completed history, check the fields used by the mapping and match summary case and check counts to distinct completion events.

- Match each case's pass/fail/error counts to its observed `TrialCompleted` events.
- A case with a completed trial needs a `CaseCompleted` unless the terminal `openCaseIds` lists it.
- When present, that list must contain each open `CaseStarted` id exactly once and no other id.
- Histories without the list still reject a missing `CaseCompleted` for a case with completed trials.
- Require `CaseStarted` unless the case was skipped before starting with no observed trials.
- A started trial can lack `TrialCompleted`; do not require a full trial schedule.

Validate JSONL structure, not verdict policy: reject trial events after their case completion, duplicate completed trial numbers within a case and `pass`/`fail` cases with no counted trial verdict. Also reject an event whose `time` is not an [event time](run-files.md#event-times); the upload never replaces a time with the clock.

- Do not recompute the outcome.
- A missing or duplicate completion, missing required start, nonnumeric count or nonboolean `ok` skips that run with its file and event in the diagnostic.
- Unknown optional fields and valid early stopping remain accepted.
- [Upload cases](fixtures/mlflow-invalid-histories.json) pin these checks and a stopped run with start-only trials and no trial rate.

Case and check count maps allow only their respective outcome keys.

- Other keys are not count metrics, and an upload that contains one is refused.
- In particular, `pass_rate` is a derived metric, not an outcome.
- A run with only skipped cases has no case or trial pass rate.

An omitted or `null` summary `usage` object or measurement means unreported. Emit no metric for it; emit an explicit zero. Other malformed values in the usage object or its mapped measurements still skip the run before any request.

The first file from which the [reader](run-files.md) yields a run reserves its id, even if the uploader rejects that history.

- A run the reader rejects outright, such as one without `RunStarted`, does not reserve its id.
- Check the upload result before retrying: the restored copy may already have uploaded.
- If it did not, upload the restored file alone.
- Skipping an upload does not change an eval verdict.

For both live reporting and upload, `runs/create` and `runs/log-batch` fit within 1,000,000 encoded bytes including the envelope.

- Creation keeps the tag prefix that fits, up to 100 tags.
- Remaining tags go with initial params in log batches of at most 1000 metrics, 100 params, 100 tags and 1000 total entries.
- Refuse an oversized creation envelope or an initial entry that cannot fit in a log batch even with an empty run ID before creating the run. Check later entries and the actual run ID before sending their batch. Shorten the named fields or value.

Serialize each entry once, retaining its encoded form when a byte boundary defers it to the next request, including from creation to the first log batch. Advance through each kind in order without rescanning or copying the remaining suffix. [Batch cases](fixtures/mlflow-batch-bytes.json) check this with quotes, control characters and Unicode.

For each scorer, log the text fields `model`, `template` and `promptHash` from its first `data.judge` containing at least one of those fields as text. An empty `data.judge` object can still mark an assessment as `LLM_JUDGE`.

### Skip existing runs

`uploadJsonl` and `upload_jsonl` take an option `skipExisting` (`skip_existing`), default `false`.

- A reporter does not take it.
- When it is `true`, the uploader asks MLflow for the run before it creates one.
- This needs the permission to search runs in the experiment, in addition to the permissions of an upload.

The guarantee is narrow: the uploader skips a run when an active run with the same `trialkit.run_id` tag exists in the experiment at the time of the search. Two uploads that run at the same time can both find nothing and both create a run.

- **Search:** After the experiment is known, the uploader sends one `POST /api/2.0/mlflow/runs/search` for the run. The body has `experiment_ids` (the one id), `filter` (the `trialkit.run_id` tag equals the run id, as ``tags.`trialkit.run_id` = '<run id>'``), `run_view_type: "ACTIVE_ONLY"`, `max_results: 1` and `order_by: ["attributes.start_time ASC"]`. The request follows the deadline, token and redaction rules above. A missing `runs` field and an empty list mean no match.
- **Match:** The uploader creates no run and sends no other request for it. The result lists it in `skipped` with the reason `run <run id> is already in MLflow as run <MLflow run id> (skipExisting)` (`skip_existing` in Python). Only the two ids go into the text. The MLflow run id passes the same check as an ID in a warning above: it matches `[A-Za-z0-9_-]{1,64}` and does not contain the bearer token. Otherwise the text reads `as a run with an unprintable ID`. The uploader also writes that text to the log: `console.info` in TypeScript, level `INFO` of a logger under `trialkit.report_mlflow` in Python.
- **Two or more matches:** One match is enough to skip. The reason names the first run of the reply: the earliest start time, because of the order in the request. A reply with more runs than the request asked for is accepted the same way.
- **Deleted runs:** `ACTIVE_ONLY` hides them, so a deleted MLflow run does not stop an upload.
- **Failure:** A search that fails is an infrastructure error, and the upload rejects as it does for any failed request. This covers a transport failure, a timeout, a status that is not 2xx, a reply that is not JSON, a `runs` field that is not a list, and a run without `info.run_id`. A failed search never skips a run.
- **Check of the hit:** The first run of the reply must agree with the search: `info.experiment_id` equals the experiment searched, and every `trialkit.run_id` tag in `data.tags` has the run id searched for (at least one). A present `info.lifecycle_stage` must be `active`. A run that contradicts the filter, or lacks the experiment id or the tags, is an infrastructure error. The message names the mismatch, never text of the reply. The reply must be a JSON object, so a list, `null`, an empty body or `"runs": null` is an error too. Such a reply never skips a run and never leads to a create.
- **Run ids that the filter cannot hold:** MLflow documents no escape for a quote, a backslash or a control character in a filter string. A run id with `'`, `\`, U+0000 to U+001F or U+007F rejects the upload before the search, with a message that names the run id and the option. Without the option, any run id uploads.

[Skip cases](fixtures/mlflow-skip-existing.json) give the existing runs, an optional reply that replaces the search, and the expected requests and result for found, not found, two matches, a failed search and an unsearchable id.

## Keys and metrics

In user-derived key segments, every character except the ASCII letters `A-Z` and `a-z`, the digits `0-9`, `_`, `-`, `.` and space becomes `_`, one for each code point, including `/`, `:` and every letter that is not ASCII. The set is fixed text, so a key does not depend on the Unicode version of the runtime. Keys fit within 250 characters. [Odd names](fixtures/mlflow/odd-names.json) include characters that are not ASCII.

Label and judge keys depend only on the original name, not sibling names or observation order.

- Ordinary safe names that fit stay unchanged.
- A changed or shortened name, or one ending in the reserved `_h<64 lowercase hex digits>` suffix, uses a safe prefix plus `_h` and the SHA-256 of the original name's ECMAScript JSON string, fitted to the limit.
- This changes stored sanitized or shortened label and judge keys.
- [Dimension cases](fixtures/mlflow-dimension-keys.json) check forward, reversed and isolated observations.

Run-label tags follow ECMAScript property order: canonical array-index keys from `0` through `4294967294` first in numeric order, then other keys in insertion order.

- [Label order](fixtures/mlflow/label-order.json) includes `01` and `4294967295`, which are not array indices.
- Param and tag values are sent unchanged: MLflow limits those values to 6,000 and 8,000 characters, respectively, and may truncate or reject excessive values.
- [Fake-server cases](fixtures/mlflow-fake.json) pin key/value boundaries and assessment timestamp precision.

Rates count only `pass` and `fail` cases; their trial rate divides passing by passing plus failing trials.

- A case counts once per distinct original tag.
- A tag that changes on sanitization or has the reserved `_h<64 lowercase hex digits>` suffix uses the same hashed form as labels and judges. Other safe tags keep their existing names and shortening rule.
- Fit tag-group keys in UTF-16 order, reserving unchanged tag keys even when the denominator is zero and no rate is emitted.
- [Rate groups](fixtures/mlflow-rate-groups.json) check distinct tags, reserved suffixes and long keys.

Trial rates describe observed trials, not equally sampled cases.

- When `policy.earlyStop` is true and `policy.trials > 1`, run-start tags include `trialkit.trials.sampling=adaptive` and `trialkit.trials.interval=inappropriate for adaptive sampling; descriptive observed-trial fraction only`.
- All trial Wilson bounds, including tag-group bounds, are nominal arithmetic, not valid adaptive-sampling inference.
- Case rates and bounds are unchanged.
- [Adaptive](fixtures/mlflow/adaptive-sampling.json) and [fixed](fixtures/mlflow/fixed-sampling.json) schedules for the same cases give `3/4` and `3/6` observed passes, respectively.

## Assessments

After accepting the `FINISHED` reply, send assessments one at a time, in trial-completion order and then score order.

- Trials without trace ids add no assessments.
- A traced error trial sends `trialkit_error` instead of its scores.
- Cut `stack_trace` to 1000 UTF-16 code units without splitting a surrogate pair.

An HTTP-status failure does not stop later assessments.

- A transport failure, timeout or invalid successful reply stops the remainder.
- Report one aggregate infrastructure error with the failed and unsent count.
- The run remains `FINISHED`.
- Cancellation instead follows the connection contract above.

For protobuf JSON, uppercase lowercase `t` and `z` and keep the original timezone offset.

- Keep at most the first nine fractional digits in `create_time` and `last_update_time` without rounding.
- This does not change recorded events or metric timestamps.
- [Traced trials](fixtures/mlflow/traced-trials.json) pin requests accepted by the installed protobuf parser.

## Prompt lookup

The model-version and alias endpoints return a prompt only when `mlflow.prompt.is_prompt` is `true` (case-insensitive) and `mlflow.prompt.text` is present.

- `_mlflow_prompt_type: chat` makes the text a JSON array of objects; a missing or other type leaves it as text.
- An explicit-version reply must match that version, and `model_version.name`, when present, must match the requested name.
- Mismatches are infrastructure errors.
- Aliases use the returned immutable version.

[Prompt cases](fixtures/mlflow-prompts.json) pin loader requests, results and errors. A fixture `reply` replaces the normal response with that JSON at status 200. `peerCases` call both fake registries directly with raw GET paths and queries and check HTTP status and either the refusal code and message or expected model-version fields.
An `httpError` fixture supplies the status and raw response body of a non-success reply, such as the reserved-`latest` error before MLflow 3.3.

[Prompt JSON cases](fixtures/mlflow-prompt-json.json) pin both JSON parse sites and config limits.

- Reject `NaN`, `Infinity` and `-Infinity` even in nested values.
- Invalid HTTP JSON is infrastructure; invalid embedded chat text is a prompt error.
- Retain the finite binary64 values that core records, including rounding large integers and underflow to zero.
- Before returning, validate canonical JSON at `RunStarted.config.prompt` depth.
- A number outside the finite range, lone surrogate or depth overflow prevents returning the prompt; the prompt error names its identity and why it cannot fit.

If Python cannot decode otherwise valid chat JSON because of nesting, it reports its decoder limit, not a config-depth violation.

- If the decoder accepts the text, both languages keep the last value of each duplicate member.
- Check the run-config depth on those surviving values.
- Invalid syntax or a template that is not an array of objects still gets the invalid-template diagnostic.
