# MLflow

`mlflow/` pins reporter requests: each fixture has options, fake experiments, events and the expected ordered HTTP requests. `{{mlflowRunId}}` and `{{experimentId}}` stand for ids assigned by the fake server. Metric values match within 1e-12. The reporter exports the config hash, not config contents; it also exports available cached-token, reasoning-token and cost metrics.

`mlflow-fake.json` pins key and param/tag value length boundaries for both fake servers.

`mlflow-batch-bytes.json` pins quote, control-character and Unicode inputs. Each `runs/create` and `runs/log-batch` request is at most 1,000,000 encoded bytes, including its JSON envelope. Creation keeps the tag prefix that fits its byte and 100-tag limits; remaining tags go through bounded log batches with initial params. Keep each kind in order and enforce the entry counts too. Advance through the input once; do not copy or scan the remaining suffix on each batch. An envelope or entry that cannot fit by itself is refused before its request.

Serialize each param, tag and metric once. Keep an encoded entry when a byte boundary defers it to the next request, including the boundary between creation and initial log batches. Build request bodies from those encoded entries; sending a prepared body must not serialize the entries again.

In Python, cancelling delivery after remote run creation removes local state and makes a best-effort `FAILED` update. Cleanup tolerates repeated cancellation, waits at most 250 ms (or the shorter request timeout), and then re-raises the original cancellation. A failed or unavailable cleanup request cannot guarantee a remote status change.

TypeScript delivery receives a run-scoped `AbortSignal` from core. A drain timeout abandons only that run, removes local state, ignores late success and attempts a `FAILED` update within 250 ms or the shorter request timeout. If a create response arrives late, its remote id gets the same cleanup. Cleanup cannot guarantee a remote status change when the server is unavailable.

A name that comes from your data is cut by whole characters, in UTF-16 code units as JavaScript counts them: a key at 250 units (`odd-names.json`, with an astral letter at the cut) and `stack_trace` at 1000 units (a test in each language, with an emoji at the cut). A pair of surrogates stays whole or goes, because a lone surrogate is no valid key or UTF-8 text.

Both packages check `host` and a literal `token` when a reporter, `uploadJsonl` / `upload_jsonl` or `loadPrompt` / `load_prompt` is made; a token callback's result is checked before each request. An error about them says what kind of value it got (`a number`, `an object`, `a blank string`, `a URL with a query or a fragment`), never the value: a token or the password of a URL is a secret. A `host` that has a user name or a password is refused, because neither default transport can send it and a request error would print it. The time limit of a request covers the token function.

An async token callback or transport cannot extend the request deadline by swallowing cancellation. Python races an independently owned callback task against the deadline, cancels it on expiry and ignores a late token or response. Caller cancellation propagates without dispatching with a late token.

`mlflow-redaction.json` pins credential redaction in server text and transport causes. Decode JSON string values before redacting, including complete strings in malformed bodies. Redact before clipping the displayed body. Redact exact and trimmed tokens, including percent-encoded bytes with either hex case and form-encoded spaces (`+`). Do not decode or change unrelated percent-encoded text.

`mlflow-prompts.json` pins `loadPrompt` / `load_prompt` requests and results or errors. A registered model version is a prompt when `mlflow.prompt.is_prompt` is `true` (case-insensitive) and it has `mlflow.prompt.text`. `_mlflow_prompt_type: chat` makes that text a JSON array of objects; a missing or other type leaves it as text. A fixture `reply` replaces the fake server's normal response with that JSON at status 200. See the [MLflow package README](../packages/report-mlflow/README.md) for the API.

Only an omitted token option permits requests without authorization. A token callback must return a non-empty string, including after awaiting it: `undefined` or `None` is an error before transport access, not an anonymous request.

`mlflow-prompt-json.json` pins non-JSON numeric constants at the response and embedded chat-template parse sites, including nested content. Reject `NaN`, `Infinity` and `-Infinity`. Invalid HTTP JSON is infrastructure; invalid embedded chat text is a normal prompt error.

Before uploading a completed history, validate the fields used by the mapping and reconcile summary case and check counts with distinct completion events. Reconcile each case's pass, fail and error counts with observed `TrialCompleted` events, and require `CaseStarted` unless the case was skipped before starting with no observed trials. Every case with an observed `TrialCompleted` needs a `CaseCompleted`, even when the summary omits that case. A started trial that was skipped can have no `TrialCompleted`; do not require a full trial schedule. A missing or duplicate completion, a missing required start, a nonnumeric count or a nonboolean `ok` skips that run before any request, with the file and event in the diagnostic. Unknown optional fields and valid early stopping remain accepted. `mlflow-invalid-histories.json` pins mutations of `mlflow/mixed-outcomes.json` and the valid skipped-trial control `otel-export/decided-skip.events.jsonl`.

The uploader checks the structure of trialkit JSONL (event order, uniqueness, counts and presence), not the verdict policy: reject trials after their case completion, duplicate completed trial numbers within a case, and `pass`/`fail` cases without a counted trial verdict, but do not recompute the case outcome.

Label and judge key segments depend only on the original name, not sibling names or observation order. Safe names within the limit stay unchanged, except the reserved `_h<64 lowercase hex digits>` suffix. A changed, shortened or reserved name uses a safe prefix plus `_h` and the SHA-256 of its ECMAScript JSON string, cut to the key limit. This replaces the old first-writer collision suffixes; stored keys for sanitized or shortened labels and judges change. Sanitized case-tag names still share their documented metric group. `mlflow-dimension-keys.json` pins forward, reversed and isolated observations.

Prompt lookups reject a different returned version for an explicit-version request. When the response includes `model_version.name`, it must match the requested prompt name for both version and alias lookups. These identity mismatches are infrastructure errors. An alias uses the returned immutable version without assuming its number before resolution.

The default Python HTTP transport rejects EOF while a declared response body still has bytes outstanding, even when the received prefix is valid JSON. Complete empty, unknown-length and chunked bodies remain accepted, under the same read deadline.

Assessment timestamps normalize accepted lowercase `t` and `z` separators to uppercase for protobuf JSON. Keep the original timezone offset and all fractional digits; do not round-trip through a millisecond clock. `mlflow/traced-trials.json` pins lowercase, nanosecond-fraction and numeric-offset spellings in successful assessment requests.

Reject a literal query or fragment delimiter in `host`, including a bare trailing `?` or `#`, before any request. Percent-encoded `%3F` and `%23` remain valid proxy-path characters. `mlflow-hosts.json` pins both refusals and encoded-path controls.

Run-label tags follow ECMAScript property order: canonical array-index keys from `0` through `4294967294` numerically, then other keys in insertion order. `mlflow/label-order.json` pins numeric keys, `01`, `4294967295` and an ordinary key.

Trial pass rates describe the observed trials, not an equally sampled case population. When `policy.earlyStop` is true and `policy.trials > 1`, run-start tags include `trialkit.trials.sampling=adaptive` and `trialkit.trials.interval=inappropriate for adaptive sampling; descriptive observed-trial fraction only`. This warning applies to all trial Wilson bounds, including tag-group bounds; they remain nominal arithmetic, not valid adaptive-sampling inference. Case rates and bounds are unchanged. `adaptive-sampling.json` and `fixed-sampling.json` pin the same always-passing and always-failing cases: observed `3/4` with early stopping versus `3/6` without.
