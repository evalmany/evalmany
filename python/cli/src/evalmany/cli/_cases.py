"""Draft cases from trace exports or source documents."""

from __future__ import annotations

import asyncio
import json
import math
import os
import re
import runpy
import sys
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from importlib import import_module
from ipaddress import AddressValueError, IPv4Address
from pathlib import Path
from stat import S_ISDIR, S_ISREG
from typing import TYPE_CHECKING, Any, cast

from evalmany.cli._args import UsageError, _number, _tokenize
from evalmany.cli._json import loads_strict
from evalmany.cli._output import _write
from evalmany.core import EvalCase, ModelClient, read_cases
from evalmany.core.internal import case_row, plain_result, redact_diagnostic, require_plain_function
from evalmany.core.util import canonical_json, describe_value, error_message, trim_text

if TYPE_CHECKING:
    from evalmany.cases import Trace, TraceContent, TraceProblem, TraceWhere

_TRACE_USAGE = """\
evalmany cases from-traces <paths...> --out <file> (--redact <file.py> | --no-redact)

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
_GENERATE_USAGE = """\
evalmany cases generate <paths...> --base-url <url> --model <id> --out <file>
  (--redact <file.py> | --no-redact)

  --base-url <url>            Complete API base URL (required), e.g. https://api.openai.com/v1.
  --model <id>                Model ID at that URL (required).
  --api-key-env <name>        Key variable (default: OPENAI_API_KEY).
  --redact <file.py>          Python file with a redact(text) function.
  --no-redact                 Explicitly send document text unchanged.
  --count <number>            Number of candidates, 1 to 100 (default: 5).
  --existing <file>           Drop inputs already in this dataset (default: none).
  --out <file>                New YAML or JSON Lines case file (required).
"""
_DRAFT_STRINGS = frozenset({"out", "redact", "existing"})
_DRAFT_FLAGS = frozenset({"help", "no-redact"})
_STRINGS = _DRAFT_STRINGS | {"attribute", "score-below", "input", "output", "limit"}
_FLAGS = _DRAFT_FLAGS | {"error"}
_MULTIPLE = frozenset({"attribute", "score-below"})
_TRACE_FIELD = re.compile(
    r"^(traceId|spanId|parentSpanId|span end timestamp|timestamp|span name|attribute key|"
    r"kvlist key|AnyValue|trace document|resourceSpans|resource span|resource|scope spans?|"
    r"spans?|events?|attributes?|array values?|kvlist values?|kvlist entry)(?: |$)"
)


def run_cases(arguments: list[str]) -> int:
    if not arguments or arguments[0] in ("-h", "--help"):
        _write(sys.stdout, f"{_TRACE_USAGE}\n{_GENERATE_USAGE}")
        return 0
    command, *argv = arguments
    if command == "generate":
        return _generate_draft(argv)
    if command != "from-traces":
        raise UsageError(f"unknown cases command {_quoted(command)}")
    paths, values = _tokenize(argv, strings=_STRINGS, flags=_FLAGS, multiple=_MULTIPLE)
    if values.get("help"):
        _write(sys.stdout, _TRACE_USAGE)
        return 0
    out, limit, where = _options(paths, values)
    return _draft(paths, out, values, where, limit)


def _options(paths: list[str], values: dict[str, Any]) -> tuple[str, int, TraceWhere]:
    out = _draft_path("from-traces", paths, values)
    _reject_empty(values, "input", "output")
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


def _draft_path(command: str, paths: list[str], values: dict[str, Any]) -> str:
    if not paths:
        raise UsageError(f"cases {command} needs at least one path")
    out: str = values.get("out", "")
    if Path(out).suffix not in (".yaml", ".yml", ".jsonl"):
        raise UsageError(f"--out must name a .yaml, .yml or .jsonl file, got {_quoted(out)}")
    if ("redact" in values) == bool(values.get("no-redact")):
        raise UsageError("give exactly one of --redact <file.py> or --no-redact")
    _reject_empty(values, "redact", "existing")
    return out


def _reject_empty(values: dict[str, Any], *names: str) -> None:
    for name in names:
        if values.get(name) == "":
            raise UsageError(f'--{name} must not be empty, got ""')


def _generate_draft(argv: list[str]) -> int:
    strings = _DRAFT_STRINGS | {"base-url", "model", "api-key-env", "count"}
    # Keep the first parse error but find the key variable before reporting it.
    errors: list[str] = []
    paths, values = _tokenize(
        argv, strings=strings, flags=_DRAFT_FLAGS, multiple=frozenset(), errors=errors
    )
    if values.get("help") and not errors:
        _write(sys.stdout, _GENERATE_USAGE)
        return 0
    key_env: str = values.get("api-key-env", "OPENAI_API_KEY")
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key_env):
        raise UsageError("--api-key-env must name an environment variable")
    api_key = os.environ.get(key_env, "")
    try:
        if errors:
            raise UsageError(errors[0])
        if "" in paths:
            raise UsageError("cases generate source paths must not be empty")
        out = _draft_path("generate", paths, values)
        count = _candidate_count(values.get("count", "5"))
        _check_draft_key(key_env, api_key)
        return _write_generated_draft(paths, values, out, count, api_key)
    except Exception as error:
        clean = _hide_key(error, api_key)
        if clean is error:
            raise
        raise clean from None


def _write_generated_draft(
    paths: list[str], values: dict[str, Any], out: str, count: int, api_key: str
) -> int:
    model = _draft_model(values, api_key)
    try:
        from evalmany.cases import write_cases
    except ModuleNotFoundError as error:
        if error.name != "evalmany.cases":
            raise
        raise _cases_required("generate") from error
    from evalmany.judge.generate import generate_cases

    _check_new_draft(out)
    if Path(out).suffix in (".yaml", ".yml"):
        _require_yaml_writer()
    existing = _existing(values.get("existing"))
    documents = _source_documents(paths, values.get("redact"))
    result = asyncio.run(
        generate_cases(model=model, source={"documents": documents}, count=count, existing=existing)
    )
    for number, row in enumerate(result.rows, 1):
        if _contains_credential(case_row(row), api_key):
            raise ValueError(f"generated case {number} contains the API key; no draft was written")
    write_cases(out, result.rows)
    _write(sys.stdout, f"wrote {len(result.rows)} cases to {out}; {result.discarded} discarded\n")
    return 0


def _require_yaml_writer() -> None:
    try:
        import_module("ruamel.yaml")
    except ModuleNotFoundError as error:
        if error.name not in {"ruamel", "ruamel.yaml"}:
            raise
        raise UsageError(
            "YAML output requires ruamel.yaml; pip install 'evalmany-cases[yaml]'"
        ) from error


def _check_draft_key(name: str, key: str) -> None:
    if not trim_text(key):
        raise UsageError(
            f"{name} is unset or blank; set it or choose another variable with --api-key-env"
        )
    if re.search(r"[^!-~]", key):
        raise UsageError(f"{name} is not a visible ASCII key; correct it or use --api-key-env")


def _hide_key(error: Exception, key: str) -> Exception:
    message = error_message(error)
    clean = redact_diagnostic(message, key)
    if clean == message:
        return error
    return UsageError(clean) if isinstance(error, UsageError) else ValueError(clean)


def _contains_credential(row: dict[str, Any], key: str) -> bool:
    """Check the parsed row before the writer escapes text or field names."""
    pending: list[object] = [row]
    while pending:
        value = pending.pop()
        if isinstance(value, Mapping):
            if any(key in field for field in value):
                return True
            pending.extend(value.values())
        elif isinstance(value, list | tuple):
            pending.extend(value)
        elif key in (value if isinstance(value, str) else canonical_json(value)):
            return True
    return False


def _candidate_count(text: str) -> int:
    digits = text.lstrip("0")
    if not re.fullmatch(r"[0-9]+", text) or not 1 <= len(digits) <= 3 or int(digits) > 100:
        raise UsageError(f"--count must be an integer from 1 to 100, got {describe_value(text)}")
    return int(digits)


def _has_explicit_http_authority(url: str) -> bool:
    if re.search(r"[^!-~]", url):
        return False
    match = re.fullmatch(
        r"https?://([a-z0-9._-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?(?:/[^?#\\]*)?",
        url,
        re.IGNORECASE | re.ASCII,
    )
    if match is None:
        return False
    # WHATWG can reinterpret numeric host shorthands that urllib passes through.
    host = match[1].removesuffix(".")
    if re.fullmatch(r"[0-9]+|0x[0-9a-f]*", host.rsplit(".", 1)[-1], re.IGNORECASE):
        try:
            IPv4Address(host)
        except AddressValueError:
            return False
    return True


def _draft_model(values: dict[str, Any], api_key: str) -> ModelClient:
    base_url: str = values.get("base-url", "")
    model: str = values.get("model", "")
    if not trim_text(base_url):
        raise UsageError("--base-url is required; give the provider API base URL")
    if not _has_explicit_http_authority(base_url):
        raise UsageError(
            "--base-url must be an explicit HTTP(S) URL with a host "
            "and no credentials, query or fragment"
        )
    if not trim_text(model):
        raise UsageError("--model is required; give the model ID at --base-url")
    try:
        from evalmany.judge import openai_compatible
    except ModuleNotFoundError as error:
        if error.name != "evalmany.judge":
            raise
        raise UsageError(
            "cases generate needs evalmany-judge; install it with pip install evalmany-judge"
        ) from error
    try:
        ports = openai_compatible(base_url=base_url, api_key=api_key, models={"text": model})
        return ports["model"]
    except TypeError as error:
        raise UsageError(f"invalid --base-url: {error}") from error


def _check_new_draft(out: str) -> None:
    path = Path(out)
    try:
        path.lstat()
    except FileNotFoundError:
        if not path.parent.is_dir():
            raise OSError(f"--out {_quoted(out)} needs an existing parent folder") from None
    else:
        raise FileExistsError(f"--out {_quoted(out)} already exists; choose a new file")


def _source_files(path: Path) -> list[Path]:
    mode = path.stat().st_mode
    if S_ISREG(mode):
        return [path]
    if not S_ISDIR(mode):
        raise OSError(f"{path}: expected a source file or folder")
    with os.scandir(path) as entries:
        names = sorted(
            (
                entry.name
                for entry in entries
                if entry.is_file(follow_symlinks=False)
                and Path(entry.name).suffix in (".md", ".txt")
            ),
            key=lambda name: name.encode("utf-16-be", "surrogatepass"),
        )
    return [path / name for name in names]


def _document_text(file: Path, redact: Callable[[str], object] | None) -> str:
    try:
        raw = file.read_bytes().decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise ValueError(f"{file}: source must be UTF-8 text") from error
    text: object = raw
    if redact is not None:
        try:
            text = plain_result("--redact", redact(raw))
        except Exception as error:
            raise ValueError(f"--redact failed for {file}; check the redaction function") from error
    if not isinstance(text, str) or not trim_text(text):
        kind = "source" if redact is None else "--redact result"
        raise ValueError(f"{file}: {kind} must be non-blank text")
    return text


def _source_documents(paths: list[str], module: str | None) -> list[dict[str, str]]:
    redact = _redactor(module, "text") if module is not None else None
    if redact is not None:
        require_plain_function("--redact", redact)
    documents: list[dict[str, str]] = []
    for path in paths:
        for file in _source_files(Path(path)):
            documents.append(
                {"id": f"source-{len(documents) + 1}", "text": _document_text(file, redact)}
            )
    if not documents:
        raise ValueError("no source documents; give a file or a folder with .md or .txt files")
    return documents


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


def _redactor(path: str, argument: str) -> Callable[[Any], object]:
    function = runpy.run_path(path).get("redact")
    if not callable(function):
        raise UsageError(f"--redact {_quoted(path)} must define a redact({argument}) function")
    return cast("Callable[[Any], object]", function)


def _existing(path: str | None) -> list[EvalCase[Any, Any]]:
    if path is None:
        return []
    from evalmany.cases import read_toml_cases, read_yaml_cases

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
        _write(sys.stderr, f"evalmany: warning: {location}: {reason}\n")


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


def _cases_required(command: str) -> UsageError:
    return UsageError(
        f"cases {command} needs evalmany-cases; install it with pip install evalmany-cases"
    )


@contextmanager
def _trace_redaction(
    traces: list[Trace], redact: Callable[[TraceContent], TraceContent] | None
) -> Iterator[Callable[[TraceContent], TraceContent] | None]:
    if redact is None:
        yield None
        return
    require_plain_function("cases_from_traces: redact", redact)
    trace_id: str | None = None

    def tracked(content: TraceContent) -> TraceContent:
        nonlocal trace_id
        trace_id = content["traceId"]
        return redact(content)

    try:
        yield tracked
    except BaseException:
        # Keep validation of the hook's return inside the same boundary as the hook.
        if trace_id is None:
            raise
        position = next(i for i, trace in enumerate(traces, 1) if trace.trace_id == trace_id)
        raise RuntimeError(f"--redact failed for trace #{position}") from None


def _draft(
    paths: list[str], out: str, values: dict[str, Any], where: TraceWhere, limit: int
) -> int:
    try:
        from evalmany.cases import cases_from_traces, read_traces, write_cases, write_trace_evidence
    except ModuleNotFoundError as error:
        if error.name != "evalmany.cases":
            raise
        raise _cases_required("from-traces") from error
    redact = cast(
        "Callable[[TraceContent], TraceContent] | None",
        _redactor(values["redact"], "content") if "redact" in values else None,
    )
    found = read_traces(paths)
    _warn_trace_problems(found.problems, redact=redact is not None)
    with _trace_redaction(found.traces, redact) as tracked:
        result = cases_from_traces(
            found.traces,
            redact=tracked,
            where=where,
            existing=_existing(values.get("existing")),
            limit=limit,
            input=values.get("input", "input.value"),
            output=values.get("output", "output.value"),
        )
    if not result.cases:
        _write(
            sys.stderr,
            f"evalmany: no new cases; {result.matched} matched, {result.discarded} discarded, "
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
