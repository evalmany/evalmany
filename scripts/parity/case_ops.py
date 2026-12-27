"""The trace and draft operations used by the differential runner."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from evalmany.cases import MISSING, cases_from_traces, read_traces, write_cases
from evalmany.cases._trace_read import Trace, TraceProblem
from evalmany.core import EvalCase
from evalmany.core.internal import case_row


def trace_wire(trace: Trace) -> dict[str, Any]:
    return {
        "traceId": trace.trace_id,
        "rootSpanId": trace.root_span_id,
        "start": trace.start,
        "startUnixNano": trace.start_unix_nano,
        "file": Path(trace.file).name,
        "resource": trace.resource,
        "scores": trace.scores,
        "spans": list(trace.spans),
        "recordOrder": list(trace.record_order),
    }


def problem_wire(problem: TraceProblem) -> dict[str, Any]:
    wire: dict[str, Any] = {"file": Path(problem.file).name, "reason": problem.reason}
    if problem.line is not None:
        wire["line"] = problem.line
    if problem.trace_id is not None:
        wire["traceId"] = problem.trace_id
    return wire


def cases_wire(traces: list[Trace], options: dict[str, Any]) -> dict[str, Any]:
    """The cases of `traces`. `options` is data: the pickers and the redactor have names."""
    settings: dict[str, Any] = {"redact": None}
    if options.get("redact") == "upper":
        settings["redact"] = lambda content: {
            **content,
            "input": content["input"].upper()
            if isinstance(content["input"], str)
            else content["input"],
        }
    if "where" in options:
        settings["where"] = {
            ("score_below" if key == "scoreBelow" else key): value
            for key, value in options["where"].items()
        }
    for key in ("input", "output", "limit"):
        if key in options:
            settings[key] = options[key]
    if options.get("pick"):
        settings["input"] = lambda trace: trace.spans[0]["attributes"].get("input.value", MISSING)
        settings["output"] = lambda trace: trace.spans[-1]["attributes"].get(
            "output.value", MISSING
        )
    if "existing" in options:
        settings["existing"] = [EvalCase(row["id"], row["input"]) for row in options["existing"]]
    result = cases_from_traces(traces, **settings)
    wire: dict[str, Any] = {
        "cases": [case_row(case) for case in result.cases],
        "evidence": result.evidence,
        "matched": result.matched,
        "discarded": result.discarded,
        "skipped": [{"traceId": s.trace_id, "reason": s.reason} for s in result.skipped],
    }
    if result.stopped_by is not None:
        wire["stoppedBy"] = result.stopped_by
    return wire


def op_trace_file(request: dict[str, Any]) -> dict[str, Any]:
    """What `read_traces` finds in one file, and the cases that `cases_from_traces` makes of it for
    each option set."""
    result = read_traces([request["path"]])
    cases: list[dict[str, Any]] = []
    for options in request["optionSets"]:
        try:
            cases.append({"ok": cases_wire(list(result.traces), options)})
        except Exception as error:
            cases.append({"err": str(error)})
    return {
        "traces": [trace_wire(trace) for trace in result.traces],
        "problems": [problem_wire(problem) for problem in result.problems],
        "cases": cases,
    }


def op_write_draft(request: dict[str, Any]) -> str:
    """Writes the rows to a new draft at `path`; the extension chooses YAML or JSON Lines."""
    write_cases(request["path"], request["rows"])
    return "written"
