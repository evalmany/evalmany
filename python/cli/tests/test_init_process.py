"""`run_init` and the `Io` of the real process: the streams, the terminal, `uv` as the launcher and
the installer. The rest of `init` takes an `Io` that a test scripts (`test_init.py`).
"""

from __future__ import annotations

import builtins
import io
import os
import subprocess
import sys
from pathlib import Path

import pytest

from evalmany.cli import _init as init_package
from evalmany.cli import _version, main
from evalmany.cli._init import run_init
from evalmany.cli._init.options import INIT_USAGE
from evalmany.cli._init.process import _ask, _install, process_io

SHA = "0123456789abcdef0123456789abcdef01234567"


@pytest.fixture(autouse=True)
def action_commit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_version, "ACTION_COMMIT", SHA)


class Stream:
    """A stream that says whether it is a terminal."""

    def __init__(self, *, terminal: bool) -> None:
        self.terminal = terminal

    def isatty(self) -> bool:
        return self.terminal


def test_help_prints_the_usage_and_exits_with_zero(capsys: pytest.CaptureFixture[str]) -> None:
    assert run_init(["--help"]) == 0

    output = capsys.readouterr()
    assert output.out == INIT_USAGE
    assert output.err == ""
    assert "--replay, --no-replay" in INIT_USAGE


def test_runs_in_the_folder_that_dir_names_and_writes_to_the_process_streams(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tmp_path / ".git").mkdir()

    code = run_init(["--dir", str(tmp_path), "--yes", "--dry-run", "--pm", "uv"])

    output = capsys.readouterr()
    assert code == 0
    assert output.out.startswith("Detected: uv (--pm)\n")
    assert output.out.endswith("Dry run: nothing written.\n")
    assert output.err == ""
    assert list(tmp_path.iterdir()) == [tmp_path / ".git"]


@pytest.mark.parametrize("encoding", ["ascii", "cp1252"])
def test_redirected_dry_run_is_utf8_with_a_legacy_stream_encoding(
    tmp_path: Path, encoding: str
) -> None:
    project = tmp_path / "café-漢"
    project.mkdir()
    (project / ".git").mkdir()
    manifest = project / "pyproject.toml"
    manifest.write_text(
        "# café 漢\n[project]\nname = 'example'\nversion = '0.0.0'\n", encoding="utf-8"
    )
    command = [
        sys.executable,
        "-c",
        "from evalmany.cli import main; raise SystemExit(main())",
        "init",
        "--dir",
        str(project),
        "--yes",
        "--dry-run",
        "--ci",
        "none",
        "--pm",
        "uv",
    ]
    env = {**os.environ, "PYTHONUTF8": "0", "PYTHONIOENCODING": "utf-8"}
    expected = subprocess.run(command, env=env, capture_output=True, check=False)
    assert expected.returncode == 0, expected.stderr
    assert b"-# caf\xc3\xa9 \xe6\xbc\xa2" in expected.stdout
    assert b"+# caf\xc3\xa9 \xe6\xbc\xa2" in expected.stdout

    actual = subprocess.run(
        command, env={**env, "PYTHONIOENCODING": encoding}, capture_output=True, check=False
    )

    assert actual.returncode == 0, actual.stderr
    assert actual.stdout == expected.stdout
    assert actual.stderr == b""
    assert manifest.read_text(encoding="utf-8").startswith("# café 漢\n")


def test_dry_run_writes_exact_utf8_bytes_to_an_ascii_text_wrapper(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / ".git").mkdir()
    (tmp_path / "pyproject.toml").write_text("# café 漢\n", encoding="utf-8")
    args = ["init", "--dir", str(tmp_path), "--yes", "--dry-run", "--pm", "uv"]
    expected = io.StringIO()
    with monkeypatch.context() as patch:
        patch.setattr(sys, "stdout", expected)
        assert main(args) == 0
    out_bytes = io.BytesIO()
    out = io.TextIOWrapper(out_bytes, encoding="ascii")
    with monkeypatch.context() as patch:
        patch.setattr(sys, "stdout", out)
        assert main(args) == 0
    assert out_bytes.getvalue() == expected.getvalue().encode("utf-8")


def test_a_conflict_returns_one_and_writes_its_message_to_stderr(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tmp_path / ".git").mkdir()
    (tmp_path / "evals").mkdir()
    (tmp_path / "evals" / "test_example_eval.py").write_text("mine\n")

    code = run_init(["--dir", str(tmp_path), "--yes"])

    assert code == 1
    assert "conflict(s); nothing written." in capsys.readouterr().err


def test_the_command_line_turns_a_usage_error_into_exit_code_two(
    capsys: pytest.CaptureFixture[str],
) -> None:
    code = main(["init", "--wat"])

    output = capsys.readouterr()
    assert code == 2
    assert output.err.startswith("evalmany: Unknown option '--wat'\n")


def test_the_command_line_reaches_init_with_the_arguments_after_it(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tmp_path / ".git").mkdir()

    code = main(["init", "--dir", str(tmp_path), "--yes", "--ci", "none"])

    capsys.readouterr()
    assert code == 0
    assert (tmp_path / "evals" / "test_example_eval.py").exists()
    assert not (tmp_path / ".github").exists()


def test_an_interrupt_ends_with_exit_code_130_and_says_what_was_written(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def interrupted(args: object, io: object) -> int:
        error = KeyboardInterrupt()
        error.add_note("init write failed for pyproject.toml; already written: evals/x.py")
        raise error

    monkeypatch.setattr(init_package, "init", interrupted)

    assert run_init(["--yes"]) == 130

    assert capsys.readouterr().err == (
        "\nevalmany: interrupted\n"
        "evalmany: init write failed for pyproject.toml; already written: evals/x.py\n"
    )


def test_the_launcher_is_uv_when_uv_started_the_process(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("UV", "/usr/local/bin/uv")
    assert process_io().launcher == "uv"

    monkeypatch.setenv("UV", "")
    assert process_io().launcher is None

    monkeypatch.delenv("UV")
    assert process_io().launcher is None


def test_questions_need_a_terminal_for_both_input_and_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(sys, "stdin", Stream(terminal=True))
    monkeypatch.setattr(sys, "stdout", Stream(terminal=False))
    assert process_io().prompt is None

    monkeypatch.setattr(sys, "stdout", Stream(terminal=True))
    assert process_io().prompt is not None

    monkeypatch.setattr(sys, "stdin", Stream(terminal=False))
    assert process_io().prompt is None

    monkeypatch.setattr(sys, "stdin", None)
    assert process_io().prompt is None


def test_a_question_shows_its_choices_and_default_and_an_end_of_input_takes_the_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    shown: list[str] = []

    def answer(prompt: str) -> str:
        shown.append(prompt)
        return "openai"

    monkeypatch.setattr(builtins, "input", answer)
    assert _ask("Model client", ("fake", "openai"), "fake") == "openai"
    assert shown == ["Model client (fake/openai) [fake]: "]

    def end_of_input(prompt: str) -> str:
        raise EOFError

    monkeypatch.setattr(builtins, "input", end_of_input)
    assert _ask("Model client", ("fake", "openai"), "fake") == ""


def test_the_installer_runs_a_command_in_the_folder_and_reports_a_failure(tmp_path: Path) -> None:
    _install([sys.executable, "-c", "import os; open('ran', 'w').write(os.getcwd())"], tmp_path)

    assert (tmp_path / "ran").read_text() == str(tmp_path)
    with pytest.raises(RuntimeError, match=r"failed \(3\)"):
        _install([sys.executable, "-c", "raise SystemExit(3)"], tmp_path)
    with pytest.raises(RuntimeError, match="could not run"):
        _install(["evalmany-no-such-command"], tmp_path)
