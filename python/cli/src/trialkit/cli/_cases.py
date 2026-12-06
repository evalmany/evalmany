"""The optional cases command: select, redact and save trace inputs with their evidence."""

from __future__ import annotations

import json
import math
import re
import runpy
import sys
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from trialkit.cli._args import UsageError, _number, _tokenize
from trialkit.cli._json import loads_strict
from trialkit.cli._output import _write
from trialkit.core import EvalCase, read_cases

if TYPE_CHECKING:
    from trialkit.cases import TraceContent, TraceProblem, TraceWhere

_USAGE = """trialkit cases from-traces <paths...> --out <file> (--redact <file.py> | --no-redact)

  --redact <file.py>          Python file with a redact(content) function.
  --no-redact                 Explicitly keep production data unchanged.
  --error                     Select traces with an error span.
  --attribute <key=value>     Require an attribute (repeatable; values may be JSON).
  --score-below <name=num>    Require a score below a number (repeatable).
  --input <attribute>         Input attribute (default: input.value).
  --output <attribute>        Evidence output attribute (default: output.value).
  --existing <file>           Drop inputs already in this dataset.
  --limit <number>            Maximum cases (default: 50).
  --out <file>                New YAML or JSON Lines case file.
"""
_STRINGS = frozenset(
    {"out", "redact", "attribute", "score-below", "input", "output", "existing", "limit"}
)
_FLAGS = frozenset({"help", "no-redact", "error"})
_MULTIPLE = frozenset({"attribute", "score-below"})
_TRACE_FIELD = re.compile(
    r"^(traceId|spanId|parentSpanId|span end timestamp|timestamp|span name|attribute key|"
    r"kvlist key|AnyValue|trace document|resourceSpans|resource span|resource|scope spans?|"
    r"spans?|events?|attributes?|array values?|kvlist values?|kvlist entry)(?: |$)"
)


def run_cases(arguments: list[str]) -> int:
    if not arguments or arguments[0] in ("-h", "--help"):
        _write(sys.stdout, _USAGE)
        return 0
    command, *argv = arguments
    if command != "from-traces":
        raise UsageError(f"unknown cases command {_quoted(command)}")
    paths, values = _tokenize(argv, strings=_STRINGS, flags=_FLAGS, multiple=_MULTIPLE)
    if values.get("help"):
        _write(sys.stdout, _USAGE)
        return 0
    out, limit, where = _options(paths, values)
    return _draft(paths, out, values, where, limit)


def _options(paths: list[str], values: dict[str, Any]) -> tuple[str, int, TraceWhere]:
    if not paths:
        raise UsageError("cases from-traces needs at least one path")
    out: str = values.get("out", "")
    if Path(out).suffix not in (".yaml", ".yml", ".jsonl"):
        raise UsageError("--out must name a .yaml, .yml or .jsonl file")
    if ("redact" in values) == bool(values.get("no-redact")):
        raise UsageError("give exactly one of --redact <file.py> or --no-redact")
    for option in ("redact", "input", "output", "existing"):
        if values.get(option) == "":
            raise UsageError(f'--{option} must not be empty, got ""')
    text = values.get("limit", "50")
    digits = text.lstrip("0")
    if not re.fullmatch(r"[0-9]+", text) or not 1 <= len(digits) <= 16 or int(digits) > 2**53 - 1:
        raise UsageError(f"--limit must be a positive integer, got {_quoted(text)}")
    where: TraceWhere = {}
    if values.get("error"):
        where["error"] = True
    if "attribute" in values:
        where["attributes"] = _pairs(values["attribute"], numeric=False)
    if "score-below" in values:
        where["score_below"] = _pairs(values["score-below"], numeric=True)
    return out, int(digits), where


def _quoted(text: str) -> str:
    return json.dumps(text, ensure_ascii=False)


def _pairs(values: list[str], *, numeric: bool) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for pair in values:
        name, _, text = pair.partition("=")
        if not name or not text:
            raise UsageError(f"expected key=value, got {_quoted(pair)}")
        if name in result:
            raise UsageError(f"repeated key {_quoted(name)}")
        if numeric:
            number = _number(text)
            if not math.isfinite(number):
                raise UsageError(f"--score-below must be finite, got {_quoted(text)}")
            result[name] = number
        else:
            try:
                result[name] = loads_strict(text)
            except (ValueError, RecursionError):
                result[name] = text
    return result


def _redactor(path: str) -> Callable[[TraceContent], TraceContent]:
    function = runpy.run_path(path).get("redact")
    if not callable(function):
        raise UsageError(f"--redact {_quoted(path)} must define a redact(content) function")
    return cast("Callable[[TraceContent], TraceContent]", function)


def _existing(path: str | None) -> list[EvalCase[Any, Any]]:
    if path is None:
        return []
    from trialkit.cases import read_toml_cases, read_yaml_cases

    extension = Path(path).suffix
    if extension in (".yaml", ".yml"):
        return read_yaml_cases(path)
    if extension == ".toml":
        return read_toml_cases(path)
    return read_cases(path)


def _warn_trace_problems(problems: list[TraceProblem], *, redact: bool) -> None:
    for problem in problems:
        location = problem.file if problem.line is None else f"{problem.file}:{problem.line}"
        reason = _safe_trace_reason(problem.reason) if redact else problem.reason
        _write(sys.stderr, f"trialkit: warning: {location}: {reason}\n")


def _safe_trace_reason(reason: str) -> str:
    """Before redaction, report only recognized field labels and fixed diagnostic text."""
    if field := _TRACE_FIELD.match(reason):
        return f"invalid {field[1]}"
    for prefix, summary in (
        ("unknown AnyValue field ", "invalid AnyValue"),
        ("missing parent ", "invalid parentSpanId"),
        ("invalid JSON", "invalid JSON"),
        ("cannot read the file", "cannot read the file"),
        ("no .jsonl file in ", "no .jsonl file in this folder"),
    ):
        if reason.startswith(prefix):
            return summary
    return "invalid trace record"


def _draft(
    paths: list[str], out: str, values: dict[str, Any], where: TraceWhere, limit: int
) -> int:
    try:
        from trialkit.cases import cases_from_traces, read_traces, write_cases, write_trace_evidence
    except ModuleNotFoundError as error:
        if error.name != "trialkit.cases":
            raise
        raise UsageError(
            "cases from-traces needs trialkit-cases; install it with pip install trialkit-cases"
        ) from error
    redact = _redactor(values["redact"]) if "redact" in values else None
    found = read_traces(paths)
    _warn_trace_problems(found.problems, redact=redact is not None)
    result = cases_from_traces(
        found.traces,
        redact=redact,
        where=where,
        existing=_existing(values.get("existing")),
        limit=limit,
        input=values.get("input", "input.value"),
        output=values.get("output", "output.value"),
    )
    if not result.cases:
        _write(
            sys.stderr,
            f"trialkit: no new cases; {result.matched} matched, {result.discarded} discarded, "
            f"{len(result.skipped)} skipped\n",
        )
        return 1
    evidence = f"{out[: -len(Path(out).suffix)]}.evidence.jsonl"
    write_cases(out, result.cases)
    try:
        write_trace_evidence(evidence, result.evidence)
    except BaseException as error:
        try:
            Path(out).unlink()
        except OSError as cleanup:
            message = f"could not remove partial case draft {out} ({cleanup})"
            if not isinstance(error, Exception):
                error.add_note(message)
                raise error from None
            raise OSError(message) from error
        raise
    _write(
        sys.stdout,
        f"wrote {len(result.cases)} cases to {out} and {evidence}\n"
        f"{result.matched} matched; {result.discarded} discarded; {len(result.skipped)} skipped\n",
    )
    return 0
