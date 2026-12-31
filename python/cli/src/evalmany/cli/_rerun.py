"""Print a shell command for the recorded tests without running it."""

from __future__ import annotations

import re
from collections.abc import Collection, Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from evalmany.cli._model._counts import sum_counts
from evalmany.core.adapter import RunnerTest
from evalmany.core.util import trim_text

_MAX_COMMAND = 4096
_REGEX_META = re.compile(r"[.*+?^${}()|\[\]\\]")
_UNPRINTABLE = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff]")
_FILE_ROOT = re.compile(r"^(?:[/\\]|[A-Za-z]:)")
_GLOB = re.compile(r"[\[\]{}()?*\\]")


@dataclass(slots=True)
class _NameMatch:
    requested: int
    total: int
    other: int = 0


def _test_group(
    cases: Collection[Mapping[str, Any]],
) -> tuple[RunnerTest | None, dict[str, _NameMatch]]:
    target: RunnerTest | None = None
    names: dict[str, _NameMatch] = {}
    size = 0
    for record in cases:
        if record["outcome"] not in ("fail", "error"):
            continue
        test: RunnerTest | None = record.get("test")
        if test is None or not _compatible(test, target):
            return None, names
        target = test
        name = _selector(test)
        if name is None:
            return None, names
        count = test.get("selectorMatches", 1)
        match = names.get(name)
        if match is None:
            size += len(name) + 1
            if size > _MAX_COMMAND:
                return None, names
            names[name] = _NameMatch(1, count)
        else:
            match.requested += 1
            match.total = max(match.total, count)
    return target, names


def rerun_hint(cases: Collection[Mapping[str, Any]]) -> str:
    target, names = _test_group(cases)
    if target is None:
        return ""
    command = _command(target, names)
    if not command or len(command.encode("utf-8")) > _MAX_COMMAND:
        return ""
    other = _other_matches(cases, target, names)
    if other is None:
        return ""
    notice = ""
    if other:
        noun = "test" if other == 1 else "tests"
        notice = f"also reruns: {other} other recorded {noun} with the same name\n"
    return f"Rerun failed or errored cases (POSIX shell):\n{notice}{command}\n"


def _other_matches(
    cases: Collection[Mapping[str, Any]], target: RunnerTest, names: dict[str, _NameMatch]
) -> int | None:
    path_filter = target["file"].lower() if target["runner"] == "vitest" else None
    for record in cases:
        test: RunnerTest | None = record.get("test")
        if (
            record["outcome"] in ("fail", "error")
            or test is None
            or test["runner"] != target["runner"]
        ):
            continue
        name = _selector(test)
        match = names.get(name) if name is not None else None
        if match is None:
            continue
        if test["file"] == target["file"]:
            match.other += 1
        elif path_filter is not None and path_filter in test["file"].lower():
            return None
    return sum_counts(
        "other rerun tests",
        (max(match.other, match.total - match.requested) for match in names.values()),
    )


def _compatible(test: RunnerTest, target: RunnerTest | None) -> bool:
    file = test["file"]
    return (
        len(file) <= _MAX_COMMAND
        and not _FILE_ROOT.match(file)
        and not _UNPRINTABLE.search(file)
        and not _UNPRINTABLE.search(test["name"])
        and (target is None or (test["runner"], file) == (target["runner"], target["file"]))
    )


def _selector(target: RunnerTest) -> str | None:
    runner, name = target["runner"], target["name"]
    if runner == "vitest":
        return name
    if runner == "jest":
        return name if target.get("exact") is True else None
    if runner == "pytest":
        return name
    ancestors = target.get("ancestors")
    if not ancestors or _GLOB.search(target["file"]):
        return None
    parts = [*ancestors, name]
    if any(not part or " > " in part or _UNPRINTABLE.search(part) for part in parts):
        return None
    return trim_text(" ".join(parts)) or None


def _command(target: RunnerTest, names: Iterable[str]) -> str:
    runner, file = target["runner"], target["file"]
    path = _posix("./" + file)
    if runner == "pytest":
        prefix = file + "::"
        if any(not name.startswith(prefix) or len(name) == len(prefix) for name in names):
            return ""
        return "python -m pytest " + " ".join(_posix(_argument_path(name)) for name in names)
    alternatives = "|".join(_REGEX_META.sub(lambda match: "\\" + match[0], name) for name in names)
    pattern = _posix(rf"^(?:{alternatives})$")
    if runner == "vitest":
        return f"npx vitest run {path} -t {pattern}"
    if runner == "jest":
        return f"npx jest --runTestsByPath {path} -t {pattern}"
    return f"node --test --test-name-pattern={pattern} {path}"


def _argument_path(value: str) -> str:
    return "./" + value if value.startswith(("-", "@")) else value


def _posix(value: str) -> str:
    return "'" + value.replace("'", "'\"'\"'") + "'"
