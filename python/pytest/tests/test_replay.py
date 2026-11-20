"""The VCR.py recipe of the README, run against a local HTTP server.

The recipe is the two Python blocks of the section `Record and replay`: a `conftest.py` that gives
each test a cassette, and an eval whose task calls a model over HTTP. These tests write the blocks
as they are and run pytest on them in this process. The server is in this process too, on
127.0.0.1: nothing leaves the machine, and no test calls a paid API.
"""

from __future__ import annotations

import importlib.util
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

from python.pytest.tests.environment import lacking
from python.pytest.tests.support import Events, read_run

README = Path(__file__).resolve().parents[1] / "README.md"
TICKET = "I was charged twice."
KEY = "sk-test-secret-key"
CASSETTE = Path("cassettes") / "test_double_charge.yaml"
MISS = "CannotOverwriteExistingCassetteException"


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
                backend.requests.append(
                    {
                        "path": self.path,
                        "authorization": self.headers.get("authorization"),
                        "ticket": body["messages"][0]["content"],
                    }
                )
                label = "billing" if "charged" in body["messages"][0]["content"] else "other"
                reply = json.dumps({"choices": [{"message": {"content": label}}]}).encode()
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
def vcrpy_is_installed(monkeypatch: pytest.MonkeyPatch) -> None:
    """The recipe needs VCR.py: a developer without it skips the tests, and CI fails."""
    if importlib.util.find_spec("vcr") is None:
        lacking("vcrpy is not installed")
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


def write_recipe(
    pytester: pytest.Pytester, *, conftest_without: str = "", ticket: str = TICKET, trials: int = 2
) -> None:
    """Writes the two blocks, with the changes that a test asks for. A change that finds nothing to
    change is a mistake of the test."""
    blocks = recipe()
    assert set(blocks) == {"conftest.py", "test_triage.py"}
    conftest = blocks["conftest.py"].replace(conftest_without, "")
    assert (conftest != blocks["conftest.py"]) == (conftest_without != "")
    module = (
        blocks["test_triage.py"].replace(TICKET, ticket).replace("trials=2", f"trials={trials}")
    )
    assert (module != blocks["test_triage.py"]) == (ticket != TICKET or trials != 2)
    module_path = pytester.path / "test_triage.py"
    previous = module_path.stat() if module_path.exists() else None
    pytester.makeconftest(conftest)
    pytester.makepyfile(test_triage=module)
    if previous is not None:
        # A rewrite within the same second, as on a fast machine: a cache that trusts the size and
        # the modification time would replay the old module.
        os.utime(module_path, ns=(previous.st_atime_ns, previous.st_mtime_ns))


def run_session(
    pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch, url: str, *, record: bool
) -> tuple[pytest.RunResult, Events]:
    """Runs pytest on the recipe: it records with a key, or it replays with none."""
    if (pytester.path / "eval-results").exists():
        shutil.rmtree(pytester.path / "eval-results")
    monkeypatch.setenv("OPENAI_BASE_URL", url)
    if record:
        monkeypatch.setenv("TRIALKIT_RECORD", "1")
        monkeypatch.setenv("OPENAI_API_KEY", KEY)
    else:
        monkeypatch.delenv("TRIALKIT_RECORD", raising=False)
        monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    # A process of its own, as a user runs it. `pytester` removes the modules that a session in
    # this process imported, and a second import of PyYAML (VCR.py loads it) breaks its parser.
    result = pytester.runpytest_subprocess()
    return result, read_run(pytester, "eval-results")


def error_names(run: Events) -> list[str]:
    return [event["error"]["name"] for event in run.of_type("TrialCompleted") if "error" in event]


class TestRecordAndReplay:
    def test_records_the_replies_once_and_replays_them_with_the_server_gone(
        self, pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch, backend: Backend
    ) -> None:
        write_recipe(pytester)

        result, run = run_session(pytester, monkeypatch, backend.url, record=True)

        result.assert_outcomes(passed=1)
        assert run.case("test_double_charge")["outcome"] == "pass"
        # One call for each trial, and the key that the app gave.
        assert [(item["path"], item["authorization"]) for item in backend.requests] == [
            ("/v1/chat/completions", f"Bearer {KEY}")
        ] * 2
        recorded = (pytester.path / CASSETTE).read_bytes()
        assert KEY.encode() not in recorded
        assert recorded.count(b"- request:") == 2

        backend.close()
        result, run = run_session(pytester, monkeypatch, backend.url, record=False)

        result.assert_outcomes(passed=1)
        assert run.case("test_double_charge")["outcome"] == "pass"
        assert (pytester.path / CASSETTE).read_bytes() == recorded

    def test_the_key_is_in_the_cassette_without_filter_headers(
        self, pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch, backend: Backend
    ) -> None:
        write_recipe(pytester, conftest_without='        filter_headers=["authorization"],\n')

        result, _ = run_session(pytester, monkeypatch, backend.url, record=True)

        result.assert_outcomes(passed=1)
        assert KEY.encode() in (pytester.path / CASSETTE).read_bytes()


class TestAMissIsAnError:
    @pytest.fixture
    def recorded(
        self, pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch, backend: Backend
    ) -> bytes:
        """The cassette of the first session. The tests then change the eval and replay it."""
        write_recipe(pytester)
        result, _ = run_session(pytester, monkeypatch, backend.url, record=True)
        result.assert_outcomes(passed=1)
        recorded = (pytester.path / CASSETTE).read_bytes()
        # The tests count replies: a retried request in this session would add a third one.
        assert len(backend.requests) == 2, backend.requests
        assert recorded.count(b"- request:") == 2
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

        result, run = run_session(pytester, monkeypatch, backend.url, record=False)

        result.assert_outcomes(failed=1)
        assert run.case("test_double_charge")["outcome"] == "error"
        assert error_names(run) == [MISS]
        assert (pytester.path / CASSETTE).read_bytes() == recorded

    def test_a_changed_prompt_replays_the_old_reply_when_the_body_is_not_matched(
        self,
        pytester: pytest.Pytester,
        monkeypatch: pytest.MonkeyPatch,
        backend: Backend,
        recorded: bytes,
    ) -> None:
        backend.close()
        # The recipe without `body` in `match_on`: VCR.py matches the method and the address only.
        write_recipe(pytester, conftest_without=', "body"', ticket="I was charged three times.")

        result, run = run_session(pytester, monkeypatch, backend.url, record=False)

        result.assert_outcomes(passed=1)
        assert run.case("test_double_charge")["outcome"] == "pass"

    def test_a_third_trial_of_a_cassette_with_two_replies_ends_in_error(
        self,
        pytester: pytest.Pytester,
        monkeypatch: pytest.MonkeyPatch,
        backend: Backend,
        recorded: bytes,
    ) -> None:
        backend.close()
        write_recipe(pytester, trials=3)

        result, run = run_session(pytester, monkeypatch, backend.url, record=False)

        result.assert_outcomes(failed=1)
        assert run.case("test_double_charge")["outcome"] == "error"
        assert error_names(run) == [MISS]
        assert run.case("test_double_charge")["passes"] == 2

    def test_a_cassette_that_exists_records_nothing_new_until_it_is_deleted(
        self,
        pytester: pytest.Pytester,
        monkeypatch: pytest.MonkeyPatch,
        backend: Backend,
        recorded: bytes,
    ) -> None:
        write_recipe(pytester, ticket="I was charged three times.")

        # `TRIALKIT_RECORD=1` records into a cassette that does not exist, and into no other.
        result, run = run_session(pytester, monkeypatch, backend.url, record=True)

        result.assert_outcomes(failed=1)
        assert error_names(run) == [MISS]
        assert len(backend.requests) == 2
        assert (pytester.path / CASSETTE).read_bytes() == recorded

        (pytester.path / CASSETTE).unlink()
        result, run = run_session(pytester, monkeypatch, backend.url, record=True)

        result.assert_outcomes(passed=1)
        assert len(backend.requests) == 4
        assert backend.requests[-1]["ticket"] == "I was charged three times."
        assert (pytester.path / CASSETTE).read_bytes() != recorded
