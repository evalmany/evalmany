"""Internal workflow verification of native runner results and evalmany recording."""

from __future__ import annotations

import json
from pathlib import Path
from xml.etree import ElementTree

from evalmany.cli._args import UsageError
from evalmany.cli._history.read import read_replay_history
from evalmany.cli._history.types import HistoryRun

_MAX_REPORT_BYTES = 64 * 1024 * 1024


class _TerminalReplayError(ValueError):
    """A terminal eval error with a safe message for the workflow notice."""


def _quality_failure(runs: list[HistoryRun]) -> bool:
    failed = False
    for run in runs:
        for kind, results in (("eval case", run["cases"]), ("set check", run["checks"])):
            for item in results:
                if item["outcome"] == "error":
                    raise _TerminalReplayError(f"a recorded {kind} ended in error")
                if item["outcome"] == "fail":
                    failed = True
    return failed


def _pytest_report(text: str, exit_code: str) -> bool:
    report = ElementTree.fromstring(text)
    if report.tag not in ("testsuites", "testsuite"):
        return False
    suites = (report,) if report.tag == "testsuite" else report
    ran_tests = False
    failed = False
    for suite in suites:
        if suite.tag != "testsuite" or int(suite.get("errors", "-1")) != 0:
            return False
        failures = int(suite.get("failures", "-1"))
        if failures < 0:
            return False
        failed = failed or failures > 0
        if exit_code == "0":
            tests = int(suite.get("tests", "-1"))
            if tests < 0:
                return False
            ran_tests = ran_tests or tests > 0
    return failed if exit_code == "1" else ran_tests and not failed


def check_replay(args: list[str]) -> tuple[int, str]:
    if len(args) != 6 or args[4] not in ("head", "base"):
        raise UsageError(
            "_check-replay requires runner, exit code, report, results, head|base and notes path"
        )
    runner, exit_code, report, results, side, notes = args
    if runner != "pytest":
        raise UsageError(
            f"_check-replay runner {runner!r}: use pytest or run the TypeScript CLI for JS replays"
        )
    accepted = False
    detail = ""
    try:
        if exit_code not in ("0", "1"):
            raise ValueError("runner exit was not 0 or 1")
        history = read_replay_history(results)
        if not history["runs"] or any(
            not run["completed"] or "stoppedBy" in run for run in history["runs"]
        ):
            raise ValueError("eval recording is incomplete")
        if exit_code == "0" and not any(run["cases"] for run in history["runs"]):
            raise ValueError("runner exit 0 has no recorded eval case")
        failed = _quality_failure(history["runs"])
        if exit_code == "1" and not failed:
            raise ValueError("runner exit 1 has no recorded quality failure")
        path = Path(report)
        if path.stat().st_size > _MAX_REPORT_BYTES:
            raise ValueError("runner report exceeds 64 MiB")
        accepted = _pytest_report(path.read_text(encoding="utf-8"), exit_code)
    except _TerminalReplayError as cause:
        detail = f" Cause: {cause}."
    except (OSError, ValueError, TypeError, RecursionError, ElementTree.ParseError):
        accepted = False
    if accepted:
        return 0, ""
    notice = (
        f"Runner failure: the {side} replay did not finish and record every eval "
        f"(runner {runner}, exit {json.dumps(exit_code)}, report {json.dumps(report)}).{detail} "
        "Fix the replay errors and run it again."
    )
    with Path(notes).open("a", encoding="utf-8", newline="\n") as stream:
        stream.write(f"\n> {notice}\n")
    return 1, f"evalmany: {notice}\n"
