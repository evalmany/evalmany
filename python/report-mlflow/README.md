# trialkit-report-mlflow

A reporter and an uploader for MLflow. The reporter sends each run of an eval to an MLflow tracking server: one MLflow run with tags, params and metrics, and feedback assessments on the traces of the trials. The uploader sends finished JSON Lines files in the same way. Both work with an open-source tracking server and with Databricks-managed MLflow. `load_prompt` reads a prompt from the MLflow Prompt Registry, for the `config` of a run. It is the Python twin of [`@trialkit/report-mlflow`](https://github.com/lzehrung/trialkit/blob/main/packages/report-mlflow/README.md).

Pre-release: nothing is published yet.

- No third-party dependencies. It calls the MLflow REST API with `urllib` from the standard library. It does not use the `mlflow` package or the MLflow tracing SDK. It never starts a trace and never registers a tracer provider.
- Python 3.11 or later. It depends on `trialkit-core` only.
- Async: the reporter works with `run_eval`, and `upload_jsonl` is a coroutine function. A request runs in a worker thread, so it never blocks the event loop.
- Typed: the package has `py.typed`, and `mypy --strict` passes.
- Design: [docs/design.md](https://github.com/lzehrung/trialkit/blob/main/docs/design.md), section 11.

## Install

```sh
pip install trialkit-report-mlflow
```

The distribution is `trialkit-report-mlflow`. You import it as `trialkit.report_mlflow`.

## Example

Start a tracking server with `mlflow server`. Then give the reporter to `run_eval`:

```python
import asyncio

from trialkit.core import run_eval
from trialkit.report_mlflow import mlflow_reporter

from triage_eval import definition  # your EvalDefinition

reporter = mlflow_reporter(host="http://localhost:5000", experiment_name="triage-evals")
result = asyncio.run(
    run_eval(
        definition,
        labels={"model": "openai:gpt-5-mini", "prompt": "triage@3"},
        reporters=[reporter],
    )
)
```

The reporter makes one MLflow run in the experiment `triage-evals`. It creates the experiment when no experiment has this name. In the MLflow UI, each run of the eval is one row. Each label is a tag, and each pass rate is a metric. Keep the JSON Lines file too: it is the canonical record.

```python
from trialkit.core import jsonl_file

reporters = [jsonl_file(dir="eval-results"), reporter]
```

To find the runs of one eval in the MLflow UI, filter by tag. A name with a dot needs backticks:

```text
tags.`trialkit.eval` = 'triage' and metrics.`cases.pass_rate` > 0.9
```

## Options

`mlflow_reporter(...)` and `upload_jsonl(paths, ...)` take the same options, as keywords.

```python
def mlflow_reporter(
    *, host, token=None, experiment_id=None, experiment_name=None, run_name=None,
    request_timeout_ms=30_000, transport=None,
) -> Reporter
```

| Option               | Meaning                                                                                                                                                                                                                                                  | Default                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `host`               | The URL of the tracking server or of the Databricks workspace, for example `http://localhost:5000` or `https://dbc-a1b2345c-d6e7.cloud.databricks.com`. It has no query and no fragment. It can have a path.                                             | required                                                                  |
| `experiment_id`      | The id of an existing experiment. Give this option or `experiment_name`, not both.                                                                                                                                                                       | required when `experiment_name` is not set                                |
| `experiment_name`    | The name of the experiment. The reporter uses the experiment that has this name, and creates it when there is none. On Databricks the name is a workspace path, such as `/Shared/trialkit-evals`.                                                        | required when `experiment_id` is not set                                  |
| `token`              | A string, or a function that returns a string (a coroutine function is also good). It is sent as `Authorization: Bearer <token>`. The reporter calls a function before each request, in a worker thread, and keeps no result.                            | no `Authorization` header                                                 |
| `run_name`           | The name of each MLflow run.                                                                                                                                                                                                                             | `<eval name> <time>`, with the time of the `RunStarted` event in ISO 8601 |
| `request_timeout_ms` | The time that one request may take, in milliseconds: an integer from 1 to 2147483647, or a whole number such as `60000.0`. It covers the call of the token function, the call of the transport and the reading of the reply body. See [Errors](#errors). | 30000                                                                     |
| `transport`          | The function that sends one request. Use it to add retries, a proxy or another header, or to test with a fake. See [Transport](#transport).                                                                                                              | a function that uses `urllib.request`                                     |

The reporter checks the options when you call it. Each option that has a default also takes `None` for that default. An option that is wrong raises a `TypeError` that names the option and the value. A `request_timeout_ms` that is not an integer from 1 to 2147483647, or a whole number such as `60000.0`, raises a `ValueError`. A call that has both `experiment_id` and `experiment_name`, or neither, raises a `TypeError`.

## `mlflow_reporter(...)`

Returns a reporter for the `reporters` option of `run_eval` and `start_run`. The reporter keeps its state for each run. One reporter can serve several runs, also at the same time. It looks up the experiment once for all of them.

The reporter keeps what it needs while a run goes on, and sends it when the run completes. These are the requests, in order:

| When                                  | Request                                              | What it does                                                           |
| ------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------- |
| The first run, with `experiment_name` | `GET /api/2.0/mlflow/experiments/get-by-name`        | Finds the experiment.                                                  |
|                                       | `POST /api/2.0/mlflow/experiments/create`            | Creates it, when there is none.                                        |
| `RunStarted`                          | `POST /api/2.0/mlflow/runs/create`                   | Makes the MLflow run, with its tags.                                   |
|                                       | `POST /api/2.0/mlflow/runs/log-batch`                | Logs the params.                                                       |
| `RunCompleted`                        | `POST /api/2.0/mlflow/runs/log-batch`                | Logs the metrics, the tags of the end, and the params of the judges.   |
|                                       | `POST /api/2.0/mlflow/runs/update`                   | Sets the status `FINISHED` and the end time.                           |
|                                       | `POST /api/3.0/mlflow/traces/{trace_id}/assessments` | Adds the assessments of each trial that has a trace, one request each. |

If another process creates the experiment between the lookup and the create, the create fails with `RESOURCE_ALREADY_EXISTS` (or `ALREADY_EXISTS`). The reporter then looks the experiment up again. An experiment that was deleted is an error (`RuntimeError`), because MLflow cannot make a run in it.

The reporter has no `close()`. It ends the state of a run at the `RunCompleted` event.

## Transport

A transport is a function from an `HttpRequest` to an `HttpResponse`. It may be a plain function or a coroutine function. The reporter calls a plain function in a worker thread, so a slow request does not block the event loop. The thread is a daemon thread, and the function sees the context variables of the caller.

```python
@dataclass(frozen=True)
class HttpRequest:
    method: str  # "GET" or "POST"
    url: str  # the host, the path of the endpoint and, for a GET, the query
    headers: Mapping[str, str]  # the names are in lower case; not in the repr
    body: bytes | None  # the JSON as UTF-8 bytes for a POST, None for a GET
    timeout: float  # seconds: request_timeout_ms / 1000


@dataclass(frozen=True)
class HttpResponse:
    status: int  # any status: the reporter turns a status that is not 2xx into an error
    body: bytes = b""  # the whole body
```

The header names are `accept`, and `authorization` and `content-type` when they apply. The `repr` of an `HttpRequest` leaves out the `headers`, because `authorization` has the token. A transport that logs `repr(request)`, or a failed `assert` that shows a request, does not print the token. The headers are still in the request, and `==` still compares them. The transport returns the reply for any status. It raises when there is no reply (no connection, a time out). The reporter makes the error message from the raised error. The function must stop the request when `request.timeout` passes. The reporter stops waiting at that time, but it cannot stop your function.

This transport sends each request with a session of `requests` and retries a failed connection once:

```python
import requests

from trialkit.report_mlflow import HttpRequest, HttpResponse, mlflow_reporter

session = requests.Session()


def transport(request: HttpRequest) -> HttpResponse:
    for attempt in (1, 2):
        try:
            reply = session.request(
                request.method,
                request.url,
                headers=dict(request.headers),
                data=request.body,
                timeout=request.timeout,
            )
            return HttpResponse(reply.status_code, reply.content)
        except requests.ConnectionError:
            if attempt == 2:
                raise
    raise AssertionError("unreachable")


reporter = mlflow_reporter(host="http://localhost:5000", experiment_id="7", transport=transport)
```

The default transport uses `urllib.request`. It follows the proxy settings of the environment (`HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`), as `urllib` does. It makes one connection for each request. It follows no redirect: a 3xx reply is returned as the reply, so the token is not sent to the address in the `Location` header. For a client certificate, a session, retries or another proxy rule, give a transport.

## What it sends

A _run_ is one run of an eval. An _MLflow run_ is the record that the reporter makes for it. The mapping is the one of the TypeScript package, and the files in [`spec/fixtures/mlflow`](https://github.com/lzehrung/trialkit/tree/main/spec/fixtures/mlflow) pin it.

### The MLflow run

| MLflow field | Value                                                                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Experiment   | The `experiment_id`, or the experiment that has the `experiment_name`.                                                                                         |
| Name         | The `run_name` option, or `<eval name> <time>`.                                                                                                                |
| Start time   | The time of the `RunStarted` event.                                                                                                                            |
| End time     | The time of the `RunCompleted` event.                                                                                                                          |
| Status       | `RUNNING` when the run starts, and `FINISHED` when it completes. `FAILED` when an error stops the reporter before the run is complete (see [Errors](#errors)). |

A run that stopped early (see the tag `trialkit.stopped_by`) is still `FINISHED`. The run did what it could, and its metrics are complete. Read `trialkit.ok` and `trialkit.stopped_by` to tell a complete run from a stopped one.

### Tags

| Tag                     | Value                                                                                                                                    | Set when       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `trialkit.eval`         | The eval name.                                                                                                                           | the run starts |
| `trialkit.run_id`       | The run id: the same id as in the JSON Lines file.                                                                                       | the run starts |
| `trialkit.dataset.hash` | The dataset hash.                                                                                                                        | the run starts |
| `trialkit.label.<key>`  | The value of each run label (the `labels` option of `run_eval`).                                                                         | the run starts |
| `trialkit.ok`           | `true` or `false`: the `ok` of the run summary.                                                                                          | the run ends   |
| `trialkit.stopped_by`   | The `stoppedBy` of the run summary, for example `tokenBudget` or `signal`. The tag is there only when something kept work from starting. | the run ends   |

### Params

| Param                                                                          | Value                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dataset.id`                                                                   | The dataset id.                                                                                                                                                                                                                                                                                          |
| `policy.trials`, `policy.earlyStop`, `policy.errorRetries`                     | The trial policy of the run. A flag is `true` or `false`.                                                                                                                                                                                                                                                |
| `policy.verdict`                                                               | `all`, `majority` or `atLeast:<n>`.                                                                                                                                                                                                                                                                      |
| `library.name`, `library.version`                                              | The library that ran the eval, for example `trialkit-core` and its version.                                                                                                                                                                                                                              |
| `judge.<scorer>.model`, `judge.<scorer>.template`, `judge.<scorer>.promptHash` | The model, the template and the prompt hash of a judge. They come from `data["judge"]` of the first score of each scorer that has a dict `data["judge"]`. The reporter logs them when the run completes. `replyModel` is not logged. The scorer name is made safe and kept unique (see [Names](#names)). |

A param never changes in MLflow. Runs with another judge template, prompt hash or model therefore show it in the params, and you can see why their verdicts differ.

### Metrics

All metrics have the step 0 and the time of the `RunCompleted` event.

| Metric                                                    | Value                                                                                                                      |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `cases.<outcome>`                                         | The number of cases for each outcome: `pass`, `fail`, `error`, `skip`, `xfail` and `xpass`.                                |
| `checks.<outcome>`                                        | The number of set checks for each outcome: `pass`, `fail`, `error` and `skip`.                                             |
| `tokens.input`, `tokens.output`                           | The tokens of all trials of the run. A count that the summary does not have is left out.                                   |
| `cases.pass_rate`                                         | The cases that passed, divided by the cases that ended in `pass` or `fail`.                                                |
| `trials.pass_rate`                                        | The trials that passed, divided by the trials that passed or failed, in the same cases. Trials in `error` are not counted. |
| `cases.pass_rate.low`, `cases.pass_rate.high`             | The bounds of the 95% Wilson interval of the case pass rate.                                                               |
| `trials.pass_rate.low`, `trials.pass_rate.high`           | The bounds of the 95% Wilson interval of the trial pass rate.                                                              |
| `tag.<tag>.cases.pass_rate`, `tag.<tag>.trials.pass_rate` | The same rates for the cases that have the tag. Each has `.low` and `.high`.                                               |

The rates count the cases and trials in the way that `pass_rates()` of `trialkit.core` counts them: `error`, `skip`, `xfail` and `xpass` cases are not in a rate. The interval comes from `wilson()` of `trialkit.core`. A rate over no case or no trial is not logged. A case that was skipped before it ran has no `CaseStarted` event, so it has no tags.

### Names

MLflow accepts only some characters in the key of a metric, a param and a tag. The reporter makes these keys from your labels, case tags and scorer names. In each part that comes from you, it replaces every character other than a letter, a digit, `_`, `-`, `.` or a space with `_`. This includes `/` and `:`. A letter or digit of any script is kept. The Unicode tables of your Python decide what a letter is. For example, the case tag `c++/edge case` gives the metric `tag.c___edge case.cases.pass_rate`.

Two tags that become the same key share one set of metrics, and a case counts once in it.

MLflow refuses a key of more than 250 characters. The real server also refuses a batch that has one param key twice. The reporter keeps both rules:

- The part of a key that comes from you is shortened when the whole key would be longer than 250 characters.
- When two label keys, or two scorer names, give the same safe key, the first keeps it, and the others get `_` and 8 hexadecimal digits at the end. A shortened name ends in the same `_` and 8 digits.
- The digits are a hash of the original name, so the same name gives the same key in every run. For example, the scorers `helpful/v1` and `helpful:v1` give the params `judge.helpful_v1.model` and `judge.helpful_v1_6bb5e138.model`.

The length, the hash and the order of these keys are those of JavaScript, in UTF-16 code units, so that the TypeScript package and this package give the same key for the same name. A cut never splits a character that is outside the basic plane.

### Assessments

The reporter adds one feedback assessment for each score of each trial that has a trace id. `POST /api/3.0/mlflow/traces/{trace_id}/assessments` takes the assessment. The trace id is `trace_id` of the trial context, and it is encoded in the path.

| Field                             | Value                                                                                                                                                 |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assessment_name`                 | The scorer name, as it is.                                                                                                                            |
| `source.source_type`              | `LLM_JUDGE` when `data["judge"]` of the score is a dict, for example the score of a judge. Otherwise `CODE`.                                          |
| `source.source_id`                | `<scorer name>@<scorer version>`.                                                                                                                     |
| `feedback.value`                  | The score value, from 0 to 1.                                                                                                                         |
| `rationale`                       | The reason of the score. There is no `rationale` when the score has no reason.                                                                        |
| `metadata`                        | `mlflow.assessment.sourceRunId` (the MLflow run id), `trialkit.run_id`, `trialkit.case_id`, `trialkit.trial` and `trialkit.pass` (`true` or `false`). |
| `create_time`, `last_update_time` | The time of the `TrialCompleted` event.                                                                                                               |

A trial that ended in `error` has no scores. When it has a trace id, it gets one assessment instead:

| Field             | Value                                                                                                                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assessment_name` | `trialkit_error`.                                                                                                                                                                                  |
| `source`          | `CODE`, with the id `<library name>@<library version>`.                                                                                                                                            |
| `feedback`        | No value. It has an `error`: `error_code` is the class name of the error, `error_message` is the message, and `stack_trace` is the first 1000 characters of the traceback, as MLflow documents it. |
| `metadata`        | The same as above, without `trialkit.pass`: an error is not a fail.                                                                                                                                |

A trial without a trace id counts in the metrics. It gets no assessment.

## Traces

The reporter never makes a trace. Your app makes the traces with MLflow tracing. The task puts the trace id on the trial context:

```python
from trialkit.core import EvalCase, ScoreValue, TrialContext, scorer


def task(question: str, ctx: TrialContext) -> str:
    # answer_with_trace is your code: it returns the answer and the MLflow trace id.
    answer, trace_id = answer_with_trace(question)
    ctx.trace_id = trace_id
    return answer
```

The scorer returns a `reason`. MLflow shows it as the rationale of the assessment:

```python
@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed, f"expected {case.expected}, got {output}")
```

The reporter sends the assessments after the run is finished, so that your tracing has had the whole run to send its traces. The trace must exist on the server when the reporter sends its assessment. Tracing exporters often work in the background. Flush the exporter before the task returns, or upload the JSON Lines file after the run.

When the server answers an assessment with an error, for example `404` for a trace that it does not know, the reporter sends the other assessments anyway. At the end it raises one `InfrastructureError`: `mlflow: 11 of 13 assessments were not sent. The first error: ...`. Its `__cause__` is an `ExceptionGroup` with each failure.

When there is no answer at all (the server is not reachable, or the request timed out), the reporter stops after the first such failure, because every other request would wait as long. The error then counts the assessments that it did not try as not sent. In both cases the MLflow run stays `FINISHED`, and its metrics are complete.

The endpoint is the one of MLflow 3 for a trace in an experiment (`/api/3.0/...`, a trace id such as `tr-4482fede...`). Databricks can also store traces in a Unity Catalog schema. The id of such a trace starts with `trace:/`, and MLflow uses another endpoint for it. The reporter does not support these traces.

## `upload_jsonl(paths, ...)`

```python
async def upload_jsonl(
    paths, *, host, token=None, experiment_id=None, experiment_name=None, run_name=None,
    request_timeout_ms=30_000, transport=None,
) -> UploadResult
```

It sends the runs in finished JSON Lines files, for example the files that `jsonl_file` of `trialkit.core` wrote. It uses the same code as the reporter, so a run from a file gives the same MLflow run as a live run. The options are those of `mlflow_reporter`.

```python
import asyncio

from trialkit.report_mlflow import upload_jsonl

result = asyncio.run(
    upload_jsonl(["eval-results"], host="http://localhost:5000", experiment_name="triage-evals")
)
for skipped in result.skipped:
    print(f"skipped {skipped.file}: {skipped.reason}")
```

`paths` is a list or a tuple of files and directories, as text or as path objects. For a directory, the upload reads the `.jsonl` files under it, at any depth. It sends the files in the order of their paths, and the runs of a file in the order of the file. A file that you name twice is read once.

It returns an `UploadResult`:

- `runs`: a tuple of `UploadedRun(run_id, mlflow_run_id)` for each run that it sent. `run_id` is the run id of the file. `mlflow_run_id` is the id of the MLflow run.
- `skipped`: a tuple of `Skipped(file, reason)` for each file, and each run in a file, that it did not send.

| Reason                                                  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run <id> did not finish: it has no RunCompleted event` | The run stopped before its end, for example when the process crashed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `run <id> has no RunStarted event`                      | The file does not have the start of the run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `run <id> is also in <file>`                            | An earlier file has the same run, for example a copy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `the file is empty`                                     | The file has no line with content.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `cannot read the file (<message>)`                      | The file system refuses the file, for example with a permission error.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `line <n>: <reason>`                                    | The file has a line that the reader cannot use. The upload skips the whole file, because a run could miss that line. The reasons: `invalid JSON` (at the last line of a file, `invalid JSON (the line is cut off, or the file is not JSON Lines)`), `invalid JSON: nested deeper than 500 levels`, `not a trialkit event`, `schemaVersion <v> is not supported`, `no run id`, `<type> has no <fields>`, `an event after RunCompleted of run <id>` (a file that holds its run twice) and `RunStarted is not the first event of run <id>`. |

A path that does not exist (`FileNotFoundError`), a wrong option and a failed request raise. The message of a failed request starts with `upload_jsonl: <file>:`, it is a `RuntimeError`, and the error behind it is its `__cause__`. The runs that the upload sent before the error stay in MLflow.

The upload does not check whether MLflow already has a run. If you send a file twice, MLflow has two runs. The `run_name` option applies to every run that the upload sends, so leave it out when you send more than one run.

`upload_jsonl` reads the files with `read_runs` of `trialkit.core` (see the [core README](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#reading-json-lines-files)). It follows `readRuns` of `@trialkit/core/node` rule by rule: the same runs and the same reasons for the same file, so that two readers of one file format cannot disagree.

## `load_prompt(...)`

```python
async def load_prompt(
    *, host, name, alias=None, version=None, token=None,
    request_timeout_ms=30_000, transport=None,
) -> Prompt
```

Reads one version of a prompt from the MLflow Prompt Registry of an open-source tracking server, and returns a `Prompt`: a plain `dict` with `template`, `version` and `uri`. Put it in the `config` of a run, and the run records which prompt it ran. An alias such as `production` can move to another version. A version never changes, so `version` and `uri` say what the call loaded.

```python
import asyncio

from trialkit.core import run_eval
from trialkit.report_mlflow import load_prompt, mlflow_reporter

from triage_eval import definition  # your EvalDefinition

HOST = "http://localhost:5000"


async def main() -> None:
    prompt = await load_prompt(host=HOST, name="triage", alias="production")
    # {"template": "Classify {{ticket}}.", "version": 2, "uri": "prompts:/triage/2"}
    await run_eval(
        definition,
        config={"prompt": prompt},
        reporters=[mlflow_reporter(host=HOST, experiment_name="triage-evals")],
    )


asyncio.run(main())
```

| Option                                             | Meaning                                                                                                                                      | Default                            |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `name`                                             | The name of the prompt in the registry.                                                                                                      | required                           |
| `alias`                                            | The alias of a version, for example `production`. MLflow reserves `latest` for the highest version. Give this option or `version`, not both. | required when `version` is not set |
| `version`                                          | The version number: an integer from 1, or a whole number such as `2.0`.                                                                      | required when `alias` is not set   |
| `host`, `token`, `request_timeout_ms`, `transport` | The same as the options of `mlflow_reporter` (see [Options](#options)).                                                                      | as there                           |

`load_prompt` checks every option before it sends a request. It needs `host` and `name` as keywords.

The `Prompt` has these keys:

| Key        | Value                                                                                                                                                                       |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `template` | The text of a text prompt. For a chat prompt, the list of its messages: dicts with a `role` and a `content`. The `{{variable}}` placeholders stay in it: nothing is filled. |
| `version`  | The version number, an `int`. With `alias`, it is the version that the alias pointed to when the call ran.                                                                  |
| `uri`      | `prompts:/<name>/<version>`: the URI that MLflow gives this version.                                                                                                        |

The requests, the tags that make a model version a prompt, and the limits are those of [`loadPrompt`](https://github.com/lzehrung/trialkit/blob/main/packages/report-mlflow/README.md#loadpromptoptions) in the TypeScript package. The file [`spec/fixtures/mlflow-prompts.json`](https://github.com/lzehrung/trialkit/blob/main/spec/fixtures/mlflow-prompts.json) pins what both packages send and what they make of a reply.

`load_prompt` raises:

| Case                                                                                                                                                            | It raises                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A wrong option                                                                                                                                                  | A `TypeError` that names the option and the value, before any request. A `version` or a `request_timeout_ms` that is not an integer in its range gives a `ValueError`. |
| A request that fails: a status that is not 2xx, a transport that raises, a request that takes too long, a reply that is not JSON or has no valid version number | An `InfrastructureError`, as for the reporter (see [Errors](#errors)). A version that does not exist gives 404. MLflow answers an alias that does not exist with 400.  |
| A name that is a registered model and not a prompt, a version that has no template, and a chat prompt whose template is not a list of messages                  | A `RuntimeError`. It is no infrastructure error.                                                                                                                       |

`load_prompt` never retries. A `transport` that retries is the hook (see [Transport](#transport)).

## Databricks

The same code works with Databricks-managed MLflow. You give the workspace URL and the authentication.

1. **Host.** Use the workspace URL, for example `https://dbc-a1b2345c-d6e7.cloud.databricks.com`. Do not copy the URL of a page of the UI: `host` has no path and no `?o=` part. See [workspace URL](https://docs.databricks.com/aws/en/workspace/workspace-details).
2. **Token.** Use a personal access token, or an OAuth token of a service principal. The reporter sends it as a bearer token. See [personal access tokens](https://docs.databricks.com/aws/en/dev-tools/auth/pat).
3. **Experiment.** Use `experiment_name` with a workspace path, such as `/Shared/trialkit-evals` or `/Users/<you>/trialkit-evals`. The reporter creates the experiment when there is none, and the folder of the path must exist. Or use `experiment_id` for an experiment that you made in the UI. See [experiments](https://docs.databricks.com/aws/en/mlflow/experiments).

With a personal access token:

```python
import os

from trialkit.report_mlflow import mlflow_reporter

reporter = mlflow_reporter(
    host="https://dbc-a1b2345c-d6e7.cloud.databricks.com",
    token=os.environ["DATABRICKS_TOKEN"],
    experiment_name="/Shared/trialkit-evals",
)
```

An OAuth token of a service principal lasts one hour. Give `token` a function. The reporter calls it before each request, in a worker thread, and does not keep the result, so the function must keep the token until it expires. The function may block: it runs in a worker thread. This function does that. The request is the one that the [OAuth M2M documentation](https://docs.databricks.com/aws/en/dev-tools/auth/oauth-m2m) describes:

```python
import base64
import json
import os
import threading
import time
import urllib.parse
import urllib.request

from trialkit.report_mlflow import mlflow_reporter

HOST = "https://dbc-a1b2345c-d6e7.cloud.databricks.com"
_lock = threading.Lock()
_cached: tuple[str, float] | None = None  # the token, and when it expires


def token() -> str:
    global _cached
    with _lock:
        if _cached is not None and _cached[1] - time.time() > 60:
            return _cached[0]
        credentials = (
            f"{os.environ['DATABRICKS_CLIENT_ID']}:{os.environ['DATABRICKS_CLIENT_SECRET']}"
        )
        request = urllib.request.Request(
            f"{HOST}/oidc/v1/token",
            data=urllib.parse.urlencode(
                {"grant_type": "client_credentials", "scope": "all-apis"}
            ).encode(),
            headers={"authorization": "Basic " + base64.b64encode(credentials.encode()).decode()},
        )
        with urllib.request.urlopen(request, timeout=30) as reply:
            body = json.load(reply)
        _cached = (body["access_token"], time.time() + body["expires_in"])
        return _cached[0]


reporter = mlflow_reporter(host=HOST, token=token, experiment_name="/Shared/trialkit-evals")
```

A token function that raises makes the reporter fail with that error. A function that returns an empty string makes it fail with a `TypeError`. The time limit covers the token function too: a function that does not return in time makes the request fail with `no reply within <n> ms`.

## Errors

The reporter raises on an infrastructure problem. Core records the error in `RunResult.reporter_errors`, gives the reporter no more events of that run, and never changes an outcome.

A request that fails raises an `InfrastructureError` (see `is_infrastructure_error` in `trialkit.core`):

- The server answers with a status that is not 2xx: `mlflow: POST /api/2.0/mlflow/runs/log-batch returned 500: {"error_code": "INTERNAL_ERROR", ...}`. The message has the method, the path, the status and the first 300 characters of the body. It never has the token.
- The transport raises, for example when the server is not reachable: `mlflow: POST /api/2.0/mlflow/runs/create failed: <urlopen error ...>`. The original error is the `__cause__`. An error without a message gives its class name.
- The reply is not JSON, for example the login page of a proxy, or the reply has no run id.

What the MLflow run shows after an error:

| The error happens                                            | The MLflow run                                                             |
| ------------------------------------------------------------ | -------------------------------------------------------------------------- |
| Before the MLflow run exists (the experiment, `runs/create`) | There is none.                                                             |
| After the MLflow run exists, before its metrics are logged   | `FAILED`, with an end time. The params stay. There are no metrics.         |
| While the assessments are sent                               | `FINISHED`, with all its metrics. The assessments that failed are missing. |

The reporter does not retry a request. Give the `transport` option a function that does, if your server needs it. A lookup of the experiment that failed is not kept: the next run tries again.

Each request has a time limit, the option `request_timeout_ms` (default 30 seconds). A server that accepts a connection and never answers would hang the end of every eval run without it. The limit starts when the reporter calls the token function (if there is one), and it ends when the reply body is read. When it passes, the reporter stops waiting, and the request fails with `mlflow: <method> <path> failed: no reply within <n> ms`, like any other failed request. For a coroutine function, the reporter cancels it. For a plain function, the worker thread goes on until the function returns, and the reporter does not wait for it. The thread is a daemon thread, so it never keeps the process alive at its end. The default transport also gives the limit to the socket, so its thread ends with the request.

## Limits

`runs/log-batch` takes at most 1000 metrics, 100 params and 100 tags in one request, and at most 1000 of all three together. The reporter splits what it logs into requests that stay inside these limits, and keeps the order. `runs/create` gets the first 100 tags, and the others go in `log-batch`. A request is far below the 1 MB limit of MLflow, unless a label value is very long.

MLflow limits a key to 250 characters. A key that comes from your data and is longer is shortened (see [Names](#names)). MLflow documents 250 characters as the limit of a param value and a tag value. The open-source server accepts more, but another server may not.

## What it does not do

- It does not make traces. The assessments need traces that your app made.
- It does not upload the JSON Lines file as an artifact of the MLflow run, and it does not log datasets. The JSON Lines file stays the canonical record.
- It does not log the expected value of a case. The events do not have it.
- It does not retry (see [Errors](#errors)).
- It does not check whether a run is already in MLflow (see `upload_jsonl`).

## Parity with TypeScript

The two packages send the same requests for the same events. The files in [`spec/fixtures/mlflow`](https://github.com/lzehrung/trialkit/tree/main/spec/fixtures/mlflow) hold events and the requests that follow: the TypeScript test `parity.test.ts` and the Python test `tests/test_fixtures.py` read them, and `test_fixtures.py` also sends the events through `upload_jsonl`.

What differs, because Python is not JavaScript:

- Names are in `snake_case`: `experiment_id`, `request_timeout_ms`. The option `transport` takes the place of `fetch`: it gets one `HttpRequest` and returns an `HttpResponse`, and it has no `signal`.
- `upload_jsonl` is a coroutine function, as `uploadJsonl` returns a promise. It returns dataclasses, not plain objects.
- A `ValueError` takes the place of a `RangeError`, and an `ExceptionGroup` takes the place of an `AggregateError`.
- The default transport uses `urllib.request`. It follows the proxy settings of the environment, and it makes one connection for each request. It follows no redirect.
- A cut of a name or of a stack never leaves half a character that is outside the basic plane. JavaScript can.

## Status

The tests of this package run against an in-memory fake of the REST API, as the tests of the TypeScript package do. The fake refuses what the real server refuses: a call over a limit of `log-batch`, a key with a bad character or more than 250 characters, a changed param, a param key twice in one batch, a request to a trace that does not exist. Some tests put a local HTTP server on 127.0.0.1 in front of `urllib`, to test the transport and the redirects. No test calls a real server. The package was checked by hand against open-source MLflow 3.17.2 (runs, tags, params, metrics, CODE/LLM_JUDGE/error assessments on traces, batching, odd experiment names). Databricks is not yet checked.

Run the tests with `uv run pytest python/report-mlflow`, and the type check with `uv run mypy`.

## Sources

The endpoints and the bodies are the ones that the [TypeScript package](https://github.com/lzehrung/trialkit/blob/main/packages/report-mlflow/README.md#sources) lists, with the documents of MLflow and of Databricks for each call. `load_prompt` reads `GET /api/2.0/mlflow/model-versions/get` and `GET /api/2.0/mlflow/registered-models/alias`: see the sources in the TypeScript README.
