"""The shared HTML and trace-to-case contracts through the Python entry point."""

import hashlib
import json
import re
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli import main
from evalmany.cli._cases import run_cases
from evalmany.cli._render import _html

FIXTURES = Path(__file__).resolve().parents[3] / "spec/fixtures"
CLI = FIXTURES / "cli"
TRACE_ROWS = json.loads((CLI / "cases-from-traces.json").read_bytes())
NUMERIC_ROWS = json.loads((CLI / "report-html-numbers.json").read_bytes())
ATTENTION_ROWS = json.loads((CLI / "report-html-attention.json").read_bytes())


def test_html_report_matches_shared_golden(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsysbinary: pytest.CaptureFixture[bytes]
) -> None:
    name = "report-html.jsonl"
    (tmp_path / name).write_bytes((CLI / name).read_bytes())
    monkeypatch.chdir(tmp_path)
    args = ["report", name, "--by", "model", "--k", "1"]
    assert main(args) == 0
    golden = (CLI / "expected/report-html.html").read_bytes()
    assert (tmp_path / "evalmany-report.html").read_bytes() == golden
    assert main([*args, "--format", "html", "--out", "-"]) == 0
    assert capsysbinary.readouterr().out == golden


def test_html_report_replaces_an_oversized_page(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(_html, "HTML_BYTES", 1)
    assert main(["report", str(CLI / "report-html.jsonl"), "--out", "-"]) == 0
    notice = capsys.readouterr().out
    assert "Report exceeds 10 MiB" in notice
    assert "source JSONL" in notice


@pytest.mark.parametrize("row", NUMERIC_ROWS, ids=[row["eval"] for row in NUMERIC_ROWS])
def test_html_numeric_evidence(
    row: dict[str, Any], monkeypatch: pytest.MonkeyPatch, capsysbinary: pytest.CaptureFixture[bytes]
) -> None:
    monkeypatch.chdir(CLI)
    assert main(["report", "report-html-numbers.jsonl", "--eval", row["eval"], "--out", "-"]) == 0
    output = capsysbinary.readouterr()
    assert not output.err
    for fragment in row["fragments"]:
        assert fragment.encode("utf-8") in output.out
    assert hashlib.sha256(output.out).hexdigest() == row["sha256"]


@pytest.mark.parametrize("row", ATTENTION_ROWS, ids=[row["name"] for row in ATTENTION_ROWS])
def test_html_attention(
    row: dict[str, Any], monkeypatch: pytest.MonkeyPatch, capsysbinary: pytest.CaptureFixture[bytes]
) -> None:
    monkeypatch.chdir(CLI)
    assert main(["report", *row["args"], "--out", "-"]) == 0
    captured = capsysbinary.readouterr()
    assert captured.err == b""
    page = captured.out.decode("utf-8")
    attention = re.search(r'<nav class="attention"[^>]*>(.*?)</nav>', page, re.DOTALL)
    if not row["links"]:
        assert attention is None
        return
    assert attention is not None
    assert "Needs attention" in attention[1]
    shown = re.findall(r'<a href="#([^"]+)">([^<]*)</a>', attention[1])
    assert shown == [(link[0], link[1]) for link in row["links"]]
    for anchor, _, *evidence in row["links"]:
        target = f'id="{anchor}"'
        assert page.count(target) == 1
        if evidence:
            assert f"{target}{evidence[0]}" in page
    more = re.search(r"and \d+ more", attention[1])
    assert (more[0] if more else "") == (f"and {row['more']} more" if row["more"] else "")
    if "sha256" in row:
        assert hashlib.sha256(captured.out).hexdigest() == row["sha256"]


@pytest.mark.parametrize("row", TRACE_ROWS, ids=[row["name"] for row in TRACE_ROWS])
def test_trace_cases_contract(
    row: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    out = tmp_path / "draft.jsonl"
    evidence = tmp_path / "draft.evidence.jsonl"
    path = CLI / row["traceFile"] if "traceFile" in row else FIXTURES / "traces/otel.jsonl"
    paths = [str(path)]
    if "extraTrace" in row:
        paths.append(str(FIXTURES / "traces" / row["extraTrace"]))
    args = row["args"].copy()
    if row.get("redact"):
        redactor = tmp_path / "redact.py"
        private_text = row.get("privateText")
        refusal = (
            f'RuntimeError("%s: %s: %s" % ({private_text!r}, '
            'content["traceId"], content.get("reason")))'
        )
        body = {
            True: "    return content\n",
            "throw-after-kept": (
                "    global kept\n"
                '    if "reason" not in content:\n'
                "        kept = True\n"
                "    elif kept:\n"
                f"        raise {refusal}\n"
                "    return content\n"
            ),
            "throw-kept": f"    raise {refusal}\n",
            "invalid": "    return None\n",
        }[row["redact"]]
        redactor.write_text(f"kept = False\ndef redact(content):\n{body}", encoding="utf-8")
        args.extend(("--redact", str(redactor)))
    assert main(["cases", "from-traces", *paths, "--out", str(out), *args]) == row["exit"]
    output = capsys.readouterr()
    if "warnings" in row:
        assert [line for line in output.err.splitlines() if "warning:" in line] == [
            f"evalmany: warning: {path}:{warning}" for warning in row["warnings"]
        ]
        assert "PRIVATE_" not in output.err
        assert "PRIVATE_" not in output.out
    if row["exit"] != 0:
        if "stderr" in row:
            assert output.err == row["stderr"] + "\n"
            assert output.out == ""
        else:
            assert row["message"] in output.err
        assert not out.exists()
        assert not evidence.exists()
        return
    case = json.loads(out.read_bytes())
    observed = json.loads(evidence.read_bytes())
    assert case["input"] == row["input"]
    assert "expected" not in case
    assert observed["id"] == case["id"]
    assert observed["output"] == row["output"]


def test_trace_cases_redact_and_keep_existing_evidence(tmp_path: Path) -> None:
    out = tmp_path / "draft.jsonl"
    evidence = tmp_path / "draft.evidence.jsonl"
    redactor = tmp_path / "redact.py"
    redactor.write_text(
        "def redact(content):\n"
        '    return {**content, "input": "safe", "output": "safe", "spans": []}\n',
        encoding="utf-8",
    )
    fixture = str(FIXTURES / "traces/otel.jsonl")
    args = [
        "cases",
        "from-traces",
        fixture,
        "--out",
        str(out),
        "--redact",
        str(redactor),
        "--limit",
        "1",
    ]
    assert main(args) == 0
    assert json.loads(out.read_bytes())["input"] == "safe"
    original = evidence.read_bytes()
    assert json.loads(original)["output"] == "safe"
    out.unlink()
    assert main(args) == 1
    assert not out.exists()
    assert evidence.read_bytes() == original


@pytest.mark.parametrize("error_type", [OSError, KeyboardInterrupt])
def test_trace_cases_reports_a_leftover_draft(
    error_type: type[BaseException], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    out = tmp_path / "draft.jsonl"
    error = error_type("evidence write failed")

    def fail_evidence(*_args: object) -> None:
        raise error

    def deny_delete(path: Path) -> None:
        assert path == out
        raise PermissionError("permission denied")

    monkeypatch.setattr("evalmany.cases.write_trace_evidence", fail_evidence)
    monkeypatch.setattr(Path, "unlink", deny_delete)
    with pytest.raises(error_type) as caught:
        run_cases(
            ["from-traces", str(FIXTURES / "traces/otel.jsonl"), "--out", str(out), "--no-redact"]
        )

    message = f"could not remove partial case draft {out} (permission denied)"
    if isinstance(error, KeyboardInterrupt):
        assert caught.value is error
        assert caught.value.__notes__ == [message]
    else:
        assert str(caught.value) == message
        assert caught.value.__cause__ is error
    assert "input" in json.loads(out.read_bytes())
