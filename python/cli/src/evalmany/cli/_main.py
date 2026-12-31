"""Command dispatch and exit codes for the Python CLI."""

from __future__ import annotations

import re
import stat
import sys
from collections.abc import Sequence
from pathlib import Path

from evalmany.cli._args import Arguments, UsageError, parse
from evalmany.cli._format import eval_text, plural
from evalmany.cli._history.read import read_comparison_history, read_history
from evalmany.cli._history.types import History, HistoryFile, HistoryRun
from evalmany.cli._json import to_json
from evalmany.cli._model._counts import UnsafeCountError
from evalmany.cli._model.compare import compare_selected
from evalmany.cli._model.config import ConfigAmbiguityError, RunSelection, select_configs
from evalmany.cli._model.gate import gate_failure, head_stopped, unpaired_failure
from evalmany.cli._model.sampling import CaseSampleError
from evalmany.cli._model.stats import FisherLimitError
from evalmany.cli._model.summary import summarize_history, summary_runs
from evalmany.cli._model.tags import summarize_tags
from evalmany.cli._model.types import Comparison, HistorySummary
from evalmany.cli._model.value import hash_value, show_apart
from evalmany.cli._output import _write, write_output
from evalmany.cli._rates import PassKLimitError
from evalmany.cli._rerun import rerun_hint
from evalmany.cli._util import names_order, start_order
from evalmany.cli._version import VERSION
from evalmany.core.internal import json_text

_USAGE = """Usage: evalmany <command> [options]
       evalmany --version

Commands:
  init                   Create a pytest eval and a pull-request workflow.
  doctor                 Check the setup and say what to fix.
  report <paths...>      Show how the results change over time.
  why <case> [paths...]  Explain the latest result of one case (default path: eval-results).
  compare <base> <head>  Show what changed between two sets of results.
  cases from-traces      Draft cases from trace exports.
  cases generate         Draft cases from source documents with a model.

Run "evalmany <command> --help" for command options.
Exit codes: 0 success, 1 failure, 2 invalid arguments.
"""


def _help(command: str) -> str:
    if command not in ("report", "compare", "why"):
        return _USAGE
    packaged = Path(__file__).with_name("cli-help.txt")
    source = (
        packaged
        if packaged.is_file()
        else Path(__file__).resolve().parents[5] / "spec/fixtures/cli/help.txt"
    )
    sections = re.split(r"\n(?=evalmany )", source.read_text(encoding="utf-8"))
    section = next(section for section in sections if section.startswith(f"evalmany {command} "))
    return (
        f"Usage: {section.rstrip()}\n"
        "  Exit code 2: invalid arguments. -h, --help shows this help.\n"
    )


def _stderr(text: str) -> None:
    _write(sys.stderr, text)


def _warn(message: str) -> None:
    _stderr(f"evalmany: warning: {message}\n")


def _report(args: Arguments) -> int:
    for path in args.paths:
        if not path or not Path(path).exists():
            raise UsageError(f"{path}: no such file or directory")
    history = read_history(args.paths)
    for warning in history["warnings"]:
        _warn(warning)
    assert args.summary is not None
    summary = summarize_history(history["runs"], args.summary)
    if not summary["evals"]:
        runs = history["runs"]
        evals = list(dict.fromkeys(run["evalName"] for run in runs))
        if not runs:
            reason = f"no runs in {', '.join(args.paths)}"
        elif args.summary.eval_name is not None and args.summary.eval_name not in evals:
            reason = (
                f'no runs of eval "{args.summary.eval_name}"; the evals are: {", ".join(evals)}'
            )
        else:
            reason = "no runs match --since"
        _stderr(f"evalmany: {reason}\n")
        return 1
    inputs = [item["file"] for item in history.get("files", [])]
    if args.tags is not None:
        return _write_tags(args, args.tags, summary, inputs)
    _write_report(args, summary, inputs)
    return 0


def _write_tags(args: Arguments, prefix: str, summary: HistorySummary, inputs: list[str]) -> int:
    """`report --tags`: the table of each series, or exit code 1 when no case has a matching tag."""
    report = summarize_tags(summary, prefix)
    if not report["series"]:
        if any(run["completed"] for run in summary_runs(summary)):
            _stderr(f"evalmany: no case has a tag starting with {json_text(prefix)}\n")
        else:
            _stderr("evalmany: no completed run in the selected runs\n")
        return 1
    if args.format == "json":
        text = to_json(report)
    else:
        from evalmany.cli._render.tags import render_tags

        text = render_tags(report, args.format)
    write_output(args.out, text, inputs)
    return 0


def _write_report(args: Arguments, summary: HistorySummary, inputs: list[str]) -> None:
    hint = ""
    footer = ""
    if args.format == "json":
        text = to_json(summary)
    elif args.format == "html":
        from evalmany.cli._history.trials import read_trials
        from evalmany.cli._render._html import render_html

        text = render_html(summary, read_trials(summary_runs(summary), _warn, details=True))
    else:
        from evalmany.cli._render.limits import MARKDOWN_BYTES, utf8_length
        from evalmany.cli._render.report import render_report

        text = render_report(summary, _warn)
        latest = max(summary_runs(summary), key=start_order, default=None)
        hint = rerun_hint(latest["cases"]) if latest else ""
        if hint and args.out == "-":
            *heading, command = hint.splitlines()
            intro = "\n\n".join(heading)
            candidate = f"\n{intro}\n\n    {command}\n"
            if utf8_length(text) + utf8_length(candidate) <= MARKDOWN_BYTES:
                footer = candidate
    write_output(args.out, text + footer, inputs)
    if hint and not footer:
        _write(sys.stderr if args.out == "-" else sys.stdout, hint)


def _lack(
    path: str,
    selection: RunSelection,
    eval_name: str | None,
) -> tuple[str, bool] | None:
    all_runs, of_eval, selected = selection.all_runs, selection.of_eval, selection.selected
    if any(run["completed"] for run in selected):
        return None
    if not all_runs:
        return f"no runs in {path}", True
    if eval_name is not None and not of_eval:
        names = sorted({run["evalName"] for run in all_runs}, key=names_order)
        return f'no runs of eval "{eval_name}" in {path}; the evals are: {", ".join(names)}', True
    if not selected:
        from evalmany.cli._render.comparison import ids_text

        hashes = list(dict.fromkeys(run["configHash"] for run in of_eval if "configHash" in run))
        shown = ids_text(show_apart([hash_value(value) for value in hashes]))
        known = f"the config hashes are: {shown}" if hashes else "no run has a config"
        of_name = f' of eval "{eval_name}"' if eval_name is not None else ""
        labels = " ".join(item.label for item in selection.selectors)
        return f"no run{of_name} in {path} matches {labels}; {known}", False
    return f"no completed run in {path}", False


def _has_entry(path: str) -> bool:
    try:
        Path(path).lstat()
    except FileNotFoundError:
        return False
    return True


def _regular_file_key(path: str) -> tuple[int, int] | None:
    try:
        file = Path(path).stat()
    except OSError:
        return None
    return (file.st_dev, file.st_ino) if stat.S_ISREG(file.st_mode) and file.st_ino != 0 else None


def _read_base(path: str) -> History:
    try:
        return read_comparison_history([path])
    except OSError as cause:
        raise OSError(
            f"{path}: input is unreadable; fix the result file and run compare again"
        ) from cause


def _read_histories(base: str, head: str, *, exists: bool) -> tuple[History, History]:
    if not exists:
        return {"runs": [], "warnings": []}, read_comparison_history([head])
    if base == head:
        first = _read_base(base)
        return first, first
    key = _regular_file_key(base)
    alias = key is not None and key == _regular_file_key(head)
    first = _read_base(base)
    files = first.get("files", [])
    if (
        alias
        and len(files) == 1
        and files[0]["status"] in (None, "empty")
        and key == _regular_file_key(files[0]["file"])
        and key == _regular_file_key(head)
    ):
        return first, first
    return first, read_comparison_history([head])


def _read_sides(
    args: Arguments,
) -> tuple[RunSelection, RunSelection, list[str], str | None, list[str]]:
    assert args.compare is not None
    base, head = args.paths
    if not base:
        raise UsageError(f"{base}: no such file or directory")
    exists = _has_entry(base)
    if not exists and not args.allow_missing_base:
        raise UsageError(f"{base}: no such file or directory")
    if not head or not Path(head).exists():
        raise UsageError(f"{head}: no such file or directory")
    first, second = _read_histories(base, head, exists=exists)
    histories = (second,) if first is second else (first, second)
    for history in histories:
        for warning in history["warnings"]:
            _warn(warning)
    before = select_configs(first["runs"], args.base_config, args.eval_name, base)
    after = select_configs(second["runs"], args.head_config, args.eval_name, head)
    base_lack = (
        _lack(base, before, args.eval_name)
        if exists
        else (f"{base}: no such file or directory", True)
    )
    head_lack = _lack(head, after, args.eval_name)
    if after.selected or (
        head_lack and head_lack[1] and any(run["completed"] for run in before.selected)
    ):
        head_lack = None
    no_base = base_lack[0] if args.allow_missing_base and base_lack and base_lack[1] else None
    lacks = (None if no_base is not None else base_lack, head_lack)
    problems = [lack[0] for lack in lacks if lack is not None]
    base_files = [] if first is second else first.get("files", [])
    head_files = second.get("files", [])
    preparation = _preparation_problems(base_files, "base") if args.fail_on_regression else []
    if args.fail_on_regression or args.compare.max_cost is not None:
        preparation.extend(_preparation_problems(head_files, "head"))
    problems[:0] = preparation
    input_files = [item["file"] for item in (*base_files, *head_files)]
    if not exists:
        input_files.append(base)
    return (
        before,
        after,
        problems,
        no_base,
        input_files,
    )


def _preparation_problems(files: list[HistoryFile], side: str) -> list[str]:
    problems: list[str] = []
    for item in files:
        file, status = item["file"], item["status"]
        if side == "head" and "unreadTail" in item:
            tail = item["unreadTail"]
            problems.append(
                f"{file}: line {tail.line}: input is unusable; {tail.reason}; "
                "fix the result file and run compare again"
            )
        elif side == "head" and status == "empty":
            problems.append(f"{file}: input is unusable; delete the empty file or rerun")
        elif status in ("unreadable", "unusable"):
            problems.append(f"{file}: input is {status}; fix the result file and run compare again")
    return problems


def _notices(
    args: Arguments,
    comparison: Comparison,
    before: Sequence[HistoryRun],
    after: Sequence[HistoryRun],
    no_base: str | None,
) -> None:
    assert args.compare is not None
    if no_base is not None:
        effect = "lets the command exit with code 0"
        if any(head_stopped(item) for item in comparison["notCompared"]):
            effect = "permits the missing base; the head must still complete all cases"
        elif args.compare.max_cost is not None:
            effect = "permits the missing base; the cost gate still applies"
        elif args.fail_on_regression and comparison["failed"]:
            effect = "permits the missing base; the head must still satisfy the gate"
        _stderr(
            f"evalmany: notice: {no_base}. Nothing was compared, "
            f"and --allow-missing-base {effect}.\n"
        )
    flips = args.compare.gate_flips
    if isinstance(flips, list):
        known = {
            tag
            for runs in (before, after)
            for run in runs
            for case in run["cases"]
            for tag in case["tags"]
        }
        for tag in flips:
            if tag not in known:
                _warn(f'--gate-flips "{tag}": no case in the base or head results has this tag')


def _gate_error(args: Arguments, comparison: Comparison, failure: str) -> None:
    from evalmany.cli._render.comparison import category_text, failure_text, not_compared_text

    if failure == "gate failed":
        lines = [
            f"- {eval_text(item['name'], item['key'])}: "
            f"{category_text(item['failureCategories'])}; "
            f"{failure_text(item, comparison['gate'])}\n"
            for item in comparison["evals"]
            if item["failureCategories"]
        ]
        lines.extend(
            f"- {not_compared_text(item, comparison['gate'])}\n"
            for item in comparison["notCompared"]
            if unpaired_failure(item)
        )
        _stderr(
            f"evalmany: gate failed in {plural(len(lines), 'eval')}: "
            f"{category_text(comparison['failureCategories'])}:\n{''.join(lines)}"
        )
    else:
        details = "".join(
            f"- {not_compared_text(item, comparison['gate'])}\n"
            for item in comparison["notCompared"]
        )
        base, head = args.paths
        _stderr(
            f"evalmany: nothing was compared: no eval has a completed run in both {base} and "
            f"{head} with a case that passed or failed in both runs:\n{details}"
        )


def _compare(args: Arguments, *, report_completion: bool = False) -> int:
    if report_completion and args.out == "-":
        raise UsageError("_compare-workflow requires --out <file>, not stdout")
    before, after, problems, no_base, input_files = _read_sides(args)
    if problems:
        for problem in problems:
            _stderr(f"evalmany: {problem}\n")
        return 1
    assert args.compare is not None
    comparison = compare_selected(
        before,
        after,
        args.compare,
        evidence="regression"
        if args.fail_on_regression
        else "cost"
        if args.compare.max_cost is not None
        else None,
    )
    _notices(args, comparison, before.selected, after.selected, no_base)
    from evalmany.cli._render.comparison import render_comparison

    text = render_comparison(comparison, args.format)
    write_output(args.out, text, input_files)
    failure = gate_failure(
        comparison, fail_on_regression=args.fail_on_regression, missing_base=no_base is not None
    )
    if failure:
        _gate_error(args, comparison, failure)
    if report_completion:
        _write(sys.stdout, f"complete={args.out}\n")
    return 1 if failure else 0


def _setup_command(arguments: list[str]) -> int | None:
    """Dispatch commands with their own options, or return None for any other command."""
    if arguments[:1] == ["init"]:
        from evalmany.cli._init import run_init

        return run_init(arguments[1:])
    if arguments[:1] == ["doctor"]:
        from evalmany.cli._doctor import run_doctor

        return run_doctor(arguments[1:])
    if arguments[:1] == ["cases"]:
        from evalmany.cli._cases import run_cases

        return run_cases(arguments[1:])
    return None


def _dispatch(arguments: list[str]) -> int:
    if arguments and arguments[0] == "_write-summary":
        from evalmany.cli._summary import summary_text

        if len(arguments) != 3 or not arguments[1] or not arguments[2]:
            raise UsageError("_write-summary requires input and summary paths")
        text = Path(arguments[1]).read_text(encoding="utf-8", errors="replace")
        write_output(arguments[2], summary_text(text), [arguments[1]])
        return 0
    if arguments and arguments[0] == "_check-replay":
        from evalmany.cli._replay_check import check_replay

        code, message = check_replay(arguments[1:])
        if message:
            _stderr(message)
        return code
    setup = _setup_command(arguments)
    if setup is not None:
        return setup
    workflow = bool(arguments) and arguments[0] == "_compare-workflow"
    if workflow:
        arguments[0] = "compare"
    args = parse(arguments)
    if args.command in ("help", "version"):
        command = args.paths[0] if args.paths else ""
        _write(sys.stdout, _help(command) if args.command == "help" else f"{VERSION}\n")
        return 0
    if args.command == "why":
        from evalmany.cli._why import why

        return why(args, _warn)
    return _report(args) if args.command == "report" else _compare(args, report_completion=workflow)


def main(argv: Sequence[str] | None = None) -> int:
    """Run the CLI with arguments after the program name and return its exit code."""
    arguments = list(sys.argv[1:] if argv is None else argv)
    try:
        return _dispatch(arguments)
    except (UnsafeCountError, FisherLimitError, PassKLimitError) as error:
        context = f"{error.context}: " if error.context else ""
        _stderr(f"evalmany {arguments[0]}: {context}{error}\n")
        return 2
    except (UsageError, ConfigAmbiguityError, CaseSampleError) as error:
        _stderr(f"evalmany: {error}\n")
        _stderr(f"\n{_USAGE}" if not arguments else 'Run "evalmany --help" for usage.\n')
        return 2
    except Exception as error:
        _stderr(f"evalmany: {error}\n")
        return 1
