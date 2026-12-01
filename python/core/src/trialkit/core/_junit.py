"""The JUnit XML reporter: `junit_file`.

It is the twin of `junitFile` in `@trialkit/report-junit`. The two write the same bytes for the same
events (`spec/fixtures/junit/`): a test suite for the run, a test case for each case and one for
each set check.
"""

from __future__ import annotations

import os
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Literal

from trialkit.core._events import (
    CaseCompleted,
    CheckCompleted,
    ErrorEvent,
    Event,
    Reporter,
    RunCompleted,
    RunStarted,
)
from trialkit.core._jsontext import javascript_items, js_number
from trialkit.core._logs import LOG_ATTACHMENT, format_logs, is_log_entry
from trialkit.core._reporters import run_file_path
from trialkit.core._results import Attachment
from trialkit.core._util import to_fixed

# The characters that XML 1.0 forbids, with the lone surrogates (Python counts code points).
_FORBIDDEN = re.compile("[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]")
_IDENTITY = re.compile(r"_x[0-9a-fA-F]{4}_|" + _FORBIDDEN.pattern)
_TEXT_ESCAPES = {"&": "&amp;", "<": "&lt;", ">": "&gt;", "\r": "&#13;"}
_ATTRIBUTE_ESCAPES = {
    **_TEXT_ESCAPES,
    '"': "&quot;",
    "'": "&apos;",
    "\t": "&#9;",
    "\n": "&#10;",
}
_TEXT_CHARACTERS = re.compile("[&<>\r]")
_ATTRIBUTE_CHARACTERS = re.compile("[&<>\"'\t\n\r]")

_Kind = Literal["pass", "failure", "error", "skipped"]


@dataclass(frozen=True, slots=True)
class _Trial:
    """What the reporter keeps of a trial: enough for the report, without the score data."""

    number: int
    outcome: str
    duration_ms: float
    # The scores that did not pass: name, value and reason.
    failing: list[tuple[str, float, str | None]]
    error: ErrorEvent | None


@dataclass(slots=True)
class _Run:
    """Open-case events and completed JUnit records, collected until `RunCompleted`."""

    started: RunStarted
    # Trials by case id, in the order that they ended.
    trials: dict[str, list[_Trial]] = field(default_factory=dict)
    # The log entries by case id and trial number.
    logs: dict[str, dict[int, list[Attachment]]] = field(default_factory=dict)
    cases: list[_TestCase] = field(default_factory=list)
    checks: list[CheckCompleted] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class _TestCase:
    """One `testcase`. `kind` is the child element that marks its outcome: `pass` has none."""

    name: str
    kind: _Kind
    # Milliseconds. `None` for a set check: its events have no duration.
    duration_ms: float | None = None
    # The run verdict has a class name that no case and no check has.
    run_verdict: bool = False
    # Set checks must not share an identity with a user-named case.
    set_check: bool = False
    message: str | None = None
    # The details of the failing trials, or the value of a set check.
    body: str | None = None
    # The `system-out` note of a case.
    output: str | None = None


class _JunitFile:
    def __init__(self, path_of: Callable[[RunStarted], str]) -> None:
        self._path = path_of
        self._runs: dict[str, _Run] = {}

    def on_event(self, event: Event) -> None:
        run_id = event["runId"]
        if event["type"] == "RunStarted":
            self._runs[run_id] = _Run(event)
            return
        run = self._runs.get(run_id)
        if run is None:
            return
        if event["type"] == "AttachmentAdded":
            if event["name"] == LOG_ATTACHMENT and is_log_entry(event["value"]):
                trials = run.logs.setdefault(event["caseId"], {})
                trials.setdefault(event["trial"], []).append(
                    Attachment(event["name"], event["value"])
                )
        elif event["type"] == "TrialCompleted":
            run.trials.setdefault(event["caseId"], []).append(
                _Trial(
                    number=event["trial"],
                    outcome=event["outcome"],
                    duration_ms=event["durationMs"],
                    failing=[
                        (score["name"], score["value"], score.get("reason"))
                        for score in event["scores"]
                        if not score["pass"]
                    ],
                    error=event.get("error"),
                )
            )
        elif event["type"] == "CaseCompleted":
            run.cases.append(
                _case_test_case(
                    event,
                    run.trials.pop(event["caseId"], []),
                    run.logs.pop(event["caseId"], None),
                )
            )
        elif event["type"] == "CheckCompleted":
            run.checks.append(event)
        elif event["type"] == "RunCompleted":
            del self._runs[run_id]
            xml = _junit_xml(run, event)
            _publish_xml(self._path(run.started), xml)


def junit_file(
    *, dir: str | os.PathLike[str] | None = None, path: str | os.PathLike[str] | None = None
) -> Reporter:
    """Writes one JUnit XML file per run, when the run completes.

    The file has a test suite for the run, a test case for each case and one for each set check. It
    keeps its state for each run, so one reporter can serve several runs. Give exactly one of the
    two options, as a non-empty string or path, as for `jsonl_file`: a wrong option raises a
    `TypeError` when you create the reporter.

    - `dir`: creates the directory and writes `<dir>/<slug>.<run id>.xml`, with the slug of
      `jsonl_file`.
    - `path`: writes exactly this file and creates its parent directories. The file is opened for
      exclusive creation: when it exists, the reporter fails with a message that tells you to
      delete it or to use `dir`, and the error is in `RunResult.reporter_errors`.

    A run that never completes writes no file. Each test case has the sum of the durations of its
    trials as its `time`, in seconds with three decimals; a set check has none. A `fail` case is a
    `failure` and an `error` case an `error`; a `skip` or `xfail` case is `skipped`. A run that
    stopped early, or did not pass without a case that failed or errored, adds the test case `run`
    as a `failure`. The text of the file has no character that XML 1.0 forbids.
    """
    return _JunitFile(run_file_path("junit_file", dir, path, "xml"))


def _publish_xml(target: str, xml: str) -> None:
    parent = os.path.dirname(target) or "."
    os.makedirs(parent, exist_ok=True)
    draft = os.path.join(parent, f".trialkit-junit-{uuid.uuid4().hex}.tmp")
    created = False
    failure: BaseException | None = None
    try:
        with open(draft, "x", encoding="utf-8", newline="\n") as file:
            created = True
            try:
                file.write(xml)
            except BaseException as error:
                failure = error
    except BaseException as error:
        if not created:
            raise
        if failure is None:
            failure = error
    if failure is None:
        try:
            os.link(draft, target)
        except FileExistsError as error:
            failure = FileExistsError(
                f"junit_file: {target} already exists; delete it, or use dir for one file per run"
            )
            failure.__cause__ = error
        except BaseException as error:
            failure = error
    try:
        os.unlink(draft)
    except OSError as cleanup:
        message = f"junit_file: could not remove draft {draft}; remove it before retry: {cleanup}"
        if failure is not None and not isinstance(failure, Exception):
            failure.add_note(message)
            raise failure from failure.__cause__
        raise OSError(message) from (failure if failure is not None else cleanup)
    if failure is not None:
        raise failure


def _identity(value: str) -> str:
    """Preserve illegal identity characters and reserve literal escape spellings."""
    return _IDENTITY.sub(
        lambda match: (
            "_x005f_" + match[0][1:] if match[0].startswith("_") else f"_x{ord(match[0]):04x}_"
        ),
        value,
    )


def _escape_text(value: str) -> str:
    """Escapes element text. Drops the characters that XML 1.0 forbids."""
    return _TEXT_CHARACTERS.sub(
        lambda match: _TEXT_ESCAPES[match.group()], _FORBIDDEN.sub("", value)
    )


def _escape_attribute(value: str) -> str:
    """Escapes an attribute value. A tab and a line break survive: parsers would read a space."""
    return _ATTRIBUTE_CHARACTERS.sub(
        lambda match: _ATTRIBUTE_ESCAPES[match.group()], _FORBIDDEN.sub("", value)
    )


def _attributes(values: dict[str, str | None]) -> str:
    """` name="value"` for each value that is not `None`, in key order."""
    return "".join(
        f' {name}="{_escape_attribute(value)}"'
        for name, value in values.items()
        if value is not None
    )


def _seconds(milliseconds: float) -> str:
    """Milliseconds as seconds with three decimals."""
    return to_fixed(milliseconds / 1000, 3)


def _junit_xml(run: _Run, completed: RunCompleted) -> str:
    """The JUnit XML document of one run. Each case and each set check is one `testcase`."""
    cases = [*run.cases, *(_check_test_case(c) for c in run.checks)]
    summary = completed["summary"]
    stopped_by = summary.get("stoppedBy")
    if stopped_by is not None or not (
        summary["ok"] or any(case.kind in ("failure", "error") for case in cases)
    ):
        cases.append(
            _TestCase(
                name="run",
                kind="failure",
                run_verdict=True,
                message="run did not pass"
                if stopped_by is None
                else f"run stopped early ({stopped_by})",
            )
        )

    def count(kind: _Kind) -> str:
        return str(sum(1 for case in cases if case.kind == kind))

    started = run.started
    eval_name = started["evalName"]
    properties = [
        ("dataset.hash", started["dataset"]["hash"]),
        ("trialkit.run_id", started["runId"]),
        ("trialkit.ok", "true" if summary["ok"] else "false"),
        *([("trialkit.stopped_by", stopped_by)] if stopped_by is not None else []),
        *(
            [("trialkit.config_hash", started["configHash"])]
            if started.get("configHash") is not None
            else []
        ),
        *((f"label.{name}", value) for name, value in javascript_items(started["labels"])),
    ]
    return "\n".join(
        [
            '<?xml version="1.0" encoding="UTF-8"?>',
            "<testsuites>",
            "  <testsuite"
            + _attributes(
                {
                    "name": eval_name,
                    "tests": str(len(cases)),
                    "failures": count("failure"),
                    "errors": count("error"),
                    "skipped": count("skipped"),
                    "time": _seconds(summary["durationMs"]),
                    "timestamp": started["time"],
                }
            )
            + ">",
            "    <properties>",
            *(
                "      <property" + _attributes({"name": name, "value": value}) + "/>"
                for name, value in properties
            ),
            "    </properties>",
            *(_render_test_case(eval_name, case) for case in cases),
            "  </testsuite>",
            "</testsuites>",
            "",
        ]
    )


def _case_test_case(
    case: CaseCompleted, trials: list[_Trial], logs: dict[int, list[Attachment]] | None
) -> _TestCase:
    # Add in the order of the trials, as `reduce` does in TypeScript. `sum()` of Python 3.12 and
    # later compensates, and its result can differ from the plain sum in the last bit.
    duration_ms = 0.0
    for trial in trials:
        duration_ms += trial.duration_ms
    log_text = "\n".join(
        f"trial {trial}: {line}"
        for trial, entries in (logs or {}).items()
        for line in format_logs(entries)
    )
    outcome = case["outcome"]
    reason = case.get("reason")
    output = "\n".join(
        part
        for part in (
            (reason if reason is not None else "known failure passed")
            if outcome == "xpass"
            else "",
            log_text,
        )
        if part
    )
    base = _TestCase(
        name=case["caseId"], kind="pass", duration_ms=duration_ms, output=output or None
    )
    if outcome in ("pass", "xpass"):
        return base
    if outcome == "fail":
        message = reason if reason is not None else "case failed"
        return _marked(base, "failure", message, _trial_details(trials))
    if outcome == "error":
        message = reason if reason is not None else "case errored"
        return _marked(base, "error", message, _trial_details(trials))
    if outcome == "skip":
        return _marked(base, "skipped", reason if reason is not None else "skipped", None)
    return _marked(base, "skipped", f"known failure: {reason if reason is not None else ''}", None)


def _marked(base: _TestCase, kind: _Kind, message: str, body: str | None) -> _TestCase:
    return replace(base, kind=kind, message=message, body=body)


def _check_test_case(check: CheckCompleted) -> _TestCase:
    name = f"set checks > {check['name']}"
    value = check.get("value")
    body = None if value is None else f"value {js_number(value)}"
    reason = check.get("reason")
    outcome = check["outcome"]
    if outcome == "pass":
        return _TestCase(name=name, set_check=True, kind="pass")
    if outcome == "fail":
        return _TestCase(
            name=name,
            set_check=True,
            kind="failure",
            message=reason if reason is not None else "check failed",
            body=body,
        )
    if outcome == "error":
        return _TestCase(
            name=name,
            set_check=True,
            kind="error",
            message=reason if reason is not None else "check errored",
            body=body,
        )
    return _TestCase(
        name=name,
        set_check=True,
        kind="skipped",
        message=reason if reason is not None else "skipped",
    )


def _trial_details(trials: list[_Trial]) -> str:
    """One block per trial that did not pass: its outcome, the failing scores, and the error."""
    blocks: list[str] = []
    for trial in trials:
        if trial.outcome == "pass":
            continue
        lines = [f"trial {trial.number}: {trial.outcome}"]
        for name, value, reason in trial.failing:
            lines.append(f"  {name}: value {js_number(value)}{f', {reason}' if reason else ''}")
        if trial.error:
            lines.append(_describe_error(trial.error))
        blocks.append("\n".join(lines))
    return "\n".join(blocks)


def _describe_error(error: ErrorEvent) -> str:
    """`Name: message`, then each cause as `  caused by Name: message`, then the stacks.

    The stacks go from the innermost cause to the outer error, as TypeScript writes them.
    """
    chain = [error]
    while chain[-1].get("cause"):
        chain.append(chain[-1]["cause"])
    return "\n".join(
        [
            f"{chain[0]['name']}: {chain[0]['message']}",
            *(f"  caused by {cause['name']}: {cause['message']}" for cause in chain[1:]),
            *(item["stack"] for item in reversed(chain) if item.get("stack")),
        ]
    )


def _render_test_case(classname: str, case: _TestCase) -> str:
    if case.set_check:
        classname += " [set checks]"
    opening = "    <testcase" + _attributes(
        {
            "classname": _identity(f"{classname} [run verdict]" if case.run_verdict else classname),
            "name": _identity(case.name),
            "time": None if case.duration_ms is None else _seconds(case.duration_ms),
        }
    )
    children: list[str] = []
    if case.kind != "pass":
        message = _attributes({"message": case.message})
        children.append(
            f"      <{case.kind}{message}>{_escape_text(case.body)}</{case.kind}>"
            if case.body
            else f"      <{case.kind}{message}/>"
        )
    if case.output is not None:
        children.append(f"      <system-out>{_escape_text(case.output)}</system-out>")
    if not children:
        return opening + "/>"
    return "\n".join([opening + ">", *children, "    </testcase>"])
