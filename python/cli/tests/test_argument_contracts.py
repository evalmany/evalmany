"""Report and compare argument validation at the parser and command boundaries."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli import main
from trialkit.cli._args import UsageError, parse


@pytest.mark.parametrize("command", ["report", "compare"])
@pytest.mark.parametrize("value", ["", "0", "-1", "1.5", "1,,2", "1,no", "9007199254740992"])
def test_invalid_k_names_option_and_value(
    command: str, value: str, capsys: pytest.CaptureFixture[str]
) -> None:
    paths = ["results"] if command == "report" else ["base", "head"]
    args = [command, *paths, "--format=json", f"--k={value}"]
    with pytest.raises(UsageError) as raised:
        parse(args)
    assert "--k" in str(raised.value)
    assert f'"{value}"' in str(raised.value)
    assert main(args) == 2
    output = capsys.readouterr()
    assert "--k" in output.err
    assert output.out == ""


@pytest.mark.parametrize(
    "values",
    [[""], [","], ["all,critical"], ["none,critical"], ["all", "none"], ["critical", "all"]],
)
def test_invalid_gate_flip_combinations_name_the_option(
    values: list[str], capsys: pytest.CaptureFixture[str]
) -> None:
    args = ["compare", "base", "head", *(f"--gate-flips={value}" for value in values)]
    with pytest.raises(UsageError, match="--gate-flips"):
        parse(args)
    assert main(args) == 2
    assert "--gate-flips" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("argv", "message"),
    [
        (["report", "path", "--format=json", "--unknown"], "Unknown option '--unknown'"),
        (["compare", "base", "head", "--format"], "Option '--format' argument missing"),
        (["compare", "base", "head", "--k", "--no-gate-rate"], "Option '--k' argument missing"),
        (["compare", "base", "head", "--fail-on-regression=yes"], "does not take an argument"),
        (["report", "path", "--format=json", "--gate-flips=all"], "option of compare"),
        (["report", "path", "--format=json", "--max-cost=1"], "option of compare"),
        (["compare", "base", "head", "--mark=model"], "option of report"),
        (["compare", "base", "head", "--since=2026-01-01"], "option of report"),
        (["compare", "base", "head", "--last=1"], "option of report"),
    ],
)
def test_missing_unknown_and_command_owned_options(
    argv: list[str], message: str, capsys: pytest.CaptureFixture[str]
) -> None:
    with pytest.raises(UsageError, match=message):
        parse(argv)
    assert main(argv) == 2
    assert message in capsys.readouterr().err


def test_repeated_scalar_options_use_last_value_and_lists_deduplicate() -> None:
    report = parse(
        [
            "report",
            "history",
            "--format=markdown",
            "--format=json",
            "--last=1",
            "--last=3",
            "--by=old",
            "--by=model,prompt,model",
            "--k=1,2,1",
            "--out=first",
            "--out=second",
        ]
    )
    assert report.format == "json"
    assert report.out == "second"
    assert report.summary is not None
    assert report.summary.last == 3
    assert report.summary.by == ["model", "prompt"]
    assert report.summary.k == [1, 2]
    comparison = parse(
        [
            "compare",
            "base",
            "head",
            "--max-cost=1",
            "--max-cost=0",
            "--gate-flips=a,b",
            "--gate-flips=b,c",
            "--k=1,2",
            "--k=3,3",
        ]
    )
    assert comparison.compare is not None
    assert comparison.compare.max_cost == 0
    assert comparison.compare.gate_flips == ["a", "b", "c"]
    assert comparison.compare.k == [3]


@pytest.mark.parametrize("keyword", ["all", "none"])
def test_repeated_gate_keyword_is_not_combined_with_itself(keyword: str) -> None:
    result = parse(
        ["compare", "base", "head", f"--gate-flips={keyword}", f"--gate-flips={keyword}"]
    )
    assert result.compare is not None
    assert result.compare.gate_flips == keyword


def test_double_dash_preserves_option_looking_paths() -> None:
    report = parse(["report", "--format=json", "--", "--history", "-other"])
    assert report.paths == ["--history", "-other"]
    comparison = parse(["compare", "--format=json", "--", "--base", "--head"])
    assert comparison.paths == ["--base", "--head"]
    assert comparison.format == "json"


_OPTION_ERRORS = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/cli/option-errors.json").read_text(
        "utf-8"
    )
)["rows"]


@pytest.mark.parametrize("row", _OPTION_ERRORS, ids=lambda row: " ".join(row["argv"]))
def test_option_errors_on_the_shared_rows(
    row: dict[str, Any], capsys: pytest.CaptureFixture[str]
) -> None:
    assert main(row["argv"]) == 2
    assert capsys.readouterr().err.split("\n")[0] == f"trialkit: {row['error']}"
