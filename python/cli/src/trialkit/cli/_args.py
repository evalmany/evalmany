"""Parse the report and compare command lines."""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from typing import Any, Literal

from trialkit.cli._model.config import ConfigSelector, config_selectors
from trialkit.cli._model.types import ComparisonSettings, SummaryOptions
from trialkit.core.internal import parse_time
from trialkit.core.util import trim_text


class UsageError(Exception):
    """An invalid command line; the exit code is 2."""


@dataclass(slots=True)
class Arguments:
    command: str
    paths: list[str] = field(default_factory=list)
    format: str = ""
    out: str = "-"
    summary: SummaryOptions | None = None
    tags: str | None = None
    compare: ComparisonSettings | None = None
    eval_name: str | None = None
    base_config: list[ConfigSelector] = field(default_factory=list)
    head_config: list[ConfigSelector] = field(default_factory=list)
    fail_on_regression: bool = False
    allow_missing_base: bool = False
    case_id: str = ""
    run_id: str | None = None


_VALUES = frozenset(
    {
        "by",
        "mark",
        "eval",
        "run",
        "since",
        "last",
        "tags",
        "k",
        "format",
        "out",
        "gate-flips",
        "max-cost",
        "min-coverage",
        "base-config",
        "head-config",
        "allow-removed",
    }
)
_FLAGS = frozenset(
    {
        "fail-on-regression",
        "no-gate-rate",
        "allow-missing-base",
        "allow-dataset-change",
        "open",
        "help",
        "version",
    }
)
_DATE = re.compile(r"\d{4}-\d{2}-\d{2}", re.ASCII)
_MULTIPLE = frozenset({"gate-flips", "base-config", "head-config", "allow-removed"})


def _tokenize(
    argv: list[str],
    *,
    strings: frozenset[str] = _VALUES,
    flags: frozenset[str] = _FLAGS,
    multiple: frozenset[str] = _MULTIPLE,
    errors: list[str] | None = None,
) -> tuple[list[str], dict[str, Any]]:
    def option_error(message: str) -> None:
        if errors is None:
            raise UsageError(message)
        if not errors:
            errors.append(message)

    paths: list[str] = []
    values: dict[str, Any] = {}
    index = 0
    positional_only = False
    while index < len(argv):
        token = argv[index]
        index += 1
        if token == "--" and not positional_only:
            positional_only = True
            continue
        if positional_only or not token.startswith("-") or token == "-":
            paths.append(token)
            continue
        if token == "-h":
            values["help"] = True
            continue
        key, equals, value = token[2:].partition("=") if token.startswith("--") else (token, "", "")
        if key in flags:
            if equals:
                option_error(f"Option '--{key}' does not take an argument")
            values[key] = True
        elif key in strings:
            if not equals:
                if index == len(argv) or (argv[index].startswith("-") and argv[index] != "-"):
                    option_error(f"Option '--{key}' argument missing")
                    continue
                value = argv[index]
                index += 1
            if key in multiple:
                values.setdefault(key, []).append(value)
            else:
                values[key] = value
        else:
            option_error(_unknown_option(token, hide_value=errors is not None))
    return paths, values


def _unknown_option(token: str, *, hide_value: bool) -> str:
    name = token.partition("=")[0]
    if hide_value and not re.fullmatch(r"--?[A-Za-z0-9-]+", name):
        name = "[redacted]"
    return f"Unknown option '{name}'"


def _list(value: str) -> list[str]:
    return list(dict.fromkeys(item for part in value.split(",") if (item := trim_text(part))))


def _by(value: str | None) -> list[str] | None:
    if value is None:
        return None
    names = _list(value)
    for name in names:
        if name.startswith("config.") and "" in name[7:].split("."):
            raise UsageError(
                f'--by "{name}" needs a field name after "config.", for example config.model'
            )
    return names


def _since(text: str) -> int:
    """`--since` as epoch milliseconds: an event time, or a date that means midnight UTC."""
    moment = parse_time(f"{text}T00:00:00Z" if _DATE.fullmatch(text) else text)
    if moment is None:
        raise UsageError(
            "--since must be an ISO 8601 date or a date-time with Z or an offset "
            f'(2026-11-01T10:00:00Z), got "{text}"'
        )
    return moment


def _integers(value: str, flag: str) -> list[int]:
    parts = value.split(",")
    if flag == "k":
        parts = [trim_text(part) for part in parts]
    valid = flag != "last" or len(parts) == 1
    numbers: list[int] = []
    for part in parts:
        digits = part.lstrip("0")
        if not re.fullmatch(r"[0-9]+", part) or not digits or len(digits) > 16:
            valid = False
            continue
        number = int(digits)
        if number > 9007199254740991:
            valid = False
        numbers.append(number)
    if not valid:
        if flag == "last":
            raise UsageError(f'--last must be an integer >= 1, got "{value}"')
        raise UsageError(f'--k must be a comma-separated list of positive integers, got "{value}"')
    return list(dict.fromkeys(numbers))


def _selectors(flag: str, values: list[str]) -> list[ConfigSelector]:
    try:
        return config_selectors(f"--{flag}", values)
    except (TypeError, ValueError) as error:
        raise UsageError(str(error)) from error


def _flips(values: list[str] | None) -> Literal["all", "none"] | list[str] | None:
    if values is None:
        return None
    tags: list[str] = []
    for value in values:
        items = _list(value)
        if not items:
            raise UsageError(f'--gate-flips needs a tag, "all" or "none", got "{value}"')
        tags.extend(item for item in items if item not in tags)
    keyword = next((tag for tag in tags if tag in ("all", "none")), None)
    if keyword and len(tags) > 1:
        shown = ", ".join(f'"{tag}"' for tag in tags)
        raise UsageError(
            f'--gate-flips "{keyword}" cannot be combined with other values, got {shown}'
        )
    if keyword == "all":
        return "all"
    if keyword == "none":
        return "none"
    return tags


def _number(value: str) -> float:
    text = trim_text(value)
    try:
        if re.fullmatch(r"0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+", text):
            return float(int(text, 0))
        if re.fullmatch(r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?", text):
            return float(text)
    except (ValueError, OverflowError):
        pass
    return math.nan if text else 0.0


def _max_cost(value: str | None) -> float | None:
    if value is None:
        return None
    amount = _number(value) if trim_text(value) else math.nan
    if not math.isfinite(amount) or amount < 0:
        raise UsageError(
            f"--max-cost must be finite and >= 0, got {json.dumps(value, ensure_ascii=False)}"
        )
    return amount


def _min_coverage(value: str | None) -> float:
    if value is None:
        return 0.8
    try:
        number = _max_cost(value)
        if number is not None and 0 < number <= 1:
            return number
    except UsageError:
        pass
    raise UsageError(
        f"--min-coverage must be finite and in (0, 1], got {json.dumps(value, ensure_ascii=False)}"
    )


def parse(argv: list[str]) -> Arguments:
    positionals, values = _tokenize(argv)
    if values.get("help"):
        return Arguments("help", paths=positionals)
    if values.get("version"):
        return Arguments("version")
    if not positionals:
        raise UsageError("missing command")
    command, *paths = positionals
    if command == "why":
        return _why(paths, values)
    if command not in ("report", "compare"):
        raise UsageError(f'unknown command "{command}"')
    other = (
        (
            "fail-on-regression",
            "gate-flips",
            "no-gate-rate",
            "max-cost",
            "min-coverage",
            "allow-missing-base",
            "allow-dataset-change",
            "allow-removed",
            "base-config",
            "head-config",
        )
        if command == "report"
        else ("mark", "since", "last", "open", "tags")
    )
    for option in other:
        if option in values:
            owner = "compare" if command == "report" else "report"
            raise UsageError(f"--{option} is an option of {owner}, not of {command}")
    if "run" in values:
        raise UsageError(f"--run is an option of why, not of {command}")
    if command == "report":
        return _report(paths, values)
    return _compare(paths, values)


def _why(paths: list[str], values: dict[str, Any]) -> Arguments:
    for name in values:
        if name not in ("eval", "run", "format"):
            raise UsageError(f"why does not take --{name}; see trialkit why --help")
    if not paths or not paths[0]:
        raise UsageError("why needs a case id: trialkit why <case> [paths...]")
    if values.get("run") == "":
        raise UsageError("--run must be a non-empty run id")
    fmt = values.get("format", "text")
    if fmt not in ("text", "json"):
        raise UsageError(f"--format for why must be text or json, got {json.dumps(fmt)}")
    return Arguments(
        "why",
        paths=paths[1:] or ["eval-results"],
        format=fmt,
        case_id=paths[0],
        eval_name=values.get("eval"),
        run_id=values.get("run"),
    )


def _report(paths: list[str], values: dict[str, Any]) -> Arguments:
    tags = values.get("tags")
    if tags is None and "open" in values:
        raise UsageError("--open needs the npm CLI; omit --open and open the HTML file yourself")
    if not paths:
        raise UsageError("report needs at least one path")
    if tags is not None:
        return _tags(paths, values, tags)
    fmt = values.get("format", "html")
    if fmt not in ("html", "markdown", "json"):
        raise UsageError(f'--format must be html, markdown or json, got "{fmt}"')
    out = values.get("out", "trialkit-report.html" if fmt == "html" else "-")
    return Arguments("report", paths=paths, format=fmt, out=out, summary=_summary_options(values))


def _tags(paths: list[str], values: dict[str, Any], prefix: str) -> Arguments:
    """`report --tags`: a table of one run per series, so the history options do not apply."""
    if prefix == "":
        raise UsageError("--tags needs a non-empty prefix")
    for name in ("mark", "k", "open"):
        if name in values:
            raise UsageError(f"--tags does not take --{name}")
    fmt = values.get("format", "text")
    if fmt not in ("text", "markdown", "json"):
        raise UsageError(f'--tags needs --format text, markdown or json, got "{fmt}"')
    return Arguments(
        "report",
        paths=paths,
        format=fmt,
        out=values.get("out", "-"),
        summary=_summary_options(values),
        tags=prefix,
    )


def _summary_options(values: dict[str, Any]) -> SummaryOptions:
    since = values.get("since")
    last = values.get("last")
    k = values.get("k")
    return SummaryOptions(
        by=_by(values.get("by")),
        mark=_list(values["mark"]) if "mark" in values else None,
        eval_name=values.get("eval"),
        since=_since(since) if since is not None else None,
        last=_integers(last, "last")[0] if last is not None else None,
        k=_integers(k, "k") if k is not None else None,
    )


def _compare(paths: list[str], values: dict[str, Any]) -> Arguments:
    if len(paths) != 2:
        raise UsageError("compare needs two paths: a base and a head")
    fmt = values.get("format", "text")
    if fmt not in ("text", "markdown", "json"):
        raise UsageError(f'--format must be text, markdown or json, got "{fmt}"')
    base = _selectors("base-config", values.get("base-config", []))
    head = _selectors("head-config", values.get("head-config", []))
    k = values.get("k")
    flips = _flips(values.get("gate-flips"))
    allow_removed = values.get("allow-removed")
    if allow_removed is not None and any(name == "" for name in allow_removed):
        raise UsageError('--allow-removed must be a non-empty eval name, got ""')
    options = ComparisonSettings(
        by=_by(values.get("by")),
        gate_flips=flips,
        gate_rate=not values.get("no-gate-rate", False),
        max_cost=_max_cost(values.get("max-cost")),
        min_coverage=_min_coverage(values.get("min-coverage")),
        allow_dataset_change=values.get("allow-dataset-change", False),
        k=_integers(k, "k") if k is not None else None,
        allow_removed=allow_removed,
    )
    return Arguments(
        "compare",
        paths=paths,
        format=fmt,
        out=values.get("out", "-"),
        compare=options,
        eval_name=values.get("eval"),
        base_config=base,
        head_config=head,
        fail_on_regression=values.get("fail-on-regression", False),
        allow_missing_base=values.get("allow-missing-base", False),
    )
