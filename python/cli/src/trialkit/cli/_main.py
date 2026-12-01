"""Command dispatch and exit codes for the Python CLI."""

from __future__ import annotations

import sys
from collections.abc import Sequence
from pathlib import Path

from trialkit.cli._args import Arguments, UsageError, parse
from trialkit.cli._format import eval_text, plural
from trialkit.cli._history.read import read_history
from trialkit.cli._history.types import History, HistoryRun
from trialkit.cli._json import to_json
from trialkit.cli._model._counts import UnsafeCountError
from trialkit.cli._model.compare import compare_runs
from trialkit.cli._model.config import ConfigSelector, config_ambiguity, matches_config
from trialkit.cli._model.gate import gate_failure, head_stopped, unpaired_failure
from trialkit.cli._model.stats import FisherLimitError
from trialkit.cli._model.summary import summarize_history
from trialkit.cli._model.types import Comparison
from trialkit.cli._model.value import hash_value, show_apart
from trialkit.cli._output import _utf8_text, _write
from trialkit.cli._rates import PassKLimitError
from trialkit.cli._util import names_order
from trialkit.cli._version import VERSION

_USAGE = """Usage: trialkit <command> [options]
       trialkit --version

Commands:
  init                   Create a pytest eval and a pull-request workflow.
  report <paths...>      Show how the results change over time.
  compare <base> <head>  Show what changed between two sets of results.

report: --format markdown|json (required), --by, --mark, --eval, --since, --last, --k, --out
compare: --format text|markdown|json, --by, --eval, --base-config, --head-config, --k, --out,
         --fail-on-regression, --gate-flips, --no-gate-rate, --max-cost, --allow-missing-base,
         --allow-removed, --min-coverage (default 0.8), --allow-dataset-change
Use npx trialkit report for HTML. Exit codes: 0 success, 1 failure, 2 invalid arguments.
"""


def _stderr(text: str) -> None:
    _write(sys.stderr, text)


def _warn(message: str) -> None:
    _stderr(f"trialkit: warning: {message}\n")


def _output(path: str, text: str, inputs: Sequence[str] = ()) -> None:
    if path == "-":
        _write(sys.stdout, text)
        return
    output = Path(path)
    if output.exists():
        for source in inputs:
            if output.samefile(source):
                raise UsageError(
                    f"--out {path!r} is input file {source!r}; choose a separate output path"
                )
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(_utf8_text(text), encoding="utf-8", newline="\n")
    _stderr(f"trialkit: wrote {path}\n")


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
        _stderr(f"trialkit: {reason}\n")
        return 1
    if args.format == "json":
        text = to_json(summary)
    else:
        from trialkit.cli._render.report import render_report

        text = render_report(summary, _warn)
    _output(args.out, text, [item["file"] for item in history.get("files", [])])
    return 0


_Selection = tuple[list[HistoryRun], list[HistoryRun], list[HistoryRun]]


def _select(
    runs: list[HistoryRun], eval_name: str | None, configs: list[ConfigSelector]
) -> _Selection:
    of_eval = [run for run in runs if eval_name is None or run["evalName"] == eval_name]
    selected = [run for run in of_eval if all(matches_config(run, config) for config in configs)]
    return runs, of_eval, selected


def _lack(
    path: str,
    selection: _Selection,
    eval_name: str | None,
    configs: list[ConfigSelector],
) -> tuple[str, bool] | None:
    all_runs, of_eval, selected = selection
    if any(run["completed"] for run in selected):
        return None
    if not all_runs:
        return f"no runs in {path}", True
    if eval_name is not None and not of_eval:
        names = sorted({run["evalName"] for run in all_runs}, key=names_order)
        return f'no runs of eval "{eval_name}" in {path}; the evals are: {", ".join(names)}', True
    if not selected:
        from trialkit.cli._render.comparison import ids_text

        hashes = list(dict.fromkeys(run["configHash"] for run in of_eval if "configHash" in run))
        shown = ids_text(show_apart([hash_value(value) for value in hashes]))
        known = f"the config hashes are: {shown}" if hashes else "no run has a config"
        of_name = f' of eval "{eval_name}"' if eval_name is not None else ""
        labels = " ".join(item.label for item in configs)
        return f"no run{of_name} in {path} matches {labels}; {known}", False
    return f"no completed run in {path}", False


def _reject_ambiguous(path: str, runs: list[HistoryRun], configs: list[ConfigSelector]) -> None:
    ambiguity = config_ambiguity(runs, configs, path)
    if ambiguity is not None:
        raise UsageError(ambiguity)


def _has_entry(path: str) -> bool:
    try:
        Path(path).lstat()
    except FileNotFoundError:
        return False
    return True


def _read_base(path: str) -> History:
    try:
        return read_history([path])
    except OSError as cause:
        raise OSError(
            f"{path}: input is unreadable; fix the result file and run compare again"
        ) from cause


def _read_sides(
    args: Arguments,
) -> tuple[_Selection, _Selection, list[str], str | None, list[str]]:
    base, head = args.paths
    if not base:
        raise UsageError(f"{base}: no such file or directory")
    exists = _has_entry(base)
    if not exists and not args.allow_missing_base:
        raise UsageError(f"{base}: no such file or directory")
    if not head or not Path(head).exists():
        raise UsageError(f"{head}: no such file or directory")
    first: History = _read_base(base) if exists else {"runs": [], "warnings": []}
    second = first if Path(base).resolve() == Path(head).resolve() else read_history([head])
    for history in [first] if first is second else [first, second]:
        for warning in history["warnings"]:
            _warn(warning)
    before = _select(first["runs"], args.eval_name, args.base_config)
    after = _select(second["runs"], args.eval_name, args.head_config)
    _reject_ambiguous(base, before[2], args.base_config)
    _reject_ambiguous(head, after[2], args.head_config)
    base_lack = (
        _lack(base, before, args.eval_name, args.base_config)
        if exists
        else (f"{base}: no such file or directory", True)
    )
    head_lack = _lack(head, after, args.eval_name, args.head_config)
    if after[2] or (head_lack and head_lack[1] and any(run["completed"] for run in before[2])):
        head_lack = None
    no_base = base_lack[0] if args.allow_missing_base and base_lack and base_lack[1] else None
    lacks = (None if no_base is not None else base_lack, head_lack)
    problems = [lack[0] for lack in lacks if lack is not None]
    if args.fail_on_regression:
        problems[:0] = [
            f"{item['file']}: input is {item['status']}; fix the result file and run compare again"
            for history in (first, second)
            for item in history.get("files", [])
            if item["status"] in ("unreadable", "unusable")
        ]
    return (
        before,
        after,
        problems,
        no_base,
        [item["file"] for history in (first, second) for item in history.get("files", [])],
    )


def _notices(
    args: Arguments,
    comparison: Comparison,
    before: list[HistoryRun],
    after: list[HistoryRun],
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
            f"trialkit: notice: {no_base}. Nothing was compared, "
            f"and --allow-missing-base {effect}.\n"
        )
    flips = args.compare.gate_flips
    if isinstance(flips, list):
        known = {tag for run in [*before, *after] for case in run["cases"] for tag in case["tags"]}
        for tag in flips:
            if tag not in known:
                _warn(f'--gate-flips "{tag}": no case in the base or head results has this tag')


def _gate_error(args: Arguments, comparison: Comparison, failure: str) -> None:
    from trialkit.cli._render.comparison import category_text, failure_text, not_compared_text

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
            f"trialkit: gate failed in {plural(len(lines), 'eval')}: "
            f"{category_text(comparison['failureCategories'])}:\n{''.join(lines)}"
        )
    else:
        details = "".join(
            f"- {not_compared_text(item, comparison['gate'])}\n"
            for item in comparison["notCompared"]
        )
        base, head = args.paths
        _stderr(
            f"trialkit: nothing was compared: no eval has a completed run in both {base} and "
            f"{head} with a case that passed or failed in both runs:\n{details}"
        )


def _compare(args: Arguments) -> int:
    before, after, problems, no_base, input_files = _read_sides(args)
    if problems:
        for problem in problems:
            _stderr(f"trialkit: {problem}\n")
        return 1
    assert args.compare is not None
    comparison = compare_runs(before[1], after[1], args.compare)
    _notices(args, comparison, before[2], after[2], no_base)
    from trialkit.cli._render.comparison import render_comparison

    text = render_comparison(comparison, args.format)
    _output(args.out, text, input_files)
    failure = gate_failure(
        comparison, fail_on_regression=args.fail_on_regression, missing_base=no_base is not None
    )
    if failure:
        _gate_error(args, comparison, failure)
    return 1 if failure else 0


def _dispatch(arguments: list[str]) -> int:
    if arguments and arguments[0] == "_write-summary":
        from trialkit.cli._summary import summary_text

        if len(arguments) != 3 or not arguments[1] or not arguments[2]:
            raise UsageError("_write-summary requires input and summary paths")
        text = Path(arguments[1]).read_text(encoding="utf-8", errors="replace")
        _output(arguments[2], summary_text(text), [arguments[1]])
        return 0
    if arguments and arguments[0] == "_check-replay":
        from trialkit.cli._replay_check import check_replay

        code, message = check_replay(arguments[1:])
        if message:
            _stderr(message)
        return code
    if arguments and arguments[0] == "init":
        from trialkit.cli._init import run_init

        return run_init(arguments[1:])
    args = parse(arguments)
    if args.command == "help":
        sys.stdout.write(_USAGE)
        return 0
    if args.command == "version":
        sys.stdout.write(f"{VERSION}\n")
        return 0
    return _report(args) if args.command == "report" else _compare(args)


def main(argv: Sequence[str] | None = None) -> int:
    """Run the CLI with arguments after the program name and return its exit code."""
    arguments = list(sys.argv[1:] if argv is None else argv)
    try:
        return _dispatch(arguments)
    except (UnsafeCountError, FisherLimitError, PassKLimitError) as error:
        context = f"{error.context}: " if error.context else ""
        _stderr(f"trialkit {arguments[0]}: {context}{error}\n")
        return 2
    except UsageError as error:
        _stderr(f"trialkit: {error}\n")
        _stderr(f"\n{_USAGE}" if not arguments else 'Run "trialkit --help" for usage.\n')
        return 2
    except Exception as error:
        _stderr(f"trialkit: {error}\n")
        return 1
