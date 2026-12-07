"""An in-memory MLflow tracking server: the part of the REST API that the reporter and
`load_prompt` use.

It is a transport for the reporter, and `MlflowHttpServer` puts it behind a real HTTP server on
127.0.0.1. It follows the rules of the real server that matter here (the limits of `log-batch`, the
characters and the length of a key, a param that never changes, a param key once in a batch, the
checks of the registry on a name, a version and an alias), so a request that the real server would
refuse fails in a test. Nothing leaves the process. It is the Python twin of `fake-mlflow.ts` in
`packages/report-mlflow/test`.
"""

from __future__ import annotations

import json
import math
import re
import threading
import urllib.parse
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import TracebackType
from typing import Any, Required, TypedDict

from trialkit.report_mlflow import HttpRequest, HttpResponse

Json = dict[str, Any]

HTTP_STATUS = {
    "INVALID_PARAMETER_VALUE": 400,
    "RESOURCE_ALREADY_EXISTS": 400,
    "ALREADY_EXISTS": 400,
    "UNAUTHENTICATED": 401,
    "RESOURCE_DOES_NOT_EXIST": 404,
    "ENDPOINT_NOT_FOUND": 404,
}

MAX_METRICS = 1000
MAX_PARAMS = 100
MAX_TAGS = 100
MAX_TOTAL = 1000
MAX_BYTES = 1_000_000
MAX_KEY = 250
MAX_PARAM_VALUE = 6000
MAX_TAG_VALUE = 8000

_TIME = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?(Z|[+-]\d\d:\d\d)")
# `_VALID_PARAM_AND_METRIC_NAMES` in `mlflow/utils/validation.py`.
_KEY = re.compile(r"[/\w.\- :]*")
_ASSESSMENTS = re.compile(r"/api/3\.0/mlflow/traces/([^/]+)/assessments")
# `_REGISTERED_MODEL_ALIAS_REGEX` in `mlflow/utils/validation.py`.
_ALIAS = re.compile(r"[\w\-]*")


@dataclass
class Call:
    """One request that reached the fake."""

    url: str
    method: str
    # The path without the query.
    path: str
    query: dict[str, str]
    # The header names are lower case.
    headers: dict[str, str]
    body: Any


@dataclass
class FakeExperiment:
    id: str
    name: str
    lifecycle: str = "active"


@dataclass
class FakeRun:
    id: str
    experiment_id: str
    name: str | None
    start_time: int | None
    status: str = "RUNNING"
    end_time: int | None = None
    tags: dict[str, str] = field(default_factory=dict)
    params: dict[str, str] = field(default_factory=dict)
    metrics: list[Json] = field(default_factory=list)


@dataclass
class FakeAssessment:
    trace_id: str
    assessment: Json


@dataclass
class FakeModelVersion:
    """A version of a registered model. A prompt is a registered model with prompt tags."""

    # From 1.
    version: int
    description: str | None
    tags: dict[str, str]


@dataclass
class FakeModel:
    name: str
    versions: list[FakeModelVersion] = field(default_factory=list)
    # The number of the version that each alias points to.
    aliases: dict[str, int] = field(default_factory=dict)


class VersionSeed(TypedDict, total=False):
    description: str
    tags: Mapping[str, str]


class ModelSeed(TypedDict, total=False):
    name: Required[str]
    versions: Sequence[VersionSeed]
    aliases: Mapping[str, int]


class Refusal(Exception):
    """The server refuses a request, with the error code of MLflow."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def json_reply(status: int, body: object) -> HttpResponse:
    return HttpResponse(status, json.dumps(body).encode("utf-8"))


def error_reply(code: str, message: str) -> HttpResponse:
    return json_reply(HTTP_STATUS.get(code, 500), {"error_code": code, "message": message})


Intercept = Callable[[Call, "FakeMlflow"], HttpResponse | None]


class FakeMlflow:
    """The server. `transport` is what `mlflow_reporter` takes as its `transport` option.

    - `experiments`: the experiments that exist, as `(id, name)`.
    - `models`: the registered models, which a prompt is too. A version gets its number from its
      place in the list, from 1. `aliases` maps an alias to the number of a version. Default: none.
    - `traces`: the traces that exist. An assessment on another trace gets 404. Default: every
      trace exists.
    - `prefix`: a path in front of `/api`, for a server behind a proxy. Default: none.
    - `token`: the token that the server needs. Default: the server needs none.
    - `truncate_long_values`: truncate values beyond MLflow's limits. Default: true.
    - `intercept`: sees each call first. A reply that it returns replaces the answer of the server.
    """

    def __init__(  # noqa: PLR0913 - the options of the fake server, one keyword for each
        self,
        *,
        experiments: Iterable[tuple[str, str]] = (),
        models: Iterable[ModelSeed] = (),
        traces: Iterable[str] | None = None,
        prefix: str = "",
        token: str | None = None,
        truncate_long_values: bool = True,
        intercept: Intercept | None = None,
    ) -> None:
        self.calls: list[Call] = []
        self.experiments: dict[str, FakeExperiment] = {
            id_: FakeExperiment(id_, name) for id_, name in experiments
        }
        self.models: dict[str, FakeModel] = {
            seed["name"]: FakeModel(
                seed["name"],
                [
                    FakeModelVersion(
                        number, version.get("description"), dict(version.get("tags", {}))
                    )
                    for number, version in enumerate(seed.get("versions", ()), start=1)
                ],
                dict(seed.get("aliases", {})),
            )
            for seed in models
        }
        self.runs: list[FakeRun] = []
        self.assessments: list[FakeAssessment] = []
        self._traces = None if traces is None else set(traces)
        self._prefix = prefix
        self._token = token
        self._truncate_long_values = truncate_long_values
        self._intercept = intercept
        # Requests of runs that go on at the same time come from several threads.
        self._lock = threading.RLock()

    def transport(self, request: HttpRequest) -> HttpResponse:
        parsed = urllib.parse.urlsplit(request.url)
        # A path outside the prefix reaches no endpoint.
        inside = parsed.path.startswith(f"{self._prefix}/api/")
        call = Call(
            url=request.url,
            method=request.method,
            path=parsed.path[len(self._prefix) :] if inside else f"outside:{parsed.path}",
            query=dict(urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)),
            headers={name.lower(): value for name, value in request.headers.items()},
            body=None if request.body is None else json.loads(request.body),
        )
        with self._lock:
            self.calls.append(call)
        if self._intercept is not None:
            replaced = self._intercept(call, self)
            if replaced is not None:
                return replaced
        with self._lock:
            try:
                size = len(request.body or b"")
                bounded = call.path in (
                    "/api/2.0/mlflow/runs/create",
                    "/api/2.0/mlflow/runs/log-batch",
                )
                if bounded and size > MAX_BYTES:
                    raise Refusal(
                        "INVALID_PARAMETER_VALUE",
                        f"A batch has at most {MAX_BYTES} bytes, got {size}",
                    )
                return json_reply(200, self._handle(call))
            except Refusal as refusal:
                return error_reply(refusal.code, str(refusal))

    # The routes.

    def _handle(self, call: Call) -> object:
        if self._token is not None and call.headers.get("authorization") != f"Bearer {self._token}":
            raise Refusal("UNAUTHENTICATED", "the token is missing or wrong")
        if call.method == "POST" and call.headers.get("content-type") != "application/json":
            raise Refusal(
                "INVALID_PARAMETER_VALUE", "a POST needs the content type application/json"
            )
        if call.method == "GET":
            return self._handle_get(call)
        if call.method == "POST":
            return self._handle_post(call, call.body or {})
        raise _no_endpoint(call)

    def _handle_get(self, call: Call) -> object:
        if call.path == "/api/2.0/mlflow/experiments/get-by-name":
            return self._get_experiment_by_name(call.query.get("experiment_name"))
        if call.path == "/api/2.0/mlflow/model-versions/get":
            return self._get_model_version(call.query)
        if call.path == "/api/2.0/mlflow/registered-models/alias":
            return self._get_model_version_by_alias(call.query)
        raise _no_endpoint(call)

    def _handle_post(self, call: Call, body: Json) -> object:
        if call.path == "/api/2.0/mlflow/experiments/create":
            return self._create_experiment(body)
        if call.path == "/api/2.0/mlflow/runs/create":
            return self._create_run(body)
        if call.path == "/api/2.0/mlflow/runs/log-batch":
            return self._log_batch(body)
        if call.path == "/api/2.0/mlflow/runs/update":
            return self._update_run(body)
        if call.path == "/api/2.0/mlflow/runs/search":
            return self._search_runs(body)
        assessment = _ASSESSMENTS.fullmatch(call.path)
        if assessment is not None:
            return self._create_assessment(urllib.parse.unquote(assessment[1]), body)
        raise _no_endpoint(call)

    def _get_experiment_by_name(self, name: str | None) -> Json:
        found = next((e for e in self.experiments.values() if e.name == name), None)
        if found is None:
            raise Refusal(
                "RESOURCE_DOES_NOT_EXIST", f"Could not find experiment with name '{name}'"
            )
        return {
            "experiment": {
                "experiment_id": found.id,
                "name": found.name,
                "lifecycle_stage": found.lifecycle,
            }
        }

    def _create_experiment(self, body: Json) -> Json:
        name = body.get("name")
        if not isinstance(name, str) or name.strip() == "":
            raise Refusal("INVALID_PARAMETER_VALUE", f"Invalid experiment name: '{name}'")
        if any(experiment.name == name for experiment in self.experiments.values()):
            raise Refusal("RESOURCE_ALREADY_EXISTS", f"Experiment '{name}' already exists.")
        id_ = str(100 + len(self.experiments))
        self.experiments[id_] = FakeExperiment(id_, name)
        return {"experiment_id": id_}

    def _create_run(self, body: Json) -> Json:
        experiment = self.experiments.get(str(body.get("experiment_id")))
        if experiment is None:
            raise Refusal(
                "RESOURCE_DOES_NOT_EXIST", f"No experiment with id {body.get('experiment_id')}"
            )
        if experiment.lifecycle != "active":
            raise Refusal(
                "INVALID_PARAMETER_VALUE", "Could not create run under non-active experiment"
            )
        run_name = body.get("run_name")
        start_time = body.get("start_time")
        run = FakeRun(
            id=f"run-{len(self.runs) + 1}",
            experiment_id=experiment.id,
            name=run_name if isinstance(run_name, str) else None,
            start_time=start_time if isinstance(start_time, int) else None,
        )
        tags = _array(body.get("tags"), "tags")
        if len(tags) > MAX_TAGS:
            raise Refusal("INVALID_PARAMETER_VALUE", f"A run starts with at most {MAX_TAGS} tags")
        for index, tag in enumerate(tags):
            key, value = _entry(
                tag, f"tags[{index}]", MAX_TAG_VALUE, truncate=self._truncate_long_values
            )
            run.tags[key] = value
        self.runs.append(run)
        return {"run": {"info": {"run_id": run.id, "experiment_id": run.experiment_id}}}

    def _log_batch(self, body: Json) -> Json:
        run = self._find_run(body.get("run_id"))
        metrics = _array(body.get("metrics"), "metrics")
        params = _array(body.get("params"), "params")
        tags = _array(body.get("tags"), "tags")
        total = len(metrics) + len(params) + len(tags)
        for what, count, limit in (
            ("metrics", len(metrics), MAX_METRICS),
            ("params", len(params), MAX_PARAMS),
            ("tags", len(tags), MAX_TAGS),
            ("metrics, params and tags", total, MAX_TOTAL),
        ):
            if count > limit:
                raise Refusal(
                    "INVALID_PARAMETER_VALUE", f"A batch has at most {limit} {what}, got {count}"
                )
        # Check everything first: the real server too refuses a bad batch.
        metric_entries = [_metric(metric, f"metrics[{i}]") for i, metric in enumerate(metrics)]
        param_entries = [
            _entry(param, f"params[{i}]", MAX_PARAM_VALUE, truncate=self._truncate_long_values)
            for i, param in enumerate(params)
        ]
        tag_entries = [
            _entry(tag, f"tags[{i}]", MAX_TAG_VALUE, truncate=self._truncate_long_values)
            for i, tag in enumerate(tags)
        ]
        # `_validate_param_keys_unique` in `mlflow/utils/validation.py`.
        keys: set[str] = set()
        for key, _ in param_entries:
            if key in keys:
                raise Refusal(
                    "INVALID_PARAMETER_VALUE",
                    f"Duplicate parameter keys have been submitted: '{key}'. "
                    "Please ensure all parameter keys are unique.",
                )
            keys.add(key)
        for key, value in param_entries:
            old = run.params.get(key)
            if old is not None and old != value:
                raise Refusal(
                    "INVALID_PARAMETER_VALUE",
                    "Changing param values is not allowed. "
                    f"Param with key='{key}' was already logged with value='{old}'",
                )
        run.metrics.extend(metric_entries)
        run.params.update(param_entries)
        run.tags.update(tag_entries)
        return {}

    def _update_run(self, body: Json) -> Json:
        run = self._find_run(body.get("run_id"))
        if body.get("status") not in ("RUNNING", "SCHEDULED", "FINISHED", "FAILED", "KILLED"):
            raise Refusal("INVALID_PARAMETER_VALUE", f"Invalid run status {body.get('status')}")
        run.status = str(body["status"])
        end_time = body.get("end_time")
        if isinstance(end_time, int):
            run.end_time = end_time
        return {"run_info": {"run_id": run.id, "status": run.status}}

    def _create_assessment(self, trace_id: str, body: Json) -> Json:
        if self._traces is not None and trace_id not in self._traces:
            raise Refusal(
                "RESOURCE_DOES_NOT_EXIST",
                f"Trace with ID '{trace_id}' not found. It may have been deleted.",
            )
        assessment = _object(body.get("assessment"), "assessment")
        name = assessment.get("assessment_name")
        if not isinstance(name, str) or name == "":
            raise Refusal("INVALID_PARAMETER_VALUE", f"Invalid assessment name {json.dumps(name)}")
        _check_source(_object(assessment.get("source"), "assessment.source"))
        _check_feedback(_object(assessment.get("feedback"), "assessment.feedback"))
        _check_metadata_and_times(assessment, trace_id)
        self.assessments.append(FakeAssessment(trace_id, assessment))
        return {"assessment": {**assessment, "assessment_id": f"a-{len(self.assessments)}"}}

    def _search_runs(self, body: Json) -> Json:
        """The part of `runs/search` that the uploader uses: one tag equality in the documented
        filter syntax, the active runs of the listed experiments, and the order by start time.
        Like the proto JSON of the real server, the reply has no `runs` field when nothing matches.
        """
        ids = _array(body.get("experiment_ids"), "experiment_ids")
        if not ids:
            raise Refusal("INVALID_PARAMETER_VALUE", "experiment_ids must list an experiment")
        match = _SEARCH_FILTER.fullmatch(str(body.get("filter", "")))
        if match is None:
            raise Refusal("INVALID_PARAMETER_VALUE", f"Invalid filter '{body.get('filter')}'")
        if body.get("run_view_type") != "ACTIVE_ONLY":
            raise Refusal("INVALID_PARAMETER_VALUE", "the fake searches ACTIVE_ONLY runs")
        limit = body.get("max_results")
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 50_000:
            raise Refusal("INVALID_PARAMETER_VALUE", f"Invalid max_results {limit}")
        order = _array(body.get("order_by"), "order_by")
        if len(order) > 1 or order not in ([], ["attributes.start_time ASC"]):
            raise Refusal("INVALID_PARAMETER_VALUE", "the fake orders by attributes.start_time ASC")
        key, value = match.groups()
        found = sorted(
            (run for run in self.runs if run.experiment_id in ids and run.tags.get(key) == value),
            key=lambda run: run.start_time or 0,
        )[:limit]
        runs = [
            {
                "info": {
                    "run_id": run.id,
                    "experiment_id": run.experiment_id,
                    "status": run.status,
                },
                "data": {"tags": [{"key": key, "value": value} for key, value in run.tags.items()]},
            }
            for run in found
        ]
        return {"runs": runs} if runs else {}

    def _find_run(self, id_: object) -> FakeRun:
        run = next((candidate for candidate in self.runs if candidate.id == id_), None)
        if run is None:
            raise Refusal("RESOURCE_DOES_NOT_EXIST", f"Run '{id_}' not found")
        return run

    def _find_model(self, name: str) -> FakeModel:
        model = self.models.get(name)
        if model is None:
            raise Refusal("RESOURCE_DOES_NOT_EXIST", f"Registered Model with name={name} not found")
        return model

    def _get_model_version(self, query: dict[str, str]) -> Json:
        name = _model_name(query)
        text = _parameter(query, "version")
        # `_validate_model_version`: Python's `int()`.
        try:
            number = int(text)
        except ValueError:
            raise Refusal(
                "INVALID_PARAMETER_VALUE", f"Parameter 'version' must be an integer, got '{text}'."
            ) from None
        model = self.models.get(name)
        version = None
        if model is not None:
            version = next((found for found in model.versions if found.version == number), None)
        if model is None or version is None:
            raise Refusal(
                "RESOURCE_DOES_NOT_EXIST",
                f"Model Version (name={name}, version={number}) not found",
            )
        return {"model_version": _model_version_json(model, version)}

    def _get_model_version_by_alias(self, query: dict[str, str]) -> Json:
        name = _model_name(query)
        alias = _parameter(query, "alias")
        # `_validate_alias_name`.
        if _ALIAS.fullmatch(alias) is None:
            raise Refusal(
                "INVALID_PARAMETER_VALUE",
                f"Invalid alias name: '{alias}'. "
                "Names may only contain alphanumerics, underscores (_), and dashes (-).",
            )
        model = self._find_model(name)
        if alias.lower() == "latest":
            # The reserved alias is the highest version.
            if not model.versions:
                raise Refusal(
                    "RESOURCE_DOES_NOT_EXIST", f"Latest version not found for model {name}."
                )
            return {"model_version": _model_version_json(model, model.versions[-1])}
        number = model.aliases.get(alias)
        version = next((found for found in model.versions if found.version == number), None)
        # The real server answers an alias that does not exist with 400, not with 404.
        if version is None:
            raise Refusal("INVALID_PARAMETER_VALUE", f"Registered model alias {alias} not found.")
        return {"model_version": _model_version_json(model, version)}


_SEARCH_FILTER = re.compile(r"tags\.`([^`]+)` = '([^']*)'")


def _no_endpoint(call: Call) -> Refusal:
    return Refusal("ENDPOINT_NOT_FOUND", f"no endpoint {call.method} {call.path}")


def _parameter(query: dict[str, str], name: str) -> str:
    """The first check of the handlers: a parameter that the query lacks, or has empty."""
    value = query.get(name)
    if value is None or value == "":
        raise Refusal(
            "INVALID_PARAMETER_VALUE",
            f"Missing value for required parameter '{name}'. "
            "See the API docs for more information about request parameters.",
        )
    return value


def _model_name(query: dict[str, str]) -> str:
    """`_validate_model_name` of `mlflow/utils/validation.py`, without its check of paths."""
    name = _parameter(query, "name")
    if name.strip() == "":
        raise Refusal("INVALID_PARAMETER_VALUE", "Missing value for required parameter 'name'.")
    if "/" in name or ":" in name:
        raise Refusal(
            "INVALID_PARAMETER_VALUE",
            f"Invalid model name '{name}'. Names cannot contain '/' or ':'.",
        )
    return name


def _model_version_json(model: FakeModel, version: FakeModelVersion) -> Json:
    """A model version as MLflow 3.17.2 writes it (checked against a real server): a version is
    text, the empty strings of an unset description, run and link are there, and an empty list is
    left out."""
    aliases = [alias for alias, number in model.aliases.items() if number == version.version]
    written: Json = {
        "name": model.name,
        "version": str(version.version),
        "creation_timestamp": 1_730_000_000_000,
        "last_updated_timestamp": 1_730_000_000_000,
        "current_stage": "None",
        "description": version.description or "",
        "source": "dummy-source"
        if "mlflow.prompt.is_prompt" in version.tags
        else "s3://bucket/model",
        "run_id": "",
        "status": "READY",
    }
    if version.tags:
        written["tags"] = [{"key": key, "value": value} for key, value in version.tags.items()]
    written["run_link"] = ""
    if aliases:
        written["aliases"] = aliases
    return written


def _check_source(source: Json) -> None:
    if source.get("source_type") not in ("HUMAN", "LLM_JUDGE", "CODE"):
        raise Refusal("INVALID_PARAMETER_VALUE", f"Invalid source type {source.get('source_type')}")
    source_id = source.get("source_id")
    if not isinstance(source_id, str) or source_id == "":
        raise Refusal("INVALID_PARAMETER_VALUE", "The source needs a source_id")


def _check_feedback(feedback: Json) -> None:
    """A feedback has a value of a simple type, or no value and an error."""
    value = feedback.get("value")
    if value is None:
        error = _object(feedback.get("error"), "assessment.feedback.error")
        if not isinstance(error.get("error_code"), str):
            raise Refusal("INVALID_PARAMETER_VALUE", "A feedback without a value needs an error")
    elif not isinstance(value, int | float | str):
        raise Refusal(
            "INVALID_PARAMETER_VALUE", "The value of a feedback is a number, text or boolean"
        )


def _check_metadata_and_times(assessment: Json, trace_id: str) -> None:
    metadata = assessment.get("metadata")
    for key, value in _object({} if metadata is None else metadata, "metadata").items():
        if not isinstance(value, str):
            raise Refusal("INVALID_PARAMETER_VALUE", f"The metadata {key} is not a string")
    for name in ("create_time", "last_update_time"):
        time = assessment.get(name)
        if time is not None and not (isinstance(time, str) and _TIME.fullmatch(time)):
            raise Refusal("INVALID_PARAMETER_VALUE", f"{name} is no RFC 3339 time: {time}")
    if assessment.get("trace_id") not in (None, trace_id):
        raise Refusal("INVALID_PARAMETER_VALUE", "The trace id of the body and of the path differ")


def _array(value: object, path: str) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, list):
        return value
    raise Refusal("INVALID_PARAMETER_VALUE", f"{path} is not a list")


def _object(value: object, path: str) -> Json:
    if isinstance(value, dict):
        return value
    raise Refusal("INVALID_PARAMETER_VALUE", f"{path} is missing or is not an object")


def _entry(value: object, path: str, limit: int, *, truncate: bool) -> tuple[str, str]:
    entry = _object(value, path)
    key, text = entry.get("key"), entry.get("value")
    if not isinstance(key, str):
        raise Refusal("INVALID_PARAMETER_VALUE", f"{path}.key is no text")
    _check_key(key, f"{path}.key")
    if not isinstance(text, str):
        raise Refusal("INVALID_PARAMETER_VALUE", f"{path}.value is no text")
    if len(text) > limit and not truncate:
        raise Refusal("INVALID_PARAMETER_VALUE", f"{path}.value exceeds {limit} characters")
    return key, text[:limit]


def _metric(value: object, path: str) -> Json:
    metric = _object(value, path)
    key, number = metric.get("key"), metric.get("value")
    timestamp, step = metric.get("timestamp"), metric.get("step")
    if not isinstance(key, str):
        raise Refusal("INVALID_PARAMETER_VALUE", f"{path}.key is no text")
    _check_key(key, f"{path}.key")
    if not isinstance(number, int | float) or isinstance(number, bool) or not math.isfinite(number):
        raise Refusal("INVALID_PARAMETER_VALUE", f"{path}.value is no finite number")
    if not isinstance(timestamp, int) or isinstance(timestamp, bool) or timestamp < 0:
        raise Refusal("INVALID_PARAMETER_VALUE", f"{path}.timestamp is no time in milliseconds")
    if not isinstance(step, int) or isinstance(step, bool):
        raise Refusal("INVALID_PARAMETER_VALUE", f"{path}.step is no integer")
    return {"key": key, "value": number, "timestamp": timestamp, "step": step}


def _check_key(key: str, path: str) -> None:
    """The rule of MLflow for the key of a metric, a param and a tag, in `validation.py`."""
    segments = key.split("/")
    resolves_elsewhere = (
        key.startswith("/")
        or any(segment == "" for segment in segments[1:])
        or "." in segments
        or ".." in segments
    )
    if len(key) > MAX_KEY or _KEY.fullmatch(key) is None or resolves_elsewhere:
        raise Refusal("INVALID_PARAMETER_VALUE", f"Invalid value {json.dumps(key)} for {path}")


def latest_metrics(run: FakeRun) -> dict[str, float]:
    """The metrics of the run as the server shows them: the last value of each key."""
    return {metric["key"]: metric["value"] for metric in run.metrics}


def prompt_version(
    template: str | Sequence[Mapping[str, Any]], description: str | None = None
) -> VersionSeed:
    """A version of a prompt for the `models` option, with the tags that MLflow gives it: see
    `create_prompt_version` in `mlflow/store/model_registry/abstract_store.py`. A chat prompt keeps
    its messages as JSON text."""
    chat = not isinstance(template, str)
    seed: VersionSeed = {
        "tags": {
            "mlflow.prompt.is_prompt": "true",
            "mlflow.prompt.text": json.dumps(template) if chat else str(template),
            "_mlflow_prompt_type": "chat" if chat else "text",
        }
    }
    if description is not None:
        seed["description"] = description
    return seed


class _QuietServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request: Any, client_address: Any) -> None:
        """Writes nothing: a client that gave up, or a handler that raised, is a test case."""


class MlflowHttpServer:
    """The fake behind a real HTTP server on 127.0.0.1, for a test of the default transport.

    Use it as a context manager. `host` is the URL to give to the reporter.
    """

    def __init__(self, fake: FakeMlflow) -> None:
        self.fake = fake
        handler = self._handler(fake)
        self._server = _QuietServer(("127.0.0.1", 0), handler)
        self.host = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(
            target=self._server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )

    @staticmethod
    def _handler(fake: FakeMlflow) -> type[BaseHTTPRequestHandler]:
        class Handler(BaseHTTPRequestHandler):
            def _url(self) -> str:
                # A proxy gets the whole URL in the request line.
                if self.path.startswith("http://"):
                    return self.path
                return f"http://{self.headers.get('host')}{self.path}"

            def _serve(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length) if length else None
                request = HttpRequest(
                    method=self.command,
                    url=self._url(),
                    headers={name.lower(): value for name, value in self.headers.items()},
                    body=body,
                    timeout=0,
                )
                reply = fake.transport(request)
                self.send_response(reply.status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(reply.body)))
                self.end_headers()
                self.wfile.write(reply.body)

            do_GET = _serve
            do_POST = _serve

            def log_message(self, format: str, *args: Any) -> None:
                """Writes nothing: a test that passes prints nothing."""

        return Handler

    def __enter__(self) -> MlflowHttpServer:
        self._thread.start()
        return self

    def __exit__(
        self,
        kind: type[BaseException] | None,
        error: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)
