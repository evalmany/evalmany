"""The TypeScript-generated CLI cases and the output rules shared by both languages."""

from __future__ import annotations

import io
import json
import sys
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli import main
from trialkit.cli._args import parse
from trialkit.cli._main import _utf8_text
from trialkit.cli._render.document import Table, escape_markdown, write_text
from trialkit.cli._time import parse_time
from trialkit.cli._util import compare_names, names_order
from trialkit.core.util import to_fixed

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
CASES = json.loads((ROOT / "cases.json").read_text(encoding="utf-8"))
NAMES = json.loads((ROOT / "name-order.json").read_text(encoding="utf-8"))
FORMATS = json.loads((ROOT / "format-rules.json").read_text(encoding="utf-8"))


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


@pytest.mark.parametrize("format", ["text", "markdown", "json"])
@pytest.mark.parametrize("disable_rate", [False, True])
def test_detectable_fall_limit_keeps_the_rate_gate(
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
    assert main(arguments) == (0 if disable_rate else 1)
    output = capsys.readouterr()
    assert ("trialkit: regression" in output.err) is not disable_rate
    if format == "json":
        comparison = json.loads(output.out)
        assert comparison["regressed"] is not disable_rate
        trials = comparison["evals"][0]["rates"]["trials"]
        assert trials["detectableFall"] is None
        assert trials["detectableFallReason"] == "too many trials to compute"
    else:
        assert "Detectable fall not computed: too many trials to compute." in output.out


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


def test_since_uses_local_time_for_unzoned_datetime() -> None:
    import datetime

    now = datetime.datetime(2026, 7, 1, 12, 0)
    assert parse_time("2026-07-01T12:00") == int(now.timestamp() * 1000)
    assert parse_time("2026-07-01") == 1782864000000
    assert parse_time("2026-07-01T12:00+02:00") == 1782900000000
    assert parse_time("2026-03-08T24:00") == parse_time("2026-03-09T00:00")


def test_report_requires_explicit_format(capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["report", "history"]) == 2
    assert "npx trialkit report" in capsys.readouterr().err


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
    assert f"trialkit: wrote {output}" in printed.err
    assert json.loads(output.read_text(encoding="utf-8"))["evals"]


def test_by_selectors_remove_whole_config() -> None:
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
    assert args.compare.by == ["model", "config.temperature"]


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
    assert 'Run "trialkit --help" for usage.' in output.err
