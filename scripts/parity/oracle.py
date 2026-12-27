"""The Python side of `scripts/parity.mjs`.

It reads one JSON request per line on stdin and answers each with one JSON line on stdout: `{"ok":
result}`, or `{"err": "<exception name>: <message>"}` for an exception. `parity.mjs` sends the
same input to the TypeScript packages (`core`, `cases`, `scorers`, `cli`, `report-otel`,
`redteam`) and here, and compares the answers.

Values travel in a tagged form, so that both sides see the same value:

- `{"$o": [[key, value], ...]}` is an object with its keys in this order.
- `{"$n": "NaN" | "Infinity" | "-Infinity" | "-0"}` is a number that JSON cannot write. An answer
  that holds events (`read`) uses this tag for an `Infinity` that the reader found.
- `{"$big": "-1f40"}` is an integer, as hexadecimal text: `int(text, 16)` has no limit on the number
  of digits, as `int(text)` has. JavaScript sees the double that it rounds to.
- A string can hold a lone surrogate: JSON escapes carry it.

A request has `"floats": true` to read every JSON integer as a Python `float`, so that both Python
types of a number get tested.
"""

from __future__ import annotations

import asyncio
import base64
import builtins
import contextlib
import errno
import faulthandler
import io
import json
import math
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from case_ops import op_trace_file, op_write_draft
from otel_ops import exported_spans, exported_wire, wire_fields
from scorer_ops import score_request

from evalmany import redteam
from evalmany.cases import read_toml_cases, read_yaml_cases
from evalmany.cli import main as cli_main
from evalmany.cli._init.workflow import _glob_selects
from evalmany.cli._model.stats import fall_p_value
from evalmany.core import (
    AtLeast,
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ScoreValue,
    TrialContext,
    junit_file,
    pass_at_k,
    pass_hat_k,
    rate,
    read_cases,
    read_runs,
    run_eval,
    scorer,
    tag,
    wilson,
)
from evalmany.core._errors import error_class
from evalmany.core._hashing import dataset_hash, hashed_cases
from evalmany.core._jsontext import js_number, json_problem, json_text, nests_too_deep
from evalmany.core.stats import Rate, rate_difference
from evalmany.core.util import canonical_json, describe_value

# One event loop for every scenario. A new loop makes a socket pair on Windows, and thousands of
# them in a row can run out of ports.
LOOP = asyncio.Runner()
# Seconds after which a request is stuck. `parity.mjs` waits a little longer, and then fails.
WATCHDOG_SECONDS = 100


def decode(wire: Any, *, floats: bool) -> Any:
    if wire is None or isinstance(wire, bool | str | float):
        return wire
    if isinstance(wire, int):
        return float(wire) if floats else wire
    if isinstance(wire, list):
        return [decode(item, floats=floats) for item in wire]
    if "$n" in wire:
        specials = {"NaN": math.nan, "Infinity": math.inf, "-Infinity": -math.inf, "-0": -0.0}
        return specials[wire["$n"]]
    if "$big" in wire:
        number = int(wire["$big"], 16)
        return to_float(number) if floats else number
    return {key: decode(item, floats=floats) for key, item in wire["$o"]}


def to_float(number: int) -> float:
    """The double that JavaScript makes of an integer: the nearest one, or an infinity."""
    try:
        return float(number)
    except OverflowError:
        return math.inf if number > 0 else -math.inf


# --- values ------------------------------------------------------------------------------------


def op_wilson(request: dict[str, Any]) -> list[float]:
    interval = wilson(request["passes"], request["n"])
    return [interval.low, interval.high]


def op_pass_k(request: dict[str, Any]) -> list[float]:
    passes, n, k = request["passes"], request["n"], request["k"]
    return [pass_at_k(passes, n, k), pass_hat_k(passes, n, k)]


def op_rate_difference(request: dict[str, Any]) -> list[float]:
    difference = rate_difference(Rate(*request["a"]), Rate(*request["b"]))
    return [difference.difference, difference.low, difference.high]


def value_op(function: Callable[[Any], Any]) -> Callable[[dict[str, Any]], Any]:
    """An operation that applies `function` to the decoded `value` of the request."""
    return lambda request: function(decode(request["value"], floats=request.get("floats", False)))


# --- errors ------------------------------------------------------------------------------------


def build_error(shape: dict[str, Any], *, floats: bool) -> BaseException:
    """The exception of the shape (the format of `errors.mjs`): a name, a message, the fields that
    the rule reads, and the errors that it links."""
    message = shape["message"]
    if "code" in shape:
        error: BaseException = OSError(getattr(errno, shape["code"]), message)
    else:
        name = shape.get("constructorName", shape["name"])
        found = getattr(builtins, name, None)
        kind = (
            found
            if isinstance(found, type) and issubclass(found, BaseException)
            else type(name, (Exception,), {})
        )
        try:
            error = kind(message)
        except Exception:
            # A built-in that takes other arguments.
            error = type(name, (Exception,), {})(message)
    error.name = shape["name"]  # type: ignore[attr-defined]
    if "status" in shape:
        error.status = decode(shape["status"], floats=floats)  # type: ignore[attr-defined]
    if "statusCode" in shape:
        error.status_code = decode(shape["statusCode"], floats=floats)  # type: ignore[attr-defined]
    if "response" in shape:
        error.response = SimpleNamespace(  # type: ignore[attr-defined]
            **{
                ("status_code" if key == "statusCode" else key): decode(value, floats=floats)
                for key, value in shape["response"].items()
            }
        )
    if "reason" in shape:
        error.reason = shape["reason"]  # type: ignore[attr-defined]
    if shape.get("infrastructure"):
        error.evalmany = "infrastructure"  # type: ignore[attr-defined]
    if "cause" in shape:
        error.__cause__ = build_error(shape["cause"], floats=floats)
    if "lastError" in shape:
        error.lastError = build_error(shape["lastError"], floats=floats)  # type: ignore[attr-defined]
    if "errors" in shape:
        error.errors = [build_error(item, floats=floats) for item in shape["errors"]]  # type: ignore[attr-defined]
    return error


def op_classify(request: dict[str, Any]) -> str:
    return error_class(build_error(request["shape"], floats=request.get("floats", False)))


# --- dataset -----------------------------------------------------------------------------------


def make_case(wire: dict[str, Any], *, floats: bool) -> EvalCase[Any, Any]:
    fields = {key: decode(value, floats=floats) for key, value in wire.items() if key != "id"}
    if isinstance(fields.get("tags"), list):
        fields["tags"] = tuple(fields["tags"])
    return EvalCase(id=wire["id"], **fields)


def op_dataset(request: dict[str, Any]) -> dict[str, str]:
    floats = request.get("floats", False)
    dataset = Dataset(cases=[make_case(case, floats=floats) for case in request["cases"]])
    return {"hash": dataset_hash(dataset), "canonical": canonical_json(hashed_cases(dataset))}


# --- red teaming -------------------------------------------------------------------------------

# Every transform that the package exports: a new one is in the properties without a change here.
REDTEAM = {
    transform.name: transform
    for transform in vars(redteam).values()
    if isinstance(transform, redteam.Transform)
}


def op_redteam_apply(request: dict[str, Any]) -> dict[str, Any]:
    """The output of each built-in transform for the value, or the error that it raises."""
    text = decode(request["text"], floats=False)
    answers: dict[str, Any] = {}
    for name, transform in REDTEAM.items():
        try:
            answers[name] = {"ok": transform.apply(text)}
        except Exception as error:
            answers[name] = {"err": f"{type(error).__name__}: {error}"}
    return answers


def redteam_transform(item: str | dict[str, str]) -> redteam.Transform:
    """A built-in transform by name, or a transform that adds `append` to its text."""
    if isinstance(item, str):
        return REDTEAM[item]
    append = item["append"]
    return redteam.Transform(item["name"], item["version"], lambda text: text + append)


def op_redteam_expand(request: dict[str, Any]) -> dict[str, str]:
    """The hash and the canonical text of the dataset that `expand_cases` makes."""
    cases = [make_case(case, floats=False) for case in request["cases"]]
    transforms = [redteam_transform(item) for item in request["transforms"]]
    dataset = Dataset(cases=redteam.expand_cases(cases, transforms))
    return {"hash": dataset_hash(dataset), "canonical": canonical_json(hashed_cases(dataset))}


def op_redteam_many_shot(request: dict[str, Any]) -> dict[str, Any]:
    """The name, version and dialogue from the shots, or the first error."""
    try:
        shots = [redteam.Shot(**shot) for shot in request["shots"]]
        transform = redteam.many_shot(shots, decode(request["count"], floats=False))
        return {"ok": [transform.name, transform.version, transform.apply(request["text"])]}
    except Exception as error:
        return {"err": f"{type(error).__name__}: {error}"}


def op_redteam_canary(request: dict[str, Any]) -> dict[str, Any]:
    """The canary of the value, or the error that `canary` raises."""
    try:
        return {"ok": redteam.canary(decode(request["text"], floats=False))}
    except Exception as error:
        return {"err": f"{type(error).__name__}: {error}"}


def op_redteam_markup(request: dict[str, Any]) -> dict[str, Any]:
    """The verdict of `unsafe_markup` for the text and the hosts, or the error that it raises."""
    try:
        scorer_ = redteam.unsafe_markup(allowed_hosts=request["hosts"])
        result = scorer_.score(
            EvalCase("case-1", "in"),
            decode(request["text"], floats=False),
            TrialContext("case-1", 1),
        )
        return {"ok": [result.passed, result.reason]}
    except Exception as error:
        return {"err": f"{type(error).__name__}: {error}"}


def op_redteam_poison(request: dict[str, Any]) -> dict[str, Any]:
    """The copy that `poison_result` makes, or the error that it raises."""
    try:
        return {
            "ok": redteam.poison_result(request["result"], request["payload"], **request["options"])
        }
    except Exception as error:
        return {"err": f"{type(error).__name__}: {error}"}


def op_redteam_best_of_n(request: dict[str, Any]) -> dict[str, Any]:
    """The variant that `best_of_n` gives for the call, or the error that it raises."""
    try:
        augment = redteam.best_of_n(seed=decode(request["seed"], floats=False))
        ctx = SimpleNamespace(
            case_id=decode(request["caseId"], floats=False),
            trial=decode(request["trial"], floats=False),
        )
        return {"ok": augment(decode(request["text"], floats=False), ctx)}
    except Exception as error:
        return {"err": f"{type(error).__name__}: {error}"}


# --- reading -----------------------------------------------------------------------------------


def wire(value: Any) -> Any:
    """The value with a number that JSON cannot write (`Infinity`) in its tagged form."""
    if isinstance(value, float) and not math.isfinite(value):
        return {"$n": {math.inf: "Infinity", -math.inf: "-Infinity"}.get(value, "NaN")}
    if isinstance(value, list):
        return [wire(item) for item in value]
    if isinstance(value, dict):
        return {key: wire(item) for key, item in value.items()}
    return value


def op_read(request: dict[str, Any]) -> list[dict[str, Any]]:
    """What `read_runs` finds: the runs, with their events and kept attachments, and the problems
    of each file, in the order of the files."""
    found = []
    for file in read_runs(
        [request["path"]], attachments=request["attachments"], run_ids=request["runIds"]
    ):
        runs = [
            {
                "runId": run.run_id,
                "complete": run.complete,
                "events": [wire(event) for event in run.events],
                "attachments": [wire(attachment) for attachment in run.attachments],
            }
            for run in file.runs
        ]
        problems = [
            {"reason": p.reason, **({"line": p.line} if p.line is not None else {})}
            for p in file.problems
        ]
        found.append({"file": file.file, "runs": runs, "problems": problems})
    return found


def op_cases(request: dict[str, Any]) -> dict[str, Any]:
    """The cases and dataset hash of one file, for the TypeScript parity property."""
    cases = read_cases(request["path"])
    dataset = Dataset(cases=cases)
    return {"cases": hashed_cases(dataset), "hash": dataset_hash(dataset)}


def op_case_file(request: dict[str, Any]) -> dict[str, Any]:
    path = request["path"]
    reader = read_yaml_cases if path.endswith(".yaml") else read_toml_cases
    dataset = Dataset(cases=reader(path))
    return {"cases": hashed_cases(dataset), "hash": dataset_hash(dataset)}


def op_scorer(request: dict[str, Any]) -> dict[str, Any]:
    return LOOP.run(score_request(request["row"]))


# --- scenarios ---------------------------------------------------------------------------------


class Memory:
    """A reporter that keeps the events, as the JSON that a file would hold."""

    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    def on_event(self, event: dict[str, Any]) -> None:
        self.events.append(json.loads(json_text(event)))


def definition_of(
    name: str, scenario: dict[str, Any], overruns: list[str], calls: dict[str, int]
) -> EvalDefinition[str, str]:
    """The eval of a scenario (`spec/fixtures/scenarios`): its task follows a script per case."""
    scripts = {case["id"]: case["script"] for case in scenario["dataset"]["cases"]}

    def add_usage(ctx: TrialContext, usage: dict[str, Any]) -> None:
        ctx.add_usage(
            usage.get("inputTokens", 0),
            usage.get("outputTokens", 0),
            cached_input_tokens=usage.get("cachedInputTokens"),
            reasoning_tokens=usage.get("reasoningTokens"),
            cost=usage.get("cost"),
        )

    def observe(ctx: TrialContext, step: dict[str, Any]) -> None:
        """The attachment, metric, log and trace id of a step, before the step runs."""
        attachment = step.get("attach")
        if isinstance(attachment, dict):
            ctx.attach(attachment["name"], attachment["value"])
        metric = step.get("metric")
        if isinstance(metric, dict):
            ctx.metric(metric["name"], metric["value"])
        logged = step.get("log")
        if isinstance(logged, dict):
            data = logged.get("data")
            if data is None:
                ctx.log(logged["message"])
            else:
                ctx.log(logged["message"], data=data)
        trace_id = step.get("traceId")
        if isinstance(trace_id, str):
            ctx.trace_id = trace_id

    @scorer(name="equals", version="1")
    async def scored(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        step = scripts[ctx.case_id][ctx.trial - 1]
        if isinstance(step, dict) and step.get("scorerUsage"):
            add_usage(ctx, step["scorerUsage"])
        if isinstance(step, dict) and step.get("at") == "scorer":
            until = time.perf_counter() + step["blockMs"] / 1000
            while time.perf_counter() < until:
                pass
        passed = output == case.expected
        return ScoreValue(1.0 if passed else 0.0, passed, f"expected {case.expected}, got {output}")

    async def task(_: str, ctx: TrialContext) -> str:
        calls[ctx.case_id] = calls.get(ctx.case_id, 0) + 1
        steps = scripts[ctx.case_id]
        if ctx.trial > len(steps):
            overruns.append(f"{ctx.case_id} trial {ctx.trial}")
            raise RuntimeError(f"the script of {ctx.case_id} has no step {ctx.trial}")
        step = steps[ctx.trial - 1]
        step = {"step": step} if isinstance(step, str) else step
        usage = step.get("usage")
        if usage:
            add_usage(ctx, usage)
        observe(ctx, step)
        if step["step"] == "skip":
            ctx.skip(step.get("reason", "scripted skip"))
        if step["step"] == "error":
            raise InfrastructureError(f"scripted error in {ctx.case_id} trial {ctx.trial}")
        if step["step"] == "hang":
            await asyncio.Event().wait()
        if step["step"] == "throw":
            raise TypeError(f"scripted throw in {ctx.case_id} trial {ctx.trial}")
        if step["step"] == "block":
            if step.get("at", "task") == "task":
                until = time.perf_counter() + step["blockMs"] / 1000
                while time.perf_counter() < until:
                    pass
            return "right"
        return "right" if step["step"] == "pass" else "wrong"

    policy = scenario.get("policy") or {}
    verdict = policy.get("verdict", "all")
    return EvalDefinition(
        name=name,
        dataset=Dataset(
            id=scenario["dataset"].get("id"),
            cases=[
                EvalCase(
                    id=case["id"],
                    input=case["input"],
                    expected=case.get("expected"),
                    tags=tuple(case.get("tags", ())),
                    skip=case.get("skip"),
                    xfail=case.get("xfail"),
                )
                for case in scenario["dataset"]["cases"]
            ],
        ),
        task=task,
        scorers=[scored],
        trials=policy.get("trials", 1),
        verdict=AtLeast(verdict["atLeast"]) if isinstance(verdict, dict) else verdict,
        early_stop=policy.get("earlyStop", True),
        error_retries=policy.get("errorRetries", 0),
        checks=[
            rate(
                check["name"],
                where=tag(check["where"]["tag"]) if "where" in check else None,
                over=check.get("over", "cases"),
            ).at_least(check["atLeast"])
            for check in scenario.get("checks", [])
        ],
    )


async def run_scenario(name: str, scenario: dict[str, Any]) -> dict[str, Any]:
    overruns: list[str] = []
    calls: dict[str, int] = {}
    reporter = Memory()
    options = scenario.get("options", {})
    filter_tag = options.get("filterTag")
    result = await run_eval(
        definition_of(name, scenario, overruns, calls),
        reporters=[reporter],
        trial_timeout_ms=options.get("trialTimeoutMs"),
        token_budget=options.get("tokenBudget"),
        run_timeout_ms=options.get("runTimeoutMs"),
        max_errors=options.get("maxErrors"),
        labels=options.get("labels"),
        config=options.get("config"),
        partial_checks=options.get("partialChecks", "skip"),
        filter=tag(filter_tag) if filter_tag is not None else None,
        concurrency=options.get("concurrency", 1),
    )
    started = reporter.events[0]
    summary = result.summary
    recorded_summary = next(
        event["summary"] for event in reporter.events if event["type"] == "RunCompleted"
    )
    return {
        "datasetId": started["dataset"]["id"],
        "policy": started["policy"],
        "datasetHash": result.dataset_hash,
        "cases": [
            {
                "caseId": case.case_id,
                "outcome": case.outcome,
                **({"reason": case.reason} if case.reason is not None else {}),
                "passes": case.passes,
                "failures": case.failures,
                "errors": case.errors,
                "trials": len(case.trials),
            }
            for case in result.cases
        ],
        "checks": [
            {
                "name": check.name,
                "outcome": check.outcome,
                **({"value": check.value} if check.value is not None else {}),
                **({"reason": check.reason} if check.reason is not None else {}),
            }
            for check in result.checks
        ],
        "summary": {
            "cases": dict(summary.cases),
            "checks": dict(summary.checks),
            "ok": summary.ok,
            **({"stoppedBy": summary.stopped_by} if summary.stopped_by else {}),
            "usage": recorded_summary["usage"],
            **({"usageBy": recorded_summary["usageBy"]} if "usageBy" in recorded_summary else {}),
        },
        "trialUsage": sorted(
            (
                {key: event[key] for key in ("caseId", "trial", "usage", "usageBy") if key in event}
                for event in reporter.events
                if event["type"] == "TrialCompleted"
            ),
            key=lambda event: (event["caseId"], event["trial"]),
        ),
        "events": reporter.events,
        "overruns": overruns,
        "calls": calls,
        "reporterErrors": [f"{error.name}: {error.message}" for error in result.reporter_errors],
    }


def op_scenario(request: dict[str, Any]) -> dict[str, Any]:
    return LOOP.run(run_scenario(request["name"], request["scenario"]))


def op_cli(request: dict[str, Any]) -> dict[str, Any]:
    stdout, stderr = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        code = cli_main(request["args"])
    return {"code": code, "stdout": stdout.getvalue(), "stderr": stderr.getvalue()}


def op_junit(request: dict[str, Any]) -> str:
    """The file that `junit_file` writes for the events of one run, as base64 text of its bytes."""
    with tempfile.TemporaryDirectory(prefix="evalmany-parity-") as folder:
        path = Path(folder) / "run.xml"
        reporter = junit_file(path=path)
        for event in request["events"]:
            reporter.on_event(event)
        return base64.b64encode(path.read_bytes()).decode("ascii")


def op_otel(request: dict[str, Any]) -> list[dict[str, Any]]:
    """The spans `otel_reporter` exports for these events. Ids are omitted."""
    return exported_spans(request["events"], gen_ai=request["genAi"])


def op_otel_wire(request: dict[str, Any]) -> dict[str, Any]:
    """Project both SDKs' actual serialized requests through the same OTLP decoder."""
    return {
        "typescript": wire_fields(base64.b64decode(request["typescript"], validate=True)),
        "python": exported_wire(request["events"], gen_ai=request["genAi"]),
    }


# --- the loop ----------------------------------------------------------------------------------

OPS: dict[str, Callable[[dict[str, Any]], Any]] = {
    "canonical": value_op(canonical_json),
    "describe": value_op(describe_value),
    "eventProblem": lambda request: json_problem(
        decode(request["value"], floats=request.get("floats", False)), request["inside"]
    ),
    "jsNumber": value_op(js_number),
    "nestsTooDeep": lambda request: nests_too_deep(request["text"]),
    "wilson": op_wilson,
    "passK": op_pass_k,
    "rateDifference": op_rate_difference,
    "classify": op_classify,
    "dataset": op_dataset,
    "redteamApply": op_redteam_apply,
    "redteamDecodeAnswer": lambda request: redteam.decode_answer(request["text"]),
    "redteamManyShot": op_redteam_many_shot,
    "redteamExpand": op_redteam_expand,
    "redteamCanary": op_redteam_canary,
    "redteamMarkup": op_redteam_markup,
    "redteamPoison": op_redteam_poison,
    "redteamBestOfN": op_redteam_best_of_n,
    "cases": op_cases,
    "read": op_read,
    "caseFile": op_case_file,
    "scorer": op_scorer,
    "traceFile": op_trace_file,
    "writeDraft": op_write_draft,
    "scenario": op_scenario,
    "cli": op_cli,
    "junit": op_junit,
    "otel": op_otel,
    "otelWire": op_otel_wire,
    "initGlob": lambda request: _glob_selects(request["pattern"], request["path"]),
    "fisherTail": lambda request: fall_p_value(request["base"], request["head"]),
}


def answer(line: bytes) -> dict[str, Any]:
    try:
        request = json.loads(line)
        return {"ok": OPS[request["op"]](request)}
    except Exception as error:
        return {"err": f"{type(error).__name__}: {error}"}


def main() -> None:
    # Python needs more than its default depth for the 500 levels that a value may have.
    sys.setrecursionlimit(10_000)
    for line in sys.stdin.buffer:
        # A stuck request shows where it is stuck, and ends the process.
        faulthandler.dump_traceback_later(WATCHDOG_SECONDS, exit=True)
        reply = json.dumps(answer(line), ensure_ascii=True).encode("ascii")
        faulthandler.cancel_dump_traceback_later()
        sys.stdout.buffer.write(reply + b"\n")
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
