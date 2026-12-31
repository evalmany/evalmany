"""Show the recorded evidence of one case in one run."""

from __future__ import annotations

import heapq
import json
import re
import sys
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from evalmany.cli._args import Arguments, UsageError
from evalmany.cli._history.decode import (
    CaseCompletedEvent,
    CaseStartedEvent,
    DecodedEvent,
    StartedEvent,
    TrialEvent,
    TrialScore,
    projected_files,
)
from evalmany.cli._history.read import _file_warnings
from evalmany.cli._json import to_json
from evalmany.cli._model._counts import safe_count
from evalmany.cli._output import _write
from evalmany.cli._rerun import rerun_hint
from evalmany.cli._util import compare_names, names_order
from evalmany.core import ReadEvent, ReadRun
from evalmany.core.internal import js_number, parse_time

_LIMIT = 20
_TEXT_LIMIT = 300
_UNSAFE_TEXT = re.compile(r"[\x7f-\x9f\u2028\u2029\ud800-\udfff]")


@dataclass(slots=True)
class _Trial:
    event: ReadEvent | None = None
    completed: TrialEvent | None = None
    attachments: list[str] = field(default_factory=list)
    omitted_attachments: int = 0


@dataclass(slots=True)
class _Selection:
    started: StartedEvent
    cases: dict[str, dict[str, Any]]
    trials: dict[int, _Trial]


def why(args: Arguments, warn: Callable[[str], None]) -> int:
    for path in args.paths:
        if not path or not Path(path).exists():
            raise UsageError(
                f"{path}: no such file or directory; run an eval or pass a history path"
            )
    warning_count = 0

    def on_warning(message: str) -> None:
        nonlocal warning_count
        warning_count += 1
        if warning_count <= 10:
            warn(_shown(_clip(message))[1:-1])

    selected, ids, names = _search(args, on_warning)
    if warning_count > 10:
        warn(f"{warning_count - 10} more history warnings omitted")
    if selected is None:
        nearest = ", ".join(_shown(_clip(case)) for case in _nearest(args.case_id, ids))
        hint = (
            f" Nearest case ids: {nearest}."
            if nearest
            else " Check --eval, --run, and the history paths."
        )
        _write(
            sys.stderr,
            f"evalmany why: no case {_shown(_clip(args.case_id))} in the selected runs.{hint}\n",
        )
        return 1
    result = _explain(selected, args.case_id)
    if names is not None:
        names.discard(selected.started.eval_name)
    text = (
        to_json(result)
        if args.format == "json"
        else _render(result, names) + rerun_hint(selected.cases.values())
    )
    _write(sys.stdout, text)
    return 0


def _search(
    args: Arguments, warn: Callable[[str], None]
) -> tuple[_Selection | None, set[str], set[str] | None]:
    selected: _Selection | None = None
    ids: set[str] = set()
    names: set[str] | None = (
        set() if args.format != "json" and args.eval_name is None and args.run_id is None else None
    )
    for found, projected in projected_files(
        args.paths,
        run_ids=None if args.run_id is None else [args.run_id],
        attachment_names_for_case=args.case_id,
    ):
        for warning in _file_warnings(found.file, found.problems):
            warn(warning)
        for run in found.runs:
            started = projected.get(id(run.events[0]))
            if not isinstance(started, StartedEvent) or (
                args.eval_name is not None and started.eval_name != args.eval_name
            ):
                continue
            if selected is not None and _older(started, selected.started):
                if (
                    names is not None
                    and started.eval_name not in names
                    and _case_appears(run, projected, args.case_id)
                ):
                    names.add(started.eval_name)
                continue
            evidence = _collect(
                run, projected, started, args.case_id, ids if selected is None else None
            )
            if evidence is not None:
                if names is not None:
                    names.add(started.eval_name)
                selected = evidence
                ids.clear()
    return selected, ids, names


def _case_appears(run: ReadRun, projected: dict[int, DecodedEvent], case_id: str) -> bool:
    for event in run.events:
        decoded = projected.get(id(event))
        if isinstance(decoded, CaseStartedEvent) and decoded.case_id == case_id:
            return True
        if isinstance(decoded, CaseCompletedEvent) and decoded.record["caseId"] == case_id:
            return True
    return False


def _older(a: StartedEvent, b: StartedEvent) -> bool:
    first, second = parse_time(a.time), parse_time(b.time)
    assert first is not None
    assert second is not None
    return first < second or (first == second and compare_names(a.run_id, b.run_id) < 0)


def _collect(
    run: ReadRun,
    projected: dict[int, DecodedEvent],
    started: StartedEvent,
    case_id: str,
    ids: set[str] | None,
) -> _Selection | None:
    cases: dict[str, dict[str, Any]] = {}
    trials: dict[int, _Trial] = {}
    found = False
    for event in run.events:
        decoded = projected.get(id(event))
        if isinstance(decoded, CaseCompletedEvent):
            name = decoded.record["caseId"]
            cases[name] = decoded.record
        elif isinstance(decoded, CaseStartedEvent):
            name = decoded.case_id
        else:
            _add_trial(event, decoded, case_id, trials)
            continue
        if ids is not None:
            ids.add(name)
        found = found or name == case_id
    if not found:
        return None
    for attachment in run.attachments:
        number = attachment.get("trial")
        item = trials.get(int(number)) if safe_count(number) else None
        if item is not None:
            if len(item.attachments) < _LIMIT:
                item.attachments.append(_clip(attachment["name"]))
            else:
                item.omitted_attachments += 1
    return _Selection(started, cases, trials)


def _add_trial(
    event: ReadEvent, decoded: DecodedEvent | None, case_id: str, trials: dict[int, _Trial]
) -> None:
    if event.get("caseId") != case_id:
        return
    if isinstance(decoded, TrialEvent):
        item = trials.get(decoded.trial)
        if item is None:
            item = trials[decoded.trial] = _Trial()
        item.event, item.completed = event, decoded
    elif event["type"] == "TrialStarted":
        number = event.get("trial")
        if safe_count(number) and number >= 1 and number not in trials:
            trials[int(number)] = _Trial()


def _explain(selection: _Selection, case_id: str) -> dict[str, Any]:
    started, cases, trials = selection.started, selection.cases, selection.trials
    record = cases.get(case_id, {})
    result = {
        "runId": _clip(started.run_id),
        "evalName": _clip(started.eval_name),
        "caseId": _clip(case_id),
        "outcome": record.get("outcome"),
    }
    if "reason" in record:
        result["reason"] = _clip(record["reason"])
    return {
        **result,
        "verdict": started.policy["verdict"],
        "trials": [_trial(number, trials[number]) for number in heapq.nsmallest(_LIMIT, trials)],
        "omittedTrials": max(0, len(trials) - _LIMIT),
    }


def _trial(number: int, item: _Trial) -> dict[str, Any]:
    completed = item.completed
    scores = [] if completed is None else completed.scores
    trial: dict[str, Any] = {
        "trial": number,
        "outcome": None if completed is None else completed.outcome,
        "scores": [_score(score) for score in scores[:_LIMIT]],
    }
    error = item.event.get("error") if item.event else None
    if isinstance(error, dict):
        trial["error"] = {"name": _clip(error["name"]), "message": _clip(error["message"])}
    if completed and completed.error_detail and "errorClass" in completed.error_detail:
        trial["errorClass"] = completed.error_detail["errorClass"]
    return {
        **trial,
        "attachments": item.attachments,
        "omittedScores": max(0, len(scores) - _LIMIT),
        "omittedAttachments": item.omitted_attachments,
    }


def _score(score: TrialScore) -> dict[str, Any]:
    result = {
        "name": _clip(score.name),
        "version": _clip(score.version),
        "value": score.value,
        "pass": score.passed,
    }
    if score.reason is not None:
        result["reason"] = _clip(score.reason)
    if score.judge:
        result["judge"] = {key: _clip(value) for key, value in score.judge.items()}
    return result


def _render(result: dict[str, Any], other_evals: set[str] | None) -> str:
    lines = [
        f"{_shown(result['caseId'])}: {result['outcome'] or 'no completion recorded'}",
        f"Eval {_shown(result['evalName'])}, run {_shown(result['runId'])}",
    ]
    if other_evals:
        names = ", ".join(_shown(_clip(name)) for name in sorted(other_evals, key=names_order))
        lines.append(f"Case also appears in {names}; use --eval to select an eval.")
    verdict = result["verdict"]
    lines.append(
        f"Verdict: {verdict}"
        if isinstance(verdict, str)
        else f"Verdict: at least {verdict['atLeast']} passes"
    )
    if "reason" in result:
        lines.append(f"Reason: {_shown(result['reason'])}")
    for trial in result["trials"]:
        lines.extend(_trial_lines(trial))
    if result["omittedTrials"]:
        lines.append(f"… {result['omittedTrials']} more trials")
    return "\n".join(lines) + "\n"


def _trial_lines(trial: dict[str, Any]) -> list[str]:
    lines = [f"Trial {trial['trial']}: {trial['outcome'] or 'no completion recorded'}"]
    for score in trial["scores"]:
        name, version = score["name"], score["version"]
        if "judge" in score:
            title = f"Judge {_shown(name)} ({_shown(version)[1:-1]})"
        else:
            title = f"Score {_shown(f'{name}@{version}')}"
        status = "pass" if score["pass"] else "fail"
        reason = f" — {_shown(score['reason'])}" if "reason" in score else ""
        lines.append(f"  {title}: {js_number(score['value'])} ({status}){reason}")
    if "error" in trial or "errorClass" in trial:
        error = trial.get("error")
        classification = f" ({trial['errorClass']})" if "errorClass" in trial else ""
        detail = f": {_shown(error['name'])} — {_shown(error['message'])}" if error else ""
        lines.append(f"  Error{classification}{detail}")
    if trial["attachments"]:
        lines.append("  Attachments: " + ", ".join(map(_shown, trial["attachments"])))
    for field_name, label in (("omittedScores", "scores"), ("omittedAttachments", "attachments")):
        if trial[field_name]:
            lines.append(f"  … {trial[field_name]} more {label}")
    return lines


def _clip(text: str) -> str:
    extra = len(text) - _TEXT_LIMIT
    return f"{text[:_TEXT_LIMIT]}… (+{extra} chars)" if extra > 0 else text


def _shown(value: str) -> str:
    return _UNSAFE_TEXT.sub(lambda m: f"\\u{ord(m[0]):04x}", json.dumps(value, ensure_ascii=False))


def _nearest(query: str, ids: set[str]) -> list[str]:
    prefix = query[:_TEXT_LIMIT]
    trailing = len(query) - len(prefix)
    return heapq.nsmallest(
        5,
        ids,
        key=lambda case: (
            _distance(prefix, case[:_TEXT_LIMIT]) + abs(trailing - max(0, len(case) - _TEXT_LIMIT)),
            names_order(case),
        ),
    )


def _distance(a: str, b: str) -> int:
    row = list(range(1, len(a) + 1))
    for y, char in enumerate(b):
        diagonal, left = y, y + 1
        for x, other in enumerate(a):
            up = row[x]
            left = min(left + 1, up + 1, diagonal + (char != other))
            row[x], diagonal = left, up
    return row[-1] if row else len(b)
