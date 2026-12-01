# trialkit-report-mlflow

Send trialkit runs to an MLflow tracking server or Databricks, or load a prompt from the MLflow Prompt Registry. Live reporting and JSON Lines upload use the same mapping as [`@trialkit/report-mlflow`](https://github.com/lzehrung/trialkit/blob/main/packages/report-mlflow/README.md).

## Install

```sh
pip install trialkit-report-mlflow
```

Requires Python 3.11 or later and `trialkit-core`. HTTP uses the standard library; the `mlflow` package is not needed.

## Example

Start a tracking server with `mlflow server`, then give the reporter to `run_eval`:

```python
import asyncio

from trialkit.core import run_eval
from trialkit.report_mlflow import mlflow_reporter

from triage_eval import definition  # your EvalDefinition

reporter = mlflow_reporter(host="http://localhost:5000", experiment_name="triage-evals")
result = asyncio.run(
    run_eval(
        definition,
        labels={"model": "openrouter:z-ai/glm-5.3-flash", "prompt": "triage@3"},
        reporters=[reporter],
    )
)
```

- Add `jsonl_file(dir="eval-results")` to the reporters to keep the canonical JSON Lines record. Check `result.reporter_errors`: a reporter error does not change the verdict.
- One eval run becomes one MLflow run. The reporter creates no traces, uploads no JSON Lines file as an artifact, logs no datasets and retries no request.
- In Python, `transport` replaces `fetch`, and `upload_jsonl` and `load_prompt` are coroutine functions of the same module (TypeScript has `uploadJsonl` in `@trialkit/report-mlflow/node`).

## Options

`mlflow_reporter(*, ...)` and `await upload_jsonl(paths, *, ...)` take these keyword options. `None` selects the default where there is one.

| Option               | Default  | Meaning                                                                                                                             |
| -------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `host`               | Required | HTTP(S) URL of the tracking server or Databricks workspace; no user name, password, query or fragment, optional path.               |
| `experiment_id`      | `None`   | Id of an existing experiment. Give exactly one of this and `experiment_name`.                                                       |
| `experiment_name`    | `None`   | Look up this experiment, or create it.                                                                                              |
| `token`              | `None`   | A non-empty bearer token, or a plain or async function that returns one. The reporter calls the function before every request.      |
| `run_name`           | `None`   | Name of each MLflow run. Default: `<eval name> <RunStarted time>`.                                                                  |
| `request_timeout_ms` | `30_000` | Deadline for one request, token lookup, transport and response body included: 1 to 2,147,483,647 ms. An integral float is accepted. |
| `transport`          | `None`   | A custom [`Transport`](#transport). Default: `urllib.request`.                                                                      |

The options are checked when you call the function. An error about `host` or `token` says what kind of value it got, never the value: it can be a secret. One reporter can serve concurrent runs. At `RunStarted` it finds or creates the experiment and creates the MLflow run. At `RunCompleted` it logs the metrics, marks the run `FINISHED` and sends the assessments. A stopped eval is still `FINISHED`: read the `trialkit.ok` and `trialkit.stopped_by` tags.

Leave `token=None` for anonymous requests. A token callback that returns `None` instead of a non-empty string fails before any request; it does not select anonymous access.

`host` also rejects bare query and fragment delimiters (`?` and `#`). Use `%3F` or `%23` when that character is part of a legitimate proxy path.

The deadline also holds when an async token callback or transport suppresses cancellation. Late tokens and responses are ignored; caller cancellation still propagates.

## Transport

`Transport` is a plain or async function from `HttpRequest` to `HttpResponse`. A plain function runs in a daemon thread, so it must stop its own request at the supplied timeout: cancellation cannot stop a blocked Python thread.

- `HttpRequest(method, url, headers, body, timeout)`: `method` is `GET` or `POST`, header names are lowercase, `body` is UTF-8 JSON bytes or `None`, and `timeout` is in seconds. Its `repr` hides the headers, which can hold the token.
- `HttpResponse(status, body=b"")`: return the complete response for any HTTP status. Raise if there is no response.

The default transport follows the proxy settings of `urllib`, makes one connection per request and follows no redirect. Supply a transport for retries, another proxy policy, a session or client certificates.

The default transport rejects a response that ends before its declared `Content-Length`, even if the received prefix is valid JSON. Complete empty, unknown-length and chunked responses remain accepted within the read deadline.

## What it sends

The [TypeScript mapping](https://github.com/lzehrung/trialkit/blob/main/packages/report-mlflow/README.md) defines the tags, params, metrics, names and assessments, and the fixtures of [`spec/mlflow.md`](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md) pin them: the same events give the same requests. Errors, skipped cases and expected-failure cases stay out of the pass rates, and a rate with a zero denominator is omitted.

Label and judge keys depend only on their original names, not observation order or sibling names. Sanitized, shortened and reserved `_h<64 hex digits>` names use a safe prefix plus `_h` and the SHA-256 of the name's ECMAScript JSON string. This changes previously stored sanitized or shortened label and judge keys; ordinary safe names and case-tag grouping stay unchanged.

Run-label tags use JavaScript property order: array-index keys sort numerically, then other keys keep insertion order (`01` and `4294967295` are not array indices).

Trial rates describe observed trials, not equally sampled cases. When `early_stop=True` and `trials > 1`, tags include `trialkit.trials.sampling=adaptive` and `trialkit.trials.interval=inappropriate for adaptive sampling; descriptive observed-trial fraction only`. Trial Wilson bounds, including tag-group bounds, are nominal arithmetic and inappropriate for inference under that adaptive schedule. Case metrics stay unchanged; use `early_stop=False` for fixed trial sampling.

Values go out unchanged. MLflow limits param values to 6,000 characters and tag values to 8,000; depending on the server and its version, it truncates a longer value or rejects the whole batch. The reporter sends no trial log attachments, expected values, config contents or trial metrics: keep JSON Lines for these.

`runs/create` and `runs/log-batch` requests stay within 1,000,000 encoded bytes, including their envelopes. Creation receives the tag prefix that fits, up to 100 tags; remaining tags go with initial params through bounded batches. Each log batch has at most 1000 metrics, 100 params, 100 tags and 1000 total entries. The reporter serializes each entry once and preserves each kind's order without copying the remaining run. An envelope or single entry that cannot fit raises an error; shorten the named fields or value.

## Traces

The application creates and exports its own MLflow trace. Set `ctx.trace_id` to its string id, and the reporter sends one assessment for each score after the run ends; the reason of a scorer is the rationale. Flush the tracing exporter before the task returns, or upload the JSON Lines file after the trace arrives. A trial without a trace id still counts in the metrics and has no assessment. An error trial gets an error assessment, not a failing score. Unity Catalog trace ids (`trace:/…`) are not supported.

Assessment times normalize lowercase `t` and `z` to protobuf's uppercase separators. Numeric timezone offsets and every fractional digit stay unchanged.

## `upload_jsonl(paths, ...)`

`await upload_jsonl(paths, *, host, token=None, experiment_id=None, experiment_name=None, run_name=None, request_timeout_ms=30_000, transport=None)` sends completed runs with the mapping of the reporter. `paths` is a list or tuple of files and directories (strings or path-like objects). [`read_runs`](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#reading-json-lines-files) searches directories recursively for `.jsonl` files, sorts the paths and reads each file once. A given `run_name` names every uploaded run.

`UploadResult.runs` is a tuple of `UploadedRun(run_id, mlflow_run_id)`, and `UploadResult.skipped` is a tuple of `Skipped(file, reason)`. The upload skips an incomplete run, a run that an earlier file already sent, an empty or unusable file, and a whole file that has a bad line (a run could miss that line). It does not look for existing MLflow runs, so uploading a file twice makes two runs.

Before any request for a completed run, the uploader checks mapped field types, matches summary case and check counts to distinct completion events, and matches every case's pass/fail/error counts to its observed trial completions. Every case with an observed `TrialCompleted` needs `CaseCompleted`, even if the summary omits it. Each case needs `CaseStarted` unless skipped before starting with no observed trials. Skipped trials may have no completion event. An inconsistent run is skipped with its file and event diagnostic. Early-stopped histories and unknown optional fields remain accepted.

The uploader validates JSONL structure (event order, uniqueness, counts and presence), not verdict policies: it rejects trials after case completion, duplicate completed trial numbers within a case, and pass/fail cases with no counted trial verdict, without recomputing case outcomes.

## `load_prompt(...)`

`await load_prompt(*, host, name, alias=None, version=None, token=None, request_timeout_ms=30_000, transport=None)` reads a prompt from an open-source MLflow Prompt Registry. Put the returned `Prompt` in the `config` of a run to record what you tested.

- `host` and `name` are required: the tracking server URL and the registered prompt name. `token`, `request_timeout_ms` and `transport` are the options above.
- Give exactly one of `alias` and `version`. `version` is an integer from 1 to 2^53−1. An alias, such as `production`, resolves to a version at call time; MLflow reserves `latest` for the highest version.

`Prompt` is a dict with `template` (text, or a list of chat messages), `version` (int) and `uri` (`prompts:/<name>/<version>`); placeholders are not filled. Requests and limits match [`loadPrompt`](https://github.com/lzehrung/trialkit/blob/main/packages/report-mlflow/README.md).

An explicit-version response must match that version. A returned prompt name must match the requested name for both version and alias lookups. A mismatch raises `InfrastructureError`, never a usable prompt. An alias records its resolved version without assuming a number before lookup.

Both JSON parse sites reject `NaN`, `Infinity` and `-Infinity`, including nested values. Malformed HTTP JSON raises `InfrastructureError`; malformed embedded chat text raises `RuntimeError`.

## Databricks

Use the workspace URL as `host`, without a UI path or an `?o=` query. Authenticate with a personal access token or a service-principal OAuth token. Give an experiment id, or a workspace path such as `/Shared/trialkit-evals` as `experiment_name`; its folder must exist. A short-lived OAuth token needs a token function that caches and refreshes it, because the reporter calls the function for every request. `load_prompt` reads the open-source registry, not Unity Catalog prompts.

## Errors

- A wrong option raises `TypeError` (a wrong type, or a missing or doubled `experiment_id` and `experiment_name`, or `alias` and `version`) or `ValueError` (a `request_timeout_ms` or `version` that is not an integer in range), before any request.
- Request failures, non-2xx replies and unreadable required responses raise `InfrastructureError`. The message never includes the token, and it shows the start of the reply of the server. Nothing is retried, and no redirect is followed: a 3xx reply is an error, so give the final URL as `host`.
- A failed live reporter is recorded in `RunResult.reporter_errors` and gets no more events of that run. A failure before the MLflow run exists leaves no run; one after it exists and before it is marked `FINISHED` marks it `FAILED`. The next run tries a failed experiment lookup again. A deleted experiment that `experiment_name` finds raises `RuntimeError`: restore it or use another name.
- Assessments go last. When the server answers one with an HTTP error, the reporter still sends the others, then raises one `InfrastructureError` whose `__cause__` is an `ExceptionGroup` of the failures. With no response or a timeout, it stops at the first such failure. The run stays `FINISHED` with its metrics.
- `upload_jsonl` raises `FileNotFoundError` for a missing path. A failed request raises `RuntimeError` (`upload_jsonl: <file>: …`) with the `InfrastructureError` as its `__cause__`; earlier uploads stay in MLflow.
- `load_prompt` raises `RuntimeError` for a registered model that is not a prompt, and for a missing or invalid template.

Token redaction includes decoded JSON strings, percent-encoded credentials (either hex case), form-encoded spaces and nested transport causes. It leaves unrelated encoded text unchanged and runs before the displayed response is clipped, including when the response is malformed JSON.

TypeScript's reporter-drain timeout provides the same run-scoped abandonment and bounded failure update. A late response cannot resume that run or close another run sharing the reporter.

Cancelling Python delivery after run creation removes local state and attempts a `FAILED` update before re-raising the original cancellation. This best-effort cleanup waits at most 250 ms, or the shorter request timeout. An unavailable server can still leave the remote run open.
