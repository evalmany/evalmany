"""The generation contract through the CLI and a fake HTTP transport."""

import json
import sys
from pathlib import Path
from typing import Any

import pytest

from trialkit import judge
from trialkit.cases import read_yaml_cases
from trialkit.cli import main
from trialkit.core import read_cases
from trialkit.judge.http import HttpRequest, HttpResponse

_FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/cli/cases-generate.json").read_bytes()
)
_URL = "http://127.0.0.1:1/v1"
_KEY = "generation-test-key"
_CUSTOM_KEY = "generation-custom-test-key"


@pytest.fixture(autouse=True)
def _keys(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", _KEY)
    monkeypatch.setenv("TRIALKIT_GENERATE_TEST_KEY", _CUSTOM_KEY)
    monkeypatch.delenv("TRIALKIT_MISSING_GENERATE_KEY", raising=False)
    monkeypatch.delenv("constructor", raising=False)


def _fake_model(
    monkeypatch: pytest.MonkeyPatch,
    reply: object,
    *,
    model: str = "drafter-1",
    status: int = 200,
) -> list[HttpRequest]:
    received: list[HttpRequest] = []
    real_factory = judge.openai_compatible

    def transport(request: HttpRequest) -> HttpResponse:
        received.append(request)
        body = (
            {
                "model": model,
                "choices": [{"message": {"content": json.dumps(reply)}, "finish_reason": "stop"}],
            }
            if status == 200
            else reply
        )
        return HttpResponse(status, {"Content-Type": "application/json"}, json.dumps(body).encode())

    def factory(**options: Any) -> judge.OpenAICompatiblePorts:
        return real_factory(**options, transport=transport)

    monkeypatch.setattr(judge, "openai_compatible", factory)
    return received


def _args(source: Path, out: Path) -> list[str]:
    return [
        "cases",
        "generate",
        str(source),
        "--base-url",
        _URL,
        "--model",
        "drafter",
        "--out",
        str(out),
    ]


def test_help_shows_a_complete_base_url(capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["cases", "generate", "--help"]) == 0
    assert "https://api.openai.com/v1" in capsys.readouterr().out


@pytest.mark.parametrize("extension", [".jsonl", ".yaml"])
def test_redacted_generation(
    extension: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    received = _fake_model(monkeypatch, _FIXTURE["reply"])
    monkeypatch.delenv("OPENAI_API_KEY")
    for name, text in reversed(list(_FIXTURE["documents"].items())):
        file = tmp_path / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(text.encode())
    out = tmp_path / f"draft{extension}"
    redact = tmp_path / "redact.py"
    existing = tmp_path / "existing.jsonl"
    redact.write_text(
        'def redact(text):\n    return text.removeprefix("PRIVATE_ ")\n', encoding="utf-8"
    )
    original = (json.dumps(_FIXTURE["existing"]) + "\n").encode()
    existing.write_bytes(original)
    assert (
        main(
            [
                *_args(tmp_path / "source.data", out),
                str(tmp_path / "folder"),
                "--api-key-env",
                "TRIALKIT_GENERATE_TEST_KEY",
                "--redact",
                str(redact),
                "--existing",
                str(existing),
            ]
        )
        == 0
    )
    result = capsys.readouterr()
    assert "wrote 3 cases" in result.out
    assert result.err == ""
    (request,) = received
    assert request.url == f"{_URL}/chat/completions"
    assert request.headers["Authorization"] == f"Bearer {_CUSTOM_KEY}"
    body = json.loads(request.body)
    assert body["model"] == "drafter"
    prompt = body["messages"][1]["content"]
    assert "Number of cases: 5" in prompt
    assert "PRIVATE_" not in prompt
    assert json.loads(prompt.split("<source>\n")[1].split("\n</source>")[0]) == {
        "documents": [
            {"id": f"source-{index}", "text": text}
            for index, text in enumerate(_FIXTURE["sentText"], 1)
        ]
    }
    rows = read_yaml_cases(out) if extension == ".yaml" else read_cases(out)
    assert [
        {"input": row.input, **({"expected": row.expected} if row.expected is not None else {})}
        for row in rows
    ] == _FIXTURE["draft"]
    assert existing.read_bytes() == original


def test_invalid_options_and_unsafe_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    received = _fake_model(monkeypatch, _FIXTURE["reply"])
    out = tmp_path / "draft.jsonl"
    args = _args(tmp_path / "missing.txt", out)
    for flags, message in (
        ([], "--no-redact"),
        (["--no-redact", "--count=101"], "--count"),
        (["--no-redact", "--base-url=ftp://invalid"], "--base-url"),
        (
            ["--no-redact", "--api-key-env", "TRIALKIT_MISSING_GENERATE_KEY"],
            "TRIALKIT_MISSING_GENERATE_KEY",
        ),
    ):
        assert main([*args, *flags]) == 2
        assert message in capsys.readouterr().err
    monkeypatch.setenv("OPENAI_API_KEY", "  ")
    assert main([*args, "--no-redact"]) == 2
    missing_key = capsys.readouterr().err
    assert "OPENAI_API_KEY" in missing_key
    assert "--api-key-env" in missing_key
    monkeypatch.setenv("OPENAI_API_KEY", _KEY)
    (tmp_path / "missing.txt").write_text("Shareable source", encoding="utf-8")
    out.write_bytes(b"keep")
    assert main([*args, "--no-redact"]) == 1
    assert "already exists" in capsys.readouterr().err
    assert out.read_bytes() == b"keep"
    assert not received


def test_generate_reports_missing_optional_judge(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setitem(sys.modules, "trialkit.judge", None)
    assert main(["cases", "generate", "--help"]) == 0
    assert "--api-key-env" in capsys.readouterr().out
    assert main([*_args(tmp_path / "source.txt", tmp_path / "draft.jsonl"), "--no-redact"]) == 2
    assert "pip install trialkit-judge" in capsys.readouterr().err


def test_a_redactor_error_does_not_expose_source_text(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    received = _fake_model(monkeypatch, _FIXTURE["reply"])
    source = tmp_path / "source.txt"
    redact = tmp_path / "redact.py"
    out = tmp_path / "draft.jsonl"
    source.write_text("PRIVATE_TEXT", encoding="utf-8")
    redact.write_text("def redact(text):\n    raise ValueError(text)\n", encoding="utf-8")
    assert main([*_args(source, out), "--redact", str(redact)]) == 1
    result = capsys.readouterr()
    assert "--redact" in result.err
    assert "PRIVATE_TEXT" not in result.err
    assert not received
    assert not out.exists()


@pytest.mark.parametrize(
    ("cases", "message"),
    [([_FIXTURE["reply"]["cases"][0]], "no new case"), ([], "case generation")],
)
def test_a_duplicate_only_or_invalid_reply_leaves_no_draft(
    cases: list[object],
    message: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    received = _fake_model(monkeypatch, {"cases": cases})
    source = tmp_path / "source.txt"
    existing = tmp_path / "existing.jsonl"
    out = tmp_path / "draft.jsonl"
    source.write_text("Orders ship on Mondays.", encoding="utf-8")
    existing.write_text(json.dumps(_FIXTURE["existing"]) + "\n", encoding="utf-8")
    assert (
        main([*_args(source, out), "--no-redact", "--count", "1", "--existing", str(existing)]) == 1
    )
    assert message in capsys.readouterr().err
    assert len(received) == 1
    assert not out.exists()


@pytest.mark.parametrize("row", _FIXTURE["invalidOptions"], ids=lambda row: row["name"])
def test_invalid_generation_option_is_rejected_before_any_request(
    row: dict[str, Any],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    received = _fake_model(monkeypatch, _FIXTURE["reply"])
    source = tmp_path / "source.txt"
    out = tmp_path / "draft.jsonl"
    source.write_text("Shareable source.", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    args = _args(source, out)
    args[2] = row.get("source", str(source))
    assert main([*args, "--no-redact", *row["args"]]) == 2
    error = capsys.readouterr().err
    assert row["message"] in error
    if "hidden" in row:
        assert row["hidden"] not in error
    assert not received
    assert not out.exists()


@pytest.mark.parametrize("row", _FIXTURE["credentialReplies"], ids=lambda row: row["name"])
def test_model_reply_never_exposes_the_selected_key(
    row: dict[str, Any],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    key = row.get("credential", _FIXTURE["credential"])
    monkeypatch.setenv("TRIALKIT_GENERATE_TEST_KEY", key)
    reply = {"error": row["error"]} if "error" in row else {"cases": row["cases"]}
    received = _fake_model(
        monkeypatch, reply, model=row.get("model", "drafter-1"), status=row.get("status", 200)
    )
    source = tmp_path / "source.txt"
    out = tmp_path / "draft.jsonl"
    source.write_text("Shareable source.", encoding="utf-8")
    assert (
        main(
            [
                *_args(source, out),
                "--api-key-env",
                "TRIALKIT_GENERATE_TEST_KEY",
                "--no-redact",
                "--count",
                "1",
            ]
        )
        == 1
    )
    result = capsys.readouterr()
    assert result.out == ""
    assert row["message"] in result.err
    assert key not in result.err
    assert json.dumps(key)[1:-1] not in result.err
    if "hidden" in row:
        assert row["hidden"] not in result.err
    if "detail" in row:
        assert row["detail"] in result.err
    assert len(received) == 1
    assert not out.exists()


def test_yaml_dependency_is_checked_before_loading_redactor_or_calling_provider(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setitem(sys.modules, "ruamel.yaml", None)
    monkeypatch.delitem(sys.modules, "trialkit.cases._yaml_write", raising=False)
    received = _fake_model(monkeypatch, {"cases": [{"input": "Parking?", "expected": "Free"}]})
    source = tmp_path / "source.txt"
    out = tmp_path / "draft.yml"
    redact = tmp_path / "redact.py"
    source.write_text("Shareable source.", encoding="utf-8")
    redact.write_text("raise RuntimeError('redactor was loaded')\n", encoding="utf-8")
    assert main([*_args(source, out), "--count", "1", "--redact", str(redact)]) == 2
    assert "trialkit-cases[yaml]" in capsys.readouterr().err
    assert not received
    assert not out.exists()
