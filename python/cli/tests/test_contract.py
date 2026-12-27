"""The TypeScript-generated CLI cases and the output rules shared by both languages."""

from __future__ import annotations

import io
import json
import sys
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli import main
from evalmany.cli._args import UsageError, parse
from evalmany.cli._history.read import read_history
from evalmany.cli._history.types import HistoryRun
from evalmany.cli._model.compare import compare_runs
from evalmany.cli._model.gate import gate_failure
from evalmany.cli._model.types import CompareOptions
from evalmany.cli._output import _utf8_text
from evalmany.cli._render.document import Table, escape_markdown, write_text
from evalmany.cli._util import compare_names, names_order
from evalmany.core.util import to_fixed

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
CASES = json.loads((ROOT / "cases.json").read_text(encoding="utf-8"))
NAMES = json.loads((ROOT / "name-order.json").read_text(encoding="utf-8"))
FORMATS = json.loads((ROOT / "format-rules.json").read_text(encoding="utf-8"))
CONFIG_SELECTION = json.loads((ROOT / "config-selection.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("row", CASES, ids=lambda row: row["name"])
def test_shared_case(
    row: dict[str, Any], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.chdir(ROOT)
    code = main(row["args"])
    output = capsys.readouterr()
    assert code == row["exitCode"], output.err
    assert output.err == "".join(f"{line}\n" for line in row["stderr"])
    assert output.out.encode("utf-8") == (ROOT / row["expected"]).read_bytes()


@pytest.mark.parametrize("format", ["text", "markdown"])
@pytest.mark.parametrize(
    ("flips", "show_note"),
    [("default", False), ("all", False), ("none", True), ("regression", False), ("other", True)],
)
def test_flip_note_follows_gate_coverage(
    flips: str, *, show_note: bool, format: str, capsys: pytest.CaptureFixture[str]
) -> None:
    flags = [] if flips == "default" else [f"--gate-flips={flips}"]
    code = main(
        [
            "compare",
            str(ROOT / "histories/flip-notes/base.jsonl"),
            str(ROOT / "histories/flip-notes/head.jsonl"),
            *flags,
            "--format",
            format,
            "--fail-on-regression",
        ]
    )
    captured = capsys.readouterr()
    assert code == (0 if show_note else 1), captured.err
    note = "A flip that no --gate-flips tag covers does not fail the gate."
    assert (note in captured.out) is show_note
    assert "An untagged flipped case" not in captured.out


@pytest.mark.parametrize("allow", [False, True])
def test_incomplete_base_fails_beside_comparison(
    capsys: pytest.CaptureFixture[str], *, allow: bool
) -> None:
    base = str(ROOT / "histories/gate/incomplete-base.jsonl")
    head = str(ROOT / "histories/gate/head-configured.jsonl")
    result = compare_runs(read_history([base])["runs"], read_history([head])["runs"])
    assert [item["name"] for item in result["evals"]] == ["A"]
    (missing,) = result["notCompared"]
    assert (missing["name"], missing["base"], missing["head"]) == ("B", "incomplete", "completed")
    assert missing["failureCategories"] == ["coverage"]
    assert result["failed"] is True
    code = main(
        [
            "compare",
            base,
            head,
            "--format",
            "json",
            "--fail-on-regression",
            "--no-gate-rate",
            "--allow-dataset-change",
            *(["--allow-missing-base"] if allow else []),
        ]
    )
    output = capsys.readouterr()
    assert code == 1, output.err
    assert json.loads(output.out)["notCompared"][0]["failureCategories"] == ["coverage"]


@pytest.mark.parametrize("selector", ["cohort=selected", 'cohort="selected"'])
@pytest.mark.parametrize("completed", [True, False])
def test_model_selects_head_configs_without_allowing_hidden_removals(
    selector: str, *, completed: bool
) -> None:
    base = read_history([str(ROOT / "histories/gate/base.jsonl")])
    head = read_history([str(ROOT / "histories/gate/head-configured.jsonl")])
    for run in head["runs"]:
        if run["evalName"] == "B":
            run["completed"] = completed
    result = compare_runs(
        base["runs"],
        head["runs"],
        CompareOptions(head_config=[selector], allow_removed=["B"]),
    )
    assert [item["name"] for item in result["evals"]] == ["A"]
    (missing,) = result["notCompared"]
    assert (missing["name"], missing["base"], missing["head"]) == ("B", "completed", "none")
    assert missing["failureCategories"] == ["coverage"]
    assert missing["errors"] == []
    assert "allowedRemoval" not in missing
    assert result["failed"] is True


def test_model_keeps_genuine_removals_without_an_extra_history_argument() -> None:
    base = read_history([str(ROOT / "histories/gate/base.jsonl")])
    head = read_history([str(ROOT / "histories/gate/head.jsonl")])
    assert compare_runs(base["runs"], head["runs"]) == compare_runs(
        base["runs"], head["runs"], CompareOptions()
    )
    assert compare_runs(base["runs"], head["runs"])["failed"] is True
    removed = compare_runs(base["runs"], head["runs"], CompareOptions(allow_removed=["B"]))
    assert removed["notCompared"][0]["allowedRemoval"] is True
    assert removed["notCompared"][0]["coverage"]["accepted"] is True
    assert removed["notCompared"][0]["failureCategories"] == []
    assert removed["notCompared"][0]["errors"] == []
    assert removed["failed"] is False


def test_model_selects_base_configs_too() -> None:
    base = read_history([str(ROOT / "histories/gate/base.jsonl")])
    head = read_history([str(ROOT / "histories/gate/head-configured.jsonl")])
    for run in base["runs"]:
        run["config"] = {"cohort": "selected" if run["evalName"] == "A" else "hidden"}
    result = compare_runs(
        base["runs"],
        head["runs"],
        CompareOptions(
            base_config=["cohort=selected"],
            head_config=["cohort=selected"],
            allow_removed=["B"],
        ),
    )
    assert [item["name"] for item in result["evals"]] == ["A"]
    assert result["notCompared"] == []
    assert result["failed"] is False


@pytest.mark.parametrize(
    ("options", "option"),
    [
        (CompareOptions(base_config=["invalid"]), "base_config"),
        (CompareOptions(head_config=["invalid"]), "head_config"),
    ],
)
def test_model_validates_config_selectors(options: CompareOptions, option: str) -> None:
    with pytest.raises(TypeError, match=f"{option}.*invalid"):
        compare_runs([], [], options)


@pytest.mark.parametrize("option", ["base_config", "head_config"])
@pytest.mark.parametrize("row", CONFIG_SELECTION["cases"], ids=lambda row: row["name"])
def test_model_config_hash_selection(option: str, row: dict[str, Any]) -> None:
    base = read_history([str(ROOT / "histories/gate/base.jsonl")])["runs"][0]
    head = read_history([str(ROOT / "histories/gate/head-configured.jsonl")])["runs"][0]
    side = "base" if option == "base_config" else "head"
    source = base if side == "base" else head
    runs: list[HistoryRun] = [
        {
            **source,
            "runId": f"{side}-{index}",
            "configHash": CONFIG_SELECTION["hashes"][hash_index],
            "config": {"cohort": "selected" if hash_index == 0 else "hidden"},
        }
        for index, hash_index in enumerate(row["hashes"])
    ]
    options = CompareOptions(
        by=[],
        base_config=row["selectors"] if side == "base" else None,
        head_config=row["selectors"] if side == "head" else None,
    )
    if row["latest"] is None:
        with pytest.raises(TypeError, match=f"{option} sha256:ab matches 2 configs"):
            compare_runs(
                runs if side == "base" else [base], runs if side == "head" else [head], options
            )
    else:
        comparison = compare_runs(
            runs if side == "base" else [base], runs if side == "head" else [head], options
        )
        compared = comparison["evals"][0]
        selected = compared["base"] if side == "base" else compared["head"]
        assert selected["runId"] == f"{side}-{row['latest']}"


@pytest.mark.parametrize("side", ["base", "head"])
def test_cli_config_hash_ambiguity_keeps_flag_and_path(
    side: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    events = [
        json.loads(line)
        for line in (
            (ROOT / "histories/gate/head-configured.jsonl").read_text(encoding="utf-8").splitlines()
        )
    ]
    for event in events:
        if event["type"] == "RunStarted":
            event["configHash"] = CONFIG_SELECTION["hashes"][0 if event["evalName"] == "A" else 1]
    history = tmp_path / "ambiguous.jsonl"
    history.write_bytes("".join(f"{json.dumps(event)}\n" for event in events).encode("utf-8"))
    flag = f"--{side}-config"
    assert main(["compare", str(history), str(history), flag, "sha256:ab"]) == 2
    output = capsys.readouterr()
    assert f"{flag} sha256:ab matches 2 configs in {history}:" in output.err


def test_model_cannot_recover_caller_discarded_runs() -> None:
    base = read_history([str(ROOT / "histories/gate/base.jsonl")])
    head = read_history([str(ROOT / "histories/gate/head-configured.jsonl")])
    discarded = [run for run in head["runs"] if run["evalName"] != "B"]
    result = compare_runs(base["runs"], discarded, CompareOptions(allow_removed=["B"]))
    assert result["failed"] is False


@pytest.mark.parametrize("format", ["text", "markdown"])
@pytest.mark.parametrize(
    ("base", "head"),
    [("base.jsonl", "skipped.jsonl"), ("base-no-verdicts.jsonl", "head-configured.jsonl")],
)
def test_uncompared_cases_keep_run_and_outcome_evidence(
    format: str, base: str, head: str, capsys: pytest.CaptureFixture[str]
) -> None:
    args = [
        "compare",
        str(ROOT / "histories/gate" / base),
        str(ROOT / "histories/gate" / head),
        "--eval",
        "B",
        "--fail-on-regression",
        "--format",
        format,
    ]
    assert main(args) == 1
    output = capsys.readouterr().out
    assert "Base: run b-base" in output
    assert "Head: run b-head" in output
    assert "case changed outcome" in output
    assert "pass (1/1)" in output
    assert "skip" in output
    assert "Trial pass rate (passed / counted trials)" not in output


def test_an_empty_comparison_is_not_an_allowed_removal() -> None:
    comparison = compare_runs([], [], CompareOptions(allow_removed=["missing"]))
    assert (
        gate_failure(comparison, fail_on_regression=True, missing_base=False) == "nothing compared"
    )


@pytest.mark.parametrize(
    "arguments",
    [
        ["report", "", "--format", "json"],
        ["compare", "", "head"],
        ["compare", "", "head", "--allow-missing-base"],
        ["compare", str(ROOT / "histories/base/base.jsonl"), ""],
    ],
)
def test_empty_input_paths_are_usage_errors(
    arguments: list[str], capsys: pytest.CaptureFixture[str]
) -> None:
    assert main(arguments) == 2
    assert "no such file or directory" in capsys.readouterr().err


@pytest.mark.parametrize("format", ["text", "markdown", "json"])
@pytest.mark.parametrize("disable_rate", [False, True])
def test_many_trials_of_one_case_are_not_independent_cases(
    format: str, *, disable_rate: bool, capsys: pytest.CaptureFixture[str]
) -> None:
    arguments = [
        "compare",
        str(ROOT / "histories/detectable-fall/base.jsonl"),
        str(ROOT / "histories/detectable-fall/head.jsonl"),
        "--format",
        format,
        "--fail-on-regression",
    ]
    if disable_rate:
        arguments.append("--no-gate-rate")
    assert main(arguments) == 0
    output = capsys.readouterr()
    assert output.err == ""
    if format == "json":
        comparison = json.loads(output.out)
        assert comparison["failed"] is False
        paired = comparison["evals"][0]["rates"]["paired"]
        assert paired["cases"] == 1
        assert paired["change"]["low"] == -1
        assert paired["change"]["high"] == 1
    else:
        assert "1 case, 10000000 trials" in output.out
        assert "Gate passed." in output.out


@pytest.mark.parametrize(
    ("command", "format"),
    [
        ("report", "markdown"),
        ("report", "json"),
        ("compare", "text"),
        ("compare", "markdown"),
        ("compare", "json"),
    ],
)
@pytest.mark.parametrize("write_file", [False, True])
def test_unpaired_surrogates_at_output(
    command: str,
    format: str,
    *,
    write_file: bool,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    base = str(ROOT / "histories/surrogate/base.jsonl")
    head = str(ROOT / "histories/surrogate/head.jsonl")
    arguments = [command, *([head] if command == "report" else [base, head]), "--format", format]
    if command == "compare":
        arguments.append("--fail-on-regression")
    destination = tmp_path / "output.txt"
    if write_file:
        arguments.extend(["--out", str(destination)])
    assert main(arguments) == (0 if command == "report" else 1)
    captured = capsys.readouterr()
    text = destination.read_text(encoding="utf-8") if write_file else captured.out
    if format == "json":
        assert r"lone\ud800-pair😀" in text
    else:
        assert "lone\ufffd-pair😀" in text
    if command == "compare":
        assert "lone\ufffd-pair😀" in captured.err


def test_output_preserves_valid_surrogate_pairs() -> None:
    assert _utf8_text("\ud83d\ude00\ud800") == "😀\ufffd"


def test_output_is_utf8_when_stream_encoding_is_ascii(monkeypatch: pytest.MonkeyPatch) -> None:
    out_bytes = io.BytesIO()
    err_bytes = io.BytesIO()
    out = io.TextIOWrapper(out_bytes, encoding="ascii")
    err = io.TextIOWrapper(err_bytes, encoding="ascii")
    with monkeypatch.context() as patch:
        patch.setattr(sys, "stdout", out)
        patch.setattr(sys, "stderr", err)
        assert (
            main(
                [
                    "compare",
                    str(ROOT / "histories/surrogate/base.jsonl"),
                    str(ROOT / "histories/surrogate/head.jsonl"),
                    "--fail-on-regression",
                ]
            )
            == 1
        )
    expected = "lone\ufffd-pair😀".encode()
    assert expected in out_bytes.getvalue()
    assert expected in err_bytes.getvalue()


@pytest.mark.parametrize("expected", list(NAMES.values()), ids=list(NAMES))
def test_natural_name_order(expected: list[str]) -> None:
    permutation = expected[::-1]
    assert sorted(permutation, key=names_order) == expected
    for index, first in enumerate(expected):
        assert compare_names(first, first) == 0
        for second in expected[index + 1 :]:
            assert compare_names(first, second) < 0
            assert compare_names(second, first) > 0


@pytest.mark.parametrize("row", FORMATS["fixed"], ids=lambda row: row["number"])
def test_fixed_decimal(row: dict[str, Any]) -> None:
    assert to_fixed(float(row["number"]), row["digits"]) == row["text"]


@pytest.mark.parametrize("row", FORMATS["markdown"])
def test_markdown_whitespace(row: dict[str, str]) -> None:
    assert escape_markdown(row["input"]) == row["text"]


@pytest.mark.parametrize("row", FORMATS["tables"])
def test_text_width_is_utf16(row: dict[str, Any]) -> None:
    assert write_text([Table(row["header"], row["align"], row["rows"])]) == row["text"]


@pytest.mark.parametrize(
    ("since", "milliseconds"),
    [("2026-07-01", 1782864000000), ("2026-07-01T12:00:00+02:00", 1782900000000)],
)
def test_since_reads_a_date_as_utc_and_a_date_time_in_its_zone(
    since: str, milliseconds: int
) -> None:
    result = parse(["report", "history", "--since", since])
    assert result.summary is not None
    assert result.summary.since == milliseconds


@pytest.mark.parametrize(
    "since",
    [
        "2026-07-01T12:00",
        "0001-13-29",
        "2026-07-01T12:00:00+24:00",
        "2026-07-01 12:00:00Z",
        "yesterday",
    ],
)
def test_since_refuses_other_text(since: str) -> None:
    with pytest.raises(UsageError, match="--since must be an ISO 8601 date"):
        parse(["report", "history", "--since", since])


def test_output_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.chdir(ROOT)
    output = tmp_path / "nested" / "report.json"
    assert (
        main(["report", "histories/head/head.jsonl", "--format", "json", "--out", str(output)]) == 0
    )
    printed = capsys.readouterr()
    assert printed.out == ""
    assert f"evalmany: wrote {output}" in printed.err
    assert json.loads(output.read_text(encoding="utf-8"))["evals"]


def test_parser_preserves_by_for_model_normalization() -> None:
    args = parse(
        [
            "compare",
            "a",
            "b",
            "--by=config,model,config.temperature",
            "--base-config",
            "temperature=0.2",
        ]
    )
    assert args.compare is not None
    assert args.compare.by == ["config", "model", "config.temperature"]


@pytest.mark.parametrize("value", ["1,2", " 1", "0", "1.2", "9" * 5000])
def test_last_rejects_invalid_integers(value: str, capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["report", "history", "--format=json", "--last", value]) == 2
    assert "--last must be an integer >= 1" in capsys.readouterr().err


@pytest.mark.parametrize("value", ["1_0", "NaN", "Infinity", "", "-1"])
def test_max_cost_rejects_invalid_numbers(value: str, capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["compare", "base", "head", f"--max-cost={value}"]) == 2
    assert "--max-cost must be finite and >= 0" in capsys.readouterr().err


def test_max_cost_uses_javascript_number_syntax() -> None:
    args = parse(["compare", "base", "head", "--max-cost", "0x10"])
    assert args.compare is not None
    assert args.compare.max_cost == 16


def test_explicit_stdout_dash() -> None:
    args = parse(["report", "history", "--format", "json", "--out", "-"])
    assert args.out == "-"


@pytest.mark.parametrize(
    "arguments",
    [
        ["compare", "base", "head", "--gate-flips", "all,regression"],
        ["compare", "base", "head", "--base-config", ".model=x"],
        ["compare", "base", "head", "--k", "1,,2"],
        ["compare", "base", "head", "--by", "config."],
        ["report", "history", "--format", "json", "--no-gate-rate"],
    ],
)
def test_invalid_options_fail_before_reading(
    arguments: list[str], capsys: pytest.CaptureFixture[str]
) -> None:
    assert main(arguments) == 2
    output = capsys.readouterr()
    assert output.out == ""
    assert 'Run "evalmany --help" for usage.' in output.err
