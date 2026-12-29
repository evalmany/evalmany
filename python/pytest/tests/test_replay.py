"""The README's evalmany-replay recipe, recorded against a loopback server and replayed offline."""

from __future__ import annotations

import json
import os
import re
import shutil
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from python.pytest.tests.support import Events, read_run

README = Path(__file__).resolve().parents[1] / "README.md"
TICKET = "I was charged twice."
KEY = "sk-test-secret-key"
MODEL = "test-routing-model"
CASSETTE = Path("cassette.json")
MISS = "InfrastructureError"


def recipe() -> dict[str, str]:
    """The Python blocks of the section `Record and replay`, by the name in their first line."""
    text = README.read_text("utf-8")
    section = text.split("\n## Record and replay\n", 1)[1].split("\n## ", 1)[0]
    blocks = re.findall(r"```python\n(.*?)```", section, re.DOTALL)
    return {block.splitlines()[0].removeprefix("# "): block for block in blocks}


class Backend:
    """An OpenAI-compatible server on 127.0.0.1 that answers `billing` to a ticket about a charge,
    and keeps each request that it got."""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        backend = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)))
                messages = body["messages"]
                backend.requests.append(
                    {
                        "path": self.path,
                        "authorization": self.headers.get("authorization"),
                        "model": body["model"],
                        "messages": messages,
                    }
                )
                label = "billing" if "charged" in messages[-1]["content"] else "other"
                reply = json.dumps(
                    {
                        "model": "fake",
                        "choices": [{"finish_reason": "stop", "message": {"content": label}}],
                    }
                ).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(reply)))
                self.end_headers()
                self.wfile.write(reply)

            def log_message(self, format: str, *args: Any) -> None:
                """Writes nothing, so that the output of the tests stays clean."""

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        # `shutdown()` waits for one poll of the server: 0.5 s by default.
        self._thread = threading.Thread(
            target=self._server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        self._thread.start()
        self.url = f"http://127.0.0.1:{self._server.server_port}/v1"

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join()


@pytest.fixture(autouse=True)
def isolated_sessions(monkeypatch: pytest.MonkeyPatch) -> None:
    """Sessions use no proxy and do not reuse pytest's same-second bytecode cache."""
    # A machine that has a proxy must not send the requests of a test to it. `*` bypasses all.
    monkeypatch.setenv("NO_PROXY", "*")
    # The sessions write no bytecode. pytest 9.0.3 reuses its rewritten module when the source has
    # the same size and modification second (9.2 hashes the source), and `trials=3` keeps the size.
    monkeypatch.setenv("PYTHONDONTWRITEBYTECODE", "1")


@pytest.fixture
def backend() -> Iterator[Backend]:
    server = Backend()
    try:
        yield server
    finally:
        server.close()


def write_recipe(pytester: pytest.Pytester, *, ticket: str = TICKET, trials: int = 2) -> None:
    """Write the README block, preserving the mtime to exercise pytest's bytecode-cache edge."""
    blocks = recipe()
    assert set(blocks) == {"test_triage.py"}
    module = (
        blocks["test_triage.py"].replace(TICKET, ticket).replace("trials=2", f"trials={trials}")
    )
    assert (module != blocks["test_triage.py"]) == (ticket != TICKET or trials != 2)
    module_path = pytester.path / "test_triage.py"
    previous = module_path.stat() if module_path.exists() else None
    pytester.makepyfile(test_triage=module)
    if previous is not None:
        # A rewrite within the same second, as on a fast machine: a cache that trusts the size and
        # the modification time would replay the old module.
        os.utime(module_path, ns=(previous.st_atime_ns, previous.st_mtime_ns))


def run_session(
    pytester: pytest.Pytester,
    monkeypatch: pytest.MonkeyPatch,
    url: str,
    *,
    record: str | None = None,
) -> tuple[pytest.RunResult, Events]:
    """Runs pytest on the recipe: it records with a key, or it replays with none."""
    if (pytester.path / "eval-results").exists():
        shutil.rmtree(pytester.path / "eval-results")
    monkeypatch.setenv("OPENAI_BASE_URL", url)
    monkeypatch.setenv("OPENAI_MODEL", MODEL)
    if record is not None:
        monkeypatch.setenv("EVALMANY_RECORD", record)
        monkeypatch.setenv("OPENAI_API_KEY", KEY)
    else:
        monkeypatch.delenv("EVALMANY_RECORD", raising=False)
        monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    # Run as a user does, in a process with its own imports and event loop.
    # `pytester` reads UTF-8, but Python before 3.15 writes a pipe in the Windows code page.
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    result = pytester.runpytest_subprocess()
    return result, read_run(pytester, "eval-results")


def error_names(run: Events) -> list[str]:
    return [event["error"]["name"] for event in run.of_type("TrialCompleted") if "error" in event]


class TestRecordAndReplay:
    def test_records_the_replies_once_and_replays_them_with_the_server_gone(
        self, pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch, backend: Backend
    ) -> None:
        write_recipe(pytester)

        result, run = run_session(pytester, monkeypatch, backend.url, record="1")

        result.assert_outcomes(passed=1)
        assert run.case("test_double_charge")["outcome"] == "pass"
        # One call for each trial, and the key that the app gave.
        assert [(item["path"], item["authorization"]) for item in backend.requests] == [
            ("/v1/chat/completions", f"Bearer {KEY}")
        ] * 2
        for item in backend.requests:
            assert item["model"] == MODEL
            system, user = item["messages"]
            assert system["role"] == "system"
            assert "billing" in system["content"]
            assert "other" in system["content"]
            assert user == {"role": "user", "content": TICKET}
        recorded = (pytester.path / CASSETTE).read_bytes()
        assert KEY.encode() not in recorded
        assert len(json.loads(recorded)["entries"][0]["responses"]) == 2

        backend.close()
        result, run = run_session(pytester, monkeypatch, backend.url)

        result.assert_outcomes(passed=1)
        assert run.case("test_double_charge")["outcome"] == "pass"
        assert (pytester.path / CASSETTE).read_bytes() == recorded


class TestAMissIsAnError:
    @pytest.fixture
    def recorded(
        self, pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch, backend: Backend
    ) -> bytes:
        """The cassette of the first session. The tests then change the eval and replay it."""
        write_recipe(pytester)
        result, _ = run_session(pytester, monkeypatch, backend.url, record="1")
        result.assert_outcomes(passed=1)
        recorded = (pytester.path / CASSETTE).read_bytes()
        # The tests count replies: a retried request in this session would add a third one.
        assert len(backend.requests) == 2, backend.requests
        assert len(json.loads(recorded)["entries"][0]["responses"]) == 2
        return recorded

    def test_a_changed_prompt_ends_in_error_and_not_in_fail(
        self,
        pytester: pytest.Pytester,
        monkeypatch: pytest.MonkeyPatch,
        backend: Backend,
        recorded: bytes,
    ) -> None:
        backend.close()
        write_recipe(pytester, ticket="I was charged three times.")

        result, run = run_session(pytester, monkeypatch, backend.url)

        result.assert_outcomes(failed=1)
        assert run.case("test_double_charge")["outcome"] == "error"
        assert error_names(run) == [MISS]
        assert (pytester.path / CASSETTE).read_bytes() == recorded

    def test_a_third_trial_of_a_cassette_with_two_replies_ends_in_error(
        self,
        pytester: pytest.Pytester,
        monkeypatch: pytest.MonkeyPatch,
        backend: Backend,
        recorded: bytes,
    ) -> None:
        backend.close()
        write_recipe(pytester, trials=3)

        result, run = run_session(pytester, monkeypatch, backend.url)

        result.assert_outcomes(failed=1)
        assert run.case("test_double_charge")["outcome"] == "error"
        assert error_names(run) == [MISS]
        assert run.case("test_double_charge")["passes"] == 2

    def test_auto_adds_only_the_third_reply(
        self,
        pytester: pytest.Pytester,
        monkeypatch: pytest.MonkeyPatch,
        backend: Backend,
        recorded: bytes,
    ) -> None:
        write_recipe(pytester, trials=3)
        result, run = run_session(pytester, monkeypatch, backend.url, record="auto")
        result.assert_outcomes(passed=1)
        assert len(backend.requests) == 3
        assert run.of_type("RunStarted")[0]["labels"]["model"].startswith("auto:")
        entry = json.loads((pytester.path / CASSETTE).read_bytes())["entries"][0]
        assert entry["responses"][:2] == json.loads(recorded)["entries"][0]["responses"]
        assert len(entry["responses"]) == 3

    def test_recording_the_changed_request_keeps_the_original(
        self,
        pytester: pytest.Pytester,
        monkeypatch: pytest.MonkeyPatch,
        backend: Backend,
        recorded: bytes,
    ) -> None:
        write_recipe(pytester, ticket="I was charged three times.")

        result, _run = run_session(pytester, monkeypatch, backend.url, record="1")

        result.assert_outcomes(passed=1)
        assert len(backend.requests) == 4
        assert backend.requests[-1]["messages"][-1]["content"] == "I was charged three times."
        original, changed = json.loads((pytester.path / CASSETTE).read_bytes())["entries"]
        assert original == json.loads(recorded)["entries"][0]
        assert len(changed["responses"]) == 2
