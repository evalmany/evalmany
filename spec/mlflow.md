# MLflow

`mlflow/` pins reporter requests: each fixture has options, fake experiments, events and the expected ordered HTTP requests. `{{mlflowRunId}}` and `{{experimentId}}` stand for ids assigned by the fake server. Metric values match within 1e-12. The reporter exports the config hash, not config contents; it also exports available cached-token, reasoning-token and cost metrics.

`mlflow-fake.json` pins key and param/tag value length boundaries for both fake servers.

`mlflow-batch-bytes.json` pins quote, control-character and Unicode inputs. Each `runs/create` and `runs/log-batch` request is at most 1,000,000 encoded bytes, including its JSON envelope. Creation keeps the tag prefix that fits its byte and 100-tag limits; remaining tags go through bounded log batches with initial params. Keep each kind in order and enforce the entry counts too. Advance through the input once; do not copy or scan the remaining suffix on each batch. An envelope or entry that cannot fit by itself is refused before its request.

Serialize each param, tag and metric once. Keep an encoded entry when a byte boundary defers it to the next request, including the boundary between creation and initial log batches. Build request bodies from those encoded entries; sending a prepared body must not serialize the entries again.

In Python, cancelling delivery after remote run creation removes local state and makes a best-effort `FAILED` update. Cleanup tolerates repeated cancellation, waits at most 250 ms (or the shorter request timeout), and then re-raises the original cancellation. A failed or unavailable cleanup request cannot guarantee a remote status change.

A name that comes from your data is cut by whole characters, in UTF-16 code units as JavaScript counts them: a key at 250 units (`odd-names.json`, with an astral letter at the cut) and `stack_trace` at 1000 units (a test in each language, with an emoji at the cut). A pair of surrogates stays whole or goes, because a lone surrogate is no valid key or UTF-8 text.

Both packages check `host` and a literal `token` when a reporter, `uploadJsonl` / `upload_jsonl` or `loadPrompt` / `load_prompt` is made; a token callback's result is checked before each request. An error about them says what kind of value it got (`a number`, `an object`, `a blank string`, `a URL with a query or a fragment`), never the value: a token or the password of a URL is a secret. A `host` that has a user name or a password is refused, because neither default transport can send it and a request error would print it. The time limit of a request covers the token function.

`mlflow-redaction.json` pins credential redaction in server text and transport causes. Decode JSON string values before redacting, including complete strings in malformed bodies. Redact before clipping the displayed body. Redact exact and trimmed tokens, including percent-encoded bytes with either hex case and form-encoded spaces (`+`). Do not decode or change unrelated percent-encoded text.

`mlflow-prompts.json` pins `loadPrompt` / `load_prompt` requests and results or errors. A registered model version is a prompt when `mlflow.prompt.is_prompt` is `true` (case-insensitive) and it has `mlflow.prompt.text`. `_mlflow_prompt_type: chat` makes that text a JSON array of objects; a missing or other type leaves it as text. A fixture `reply` replaces the fake server's normal response with that JSON at status 200. See the [MLflow package README](../packages/report-mlflow/README.md) for the API.

Only an omitted token option permits requests without authorization. A token callback must return a non-empty string, including after awaiting it: `undefined` or `None` is an error before transport access, not an anonymous request.

`mlflow-prompt-json.json` pins non-JSON numeric constants at the response and embedded chat-template parse sites, including nested content. Reject `NaN`, `Infinity` and `-Infinity`. Invalid HTTP JSON is infrastructure; invalid embedded chat text is a normal prompt error.
