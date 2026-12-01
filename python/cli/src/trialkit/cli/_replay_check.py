"""Internal workflow verification of native runner results and trialkit recording."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any
from xml.etree import ElementTree

from trialkit.cli._args import UsageError
from trialkit.cli._history.read import read_replay_history
from trialkit.cli._history.types import HistoryRun

_MAX_REPORT_BYTES = 64 * 1024 * 1024


def _counts(runs: list[HistoryRun]) -> tuple[int, int]:
    tests = 0
    failed = 0
    for run in runs:
        tests += len(run["cases"]) + int(bool(run["checks"]))
        failed += len([case for case in run["cases"] if case["outcome"] in ("fail", "error")])
        failed += int(any(check["outcome"] in ("fail", "error") for check in run["checks"]))
    return tests, failed


def _has_quality_failure(runs: list[HistoryRun]) -> bool:
    return any(case["outcome"] == "fail" for run in runs for case in run["cases"]) or any(
        check["outcome"] == "fail" for run in runs for check in run["checks"]
    )


def _json_assertion(test: object, runner: str) -> bool:
    if not isinstance(test, dict):
        return False
    status = test.get("status")
    if runner in ("jest", "vitest") and status == "failed":
        failures = test.get("failureMessages")
        return isinstance(failures, list) and len(failures) == 1 and isinstance(failures[0], str)
    return status in ("passed", "failed", "pending", "skipped", "todo", "disabled")


def _json_file(file: object, runner: str) -> bool:
    if not isinstance(file, dict) or not isinstance(file.get("assertionResults"), list):
        return False
    if file.get("testExecError") is not None or (runner == "vitest" and file.get("message") != ""):
        return False
    if file.get("status") not in ("passed", "failed") or not file["assertionResults"]:
        return False
    return all(_json_assertion(test, runner) for test in file["assertionResults"])


def _json_report(text: str, runner: str, runs: list[HistoryRun]) -> bool:
    report: Any = json.loads(text)
    if not isinstance(report, dict) or not isinstance(report.get("testResults"), list):
        return False
    tests, failed = _counts(runs)
    if report.get("numTotalTests") != tests or report.get("numFailedTests") != failed:
        return False
    if report.get("numPendingTestSuites") != 0 or report.get("wasInterrupted") is True:
        return False
    if runner == "jest" and report.get("numRuntimeErrorTestSuites") != 0:
        return False
    return bool(report["testResults"]) and all(
        _json_file(file, runner) for file in report["testResults"]
    )


def _tap_report(text: str, runs: list[HistoryRun]) -> bool:
    tests, failed = _counts(runs)

    def count(name: str) -> int | None:
        matches = re.findall(rf"^# {name} (\d+)$", text, re.MULTILINE)
        return int(matches[0]) if len(matches) == 1 else None

    if not re.search(r"^TAP version 13$", text, re.MULTILINE) or not re.search(
        r"^# duration_ms [\d.]+\s*$", text, re.MULTILINE
    ):
        return False
    if count("tests") != tests or count("fail") != failed or count("cancelled") != 0:
        return False
    if re.search(r"^\s+(?:exitCode|signal):|^Bail out!|^# (?:Error|Warning):", text, re.MULTILINE):
        return False
    return all(
        kind in ("testCodeFailure", "subtestsFailed")
        for kind in re.findall(r"^\s+failureType: ['\"]([^'\"]+)['\"]$", text, re.MULTILINE)
    )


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
        tests = int(suite.get("tests", "-1"))
        failures = int(suite.get("failures", "-1"))
        if tests < 0 or failures < 0:
            return False
        ran_tests = ran_tests or tests > 0
        failed = failed or failures > 0
    return ran_tests and failed == (exit_code == "1")


def check_replay(args: list[str]) -> tuple[int, str]:
    if (
        len(args) != 6
        or args[0] not in ("vitest", "jest", "node-test", "pytest")
        or args[4] not in ("head", "base")
    ):
        raise UsageError(
            "_check-replay requires runner, exit code, report, results, "
            "head|base and comparison path"
        )
    runner, exit_code, report, results, side, output = args
    accepted = False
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
        if exit_code == "1" and not _has_quality_failure(history["runs"]):
            raise ValueError("runner exit 1 has no recorded quality failure")
        path = Path(report)
        if path.stat().st_size > _MAX_REPORT_BYTES:
            raise ValueError("runner report exceeds 64 MiB")
        text = path.read_text(encoding="utf-8")
        if runner == "pytest":
            accepted = _pytest_report(text, exit_code)
        else:
            accepted = (
                _tap_report(text, history["runs"])
                if runner == "node-test"
                else _json_report(text, runner, history["runs"])
            )
    except (OSError, ValueError, TypeError, RecursionError, ElementTree.ParseError):
        accepted = False
    if accepted:
        return 0, ""
    notice = (
        f"Runner failure: the {side} replay did not finish and record every eval "
        f"(runner {runner}, exit {json.dumps(exit_code)}, report {json.dumps(report)}). "
        "Fix the replay errors and run it again."
    )
    with Path(output).open("a", encoding="utf-8", newline="\n") as stream:
        stream.write(f"\n> {notice}\n")
    return 1, f"trialkit: {notice}\n"
