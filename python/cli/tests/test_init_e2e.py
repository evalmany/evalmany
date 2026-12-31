"""A project that `evalmany init` set up: the eval that it wrote runs under pytest with no key and
no network call to a provider, writes a run, and two runs compare.

The model evals run against a server on the loopback address, which answers like the provider.
They record once, with a key, and then replay with the server gone and no key through
evalmany-replay, with no paid call.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shlex
import shutil
import subprocess
import sys
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from ruamel.yaml import YAML

from evalmany.cli import _version, main
from evalmany.cli._init import run_init

GOLDEN = Path(__file__).resolve().parent / "init"
RUNNER_RANGES = Path(__file__).resolve().parents[3] / "spec/fixtures/init/runner-ranges.json"
SHA = "0123456789abcdef0123456789abcdef01234567"
KEY = "sk-test-secret-key"
CHAT = {
    "model": "fake",
    "choices": [
        {
            "index": 0,
            "finish_reason": "stop",
            "message": {"role": "assistant", "content": "billing"},
        }
    ],
    "usage": {"prompt_tokens": 1, "completion_tokens": 1},
}
MESSAGES = {
    "model": "fake",
    "stop_reason": "end_turn",
    "content": [{"type": "text", "text": "billing"}],
    "usage": {"input_tokens": 1, "output_tokens": 1},
}


class FakeProvider:
    """A server for Chat Completions and Messages that records what it is asked."""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        requests = self.requests

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length))
                headers = {name.lower(): value for name, value in self.headers.items()}
                requests.append({"path": self.path, "headers": headers, "body": body})
                reply = {"/v1/chat/completions": CHAT, "/v1/messages": MESSAGES}.get(self.path)
                data = json.dumps(reply if reply is not None else {}).encode()
                self.send_response(200 if reply is not None else 404)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, format: str, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def stop(self) -> None:
        """Stops answering: a request after this fails to connect."""
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


@pytest.fixture
def provider() -> Iterator[FakeProvider]:
    fake = FakeProvider()
    yield fake
    fake.stop()


@pytest.fixture(autouse=True)
def action_commit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_version, "ACTION_COMMIT", SHA)


def environment(**extra: str) -> dict[str, str]:
    """The environment of a developer who has set no key and no record switch."""
    drop = {"EVALMANY_RECORD", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "PYTEST_ADDOPTS"}
    drop |= {name for name in os.environ if name.lower().endswith("_proxy")}
    env = {name: value for name, value in os.environ.items() if name not in drop}
    return {**env, "NO_PROXY": "127.0.0.1", **extra}


def pytest_in(
    project: Path, *args: str, env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    """Runs pytest in the project, as a user does. The asyncio plugin of this repository is off:
    it is a development tool here, and it warns when its settings are missing."""
    command = [sys.executable, "-m", "pytest", *args, "-p", "no:asyncio", "-p", "no:cacheprovider"]
    return subprocess.run(
        command,
        cwd=project,
        env=environment() if env is None else env,
        capture_output=True,
        text=True,
        check=False,
    )


def runs(project: Path) -> list[list[dict[str, Any]]]:
    """The events of each run in `eval-results/`, the oldest first."""
    lines = [
        [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
        for path in (project / "eval-results").glob("*.jsonl")
    ]
    return sorted(lines, key=lambda events: str(events[0]["time"]))


def of_type(events: list[dict[str, Any]], kind: str) -> list[dict[str, Any]]:
    return [event for event in events if event["type"] == kind]


def make_project(root: Path) -> Path:
    """A project with a test of its own, as a pytest project has."""
    (root / ".git").mkdir()
    (root / "pyproject.toml").write_text('[project]\nname = "demo"\nversion = "0.1.0"\n')
    (root / "tests").mkdir()
    (root / "tests" / "test_app.py").write_text("def test_app():\n    assert 1 + 1 == 2\n")
    return root


def init_project(project: Path, capsys: pytest.CaptureFixture[str], *args: str) -> str:
    code = run_init(["--dir", str(project), "--yes", *args])
    output = capsys.readouterr()

    assert code == 0, output.err
    assert output.err == ""
    return output.out


@pytest.mark.parametrize("row", json.loads(RUNNER_RANGES.read_text(encoding="utf-8")))
def test_checks_the_declared_pytest_range_before_writing(
    row: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    manifest = f'[dependency-groups]\ndev = ["pytest{row["pytest"]}"]\n'
    path = tmp_path / "pyproject.toml"
    path.write_text(manifest, encoding="utf-8")
    code = main(["init", "--dir", str(tmp_path), "--yes", "--ci", "none"])
    output = capsys.readouterr()
    assert code == (0 if row["accepted"] else 1), output.err
    if not row["accepted"]:
        assert list(tmp_path.iterdir()) == [path]
        assert path.read_text(encoding="utf-8") == manifest
        assert f"pytest{row['pytest']}" in output.err
        assert "9.0.3" in output.err


def point_at(project: Path, model: str, url: str) -> None:
    """Sends the model calls of the example eval to the local provider."""
    path = project / "evals" / "test_example_eval.py"
    text = path.read_text(encoding="utf-8")
    if model == "openai":
        patched = text.replace("https://openrouter.ai/api/v1", f"{url}/v1")
    else:
        patched = text.replace(
            '    model="claude-haiku-5-5",',
            f'    model="claude-haiku-5-5",\n    base_url="{url}/v1",',
        )
    assert patched != text
    path.write_text(patched, encoding="utf-8")


def test_the_fake_eval_runs_offline_with_pytest_and_two_runs_compare(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = make_project(tmp_path)
    init_project(project, capsys, "--pm", "uv")

    first = pytest_in(project, "evals", "-v")

    assert first.returncode == 0, first.stdout + first.stderr
    assert "PASSED (3/3 trials passed)" in first.stdout
    (events,) = runs(project)
    (started,) = of_type(events, "RunStarted")
    cases = of_type(events, "CaseCompleted")
    assert started["labels"] == {"model": "fake:example"}
    assert started["policy"] == {
        "trials": 3,
        "verdict": "majority",
        "earlyStop": False,
        "errorRetries": 0,
    }
    assert [(case["caseId"], case["outcome"], case["passes"]) for case in cases] == [
        ("test_routes_billing", "pass", 3)
    ]
    assert [(case["caseId"], case["tags"]) for case in of_type(events, "CaseStarted")] == [
        ("test_routes_billing", ["regression"])
    ]
    assert of_type(events, "RunCompleted")[0]["summary"]["ok"] is True

    base = project / "base"
    (project / "eval-results").rename(base)
    second = pytest_in(project, "evals")
    assert second.returncode == 0, second.stdout + second.stderr

    code = main(["compare", str(base), str(project / "eval-results"), "--fail-on-regression"])

    assert code == 0, capsys.readouterr().err


def test_printed_command_imports_a_project_root_module(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = make_project(tmp_path)
    output = init_project(project, capsys, "--pm", "pip")
    (project / "app.py").write_text('def classify(ticket):\n    return "billing"\n')
    generated = project / "evals" / "test_example_eval.py"
    text = generated.read_text(encoding="utf-8").replace(
        "from evalmany.pytest import", "from app import classify\nfrom evalmany.pytest import", 1
    )
    # Use the app function in place of the generated fake.
    generated.write_text(text.replace("def classify(", "def fake_classify("), encoding="utf-8")
    args = shlex.split(output.split("Next: run the install command above, then ")[1])
    env = environment(
        PATH=os.pathsep.join([str(Path(sys.executable).parent), os.environ["PATH"]]),
        PYTEST_ADDOPTS="-p no:xdist -p no:asyncio",
    )
    env.pop("PYTHONPATH", None)
    executable = shutil.which(args[0], path=env["PATH"])
    assert executable is not None, args[0]
    result = subprocess.run(
        [executable, *args[1:]],
        cwd=project,
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert of_type(runs(project)[0], "CaseCompleted")[0]["outcome"] == "pass"

    (project / "eval-results").rename(project / "local-history")
    workflow = YAML(typ="safe").load(project / ".github/workflows/evalmany.yml")
    replay = next(
        step for step in workflow["jobs"]["compare"]["steps"] if step.get("id") == "head_replay"
    )
    receipt = project / "github-output"
    env.update(RUNNER_TEMP=project.as_posix(), GITHUB_OUTPUT=receipt.as_posix())
    result = subprocess.run(
        [shutil.which("bash") or "bash", "-c", 'uv() { shift; "$@"; }\n' + replay["run"]],
        cwd=project / replay["working-directory"],
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert receipt.read_text(encoding="utf-8").strip() == "exit_code=0"
    assert of_type(runs(project)[0], "CaseCompleted")[0]["outcome"] == "pass"


def test_the_project_tests_and_the_eval_run_together(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = make_project(tmp_path)
    init_project(project, capsys)

    result = pytest_in(project, "-q")

    assert result.returncode == 0, result.stdout + result.stderr
    assert "2 passed" in result.stdout


@pytest.mark.parametrize("model", ["openai", "anthropic"])
def test_a_model_eval_records_once_and_replays_with_no_provider_and_no_key(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    provider: FakeProvider,
    model: str,
) -> None:
    assert importlib.util.find_spec("evalmany.replay") is not None
    project = make_project(tmp_path)
    init_project(project, capsys, "--model", model)
    point_at(project, model, provider.url)
    key_name = "OPENROUTER_API_KEY" if model == "openai" else "ANTHROPIC_API_KEY"
    cassette = project / "evals" / "cassette.json"
    missing = pytest_in(project, "evals")

    assert missing.returncode != 0
    assert "No recording matches" in missing.stdout
    assert key_name in missing.stdout
    assert "EVALMANY_RECORD=auto" in missing.stdout
    assert "Real calls can cost money." in missing.stdout
    assert provider.requests == []
    assert not cassette.exists()
    (miss,) = runs(project)
    errors = [event["error"]["name"] for event in of_type(miss, "TrialCompleted")]
    assert errors == ["InfrastructureError"]

    recorded = pytest_in(
        project, "evals", "-v", env=environment(EVALMANY_RECORD="1", **{key_name: KEY})
    )

    assert recorded.returncode == 0, recorded.stdout + recorded.stderr
    assert "PASSED (3/3 trials passed)" in recorded.stdout
    assert len(provider.requests) == 3
    request = provider.requests[0]
    if model == "openai":
        assert request["path"] == "/v1/chat/completions"
        assert request["headers"]["authorization"] == f"Bearer {KEY}"
        assert request["body"]["messages"][-1]["content"].endswith("I was charged twice.")
    else:
        assert request["path"] == "/v1/messages"
        assert request["headers"]["x-api-key"] == KEY
        assert request["body"]["messages"][-1]["content"] == (
            "Classify this ticket as billing, bug, or other. "
            "Return only the label: I was charged twice."
        )
    assert KEY not in cassette.read_text(encoding="utf-8")
    seed = json.loads(cassette.read_bytes())
    seed["entries"][0]["responses"].pop()
    cassette.write_text(json.dumps(seed), encoding="utf-8")
    added = pytest_in(project, "evals", env=environment(EVALMANY_RECORD="auto", **{key_name: KEY}))
    assert added.returncode == 0, added.stdout + added.stderr
    assert len(provider.requests) == 4
    other = {
        "request": {"method": "GET", "url": "https://other.test/"},
        "responses": [{"status": 200, "body": "kept"}],
    }
    seed["entries"].append(other)
    cassette.write_text(json.dumps(seed), encoding="utf-8")
    refreshed = pytest_in(project, "evals", env=environment(EVALMANY_RECORD="1", **{key_name: KEY}))
    assert refreshed.returncode == 0, refreshed.stdout + refreshed.stderr
    assert json.loads(cassette.read_bytes())["entries"][1] == other
    before = cassette.read_bytes()
    key_only = pytest_in(project, "evals", "-v", env=environment(**{key_name: KEY}))
    assert key_only.returncode == 0, key_only.stdout + key_only.stderr
    assert "PASSED (3/3 trials passed)" in key_only.stdout
    assert len(provider.requests) == 7
    assert cassette.read_bytes() == before

    provider.stop()
    replayed = pytest_in(project, "evals", "-v")

    assert replayed.returncode == 0, replayed.stdout + replayed.stderr
    assert "PASSED (3/3 trials passed)" in replayed.stdout
    assert len(provider.requests) == 7
    labels = [of_type(events, "RunStarted")[0]["labels"]["model"] for events in runs(project)]
    live = {
        "openai": f"{provider.url.removeprefix('http://')}:z-ai/glm-5.3-flash",
        "anthropic": "anthropic:claude-haiku-5-5",
    }[model]
    offline = f"replay:{live}"
    assert labels == [offline, live, f"auto:{live}", live, offline, offline]


def test_a_live_model_eval_needs_its_key_and_names_it(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = make_project(tmp_path)
    init_project(project, capsys, "--model", "anthropic", "--no-replay")

    result = pytest_in(project, "evals")

    assert result.returncode != 0
    assert "A live run needs ANTHROPIC_API_KEY." in result.stdout + result.stderr
    assert not (project / "eval-results").exists()


def test_a_recording_needs_its_key_and_names_it(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = make_project(tmp_path)
    init_project(project, capsys, "--model", "openai")

    result = pytest_in(project, "evals", env=environment(EVALMANY_RECORD="1"))

    assert result.returncode != 0
    assert "A recording needs OPENROUTER_API_KEY." in result.stdout + result.stderr


def require_uv() -> str:
    """The path of `uv`. A developer without it skips the tests that need it, and CI fails them."""
    binary = shutil.which("uv")
    if binary is None:
        if os.environ.get("CI", "") not in ("", "0", "false"):
            pytest.fail("uv is not installed, and a run in CI must not skip this test")
        pytest.skip("uv is not installed")
    return binary


def run_uv(binary: str, *args: str, cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [binary, *args], cwd=cwd, env=environment(), capture_output=True, text=True, check=False
    )


def head_install(root: Path, workflow: str) -> tuple[str, Path]:
    """The command of the head install of a generated workflow, and the folder that it runs in."""
    text = (root / ".github" / "workflows" / workflow).read_text(encoding="utf-8")
    steps = YAML(typ="safe").load(text)["jobs"]["compare"]["steps"]
    step = next(step for step in steps if step.get("name") == "Install the head")
    folder = root / step["working-directory"]
    script = 'uv() { printf "uv %s\\n" "$*"; }\n' + step["run"]
    command = subprocess.run(
        [shutil.which("bash") or "bash", "-c", script],
        cwd=folder,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    return command, folder


def copy_input(case: str, destination: Path) -> Path:
    """The input of a golden, as it is, as a project folder that has a `.git`."""
    shutil.copytree(GOLDEN / case / "input", destination)
    (destination / ".git").mkdir()
    return destination


def test_the_lock_of_the_member_golden_is_current_and_serves_the_locked_install(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    binary = require_uv()
    before = copy_input("uv-fake-member", tmp_path / "before")
    after = copy_input("uv-fake-member", tmp_path / "after")

    current = run_uv(binary, "lock", "--check", "--offline", cwd=before)
    init_project(after / "apps" / "demo", capsys)
    command, folder = head_install(
        after, "evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml"
    )
    # Init adds `pytest-evalmany` to the dev group. The lock lacks it (the `uv sync` that init
    # prints locks it) and no index serves it offline, so the install of the head runs on the
    # input, as it was before that edit.
    install = run_uv(
        binary,
        *shlex.split(command)[1:],
        "--dry-run",
        "--offline",
        cwd=before / folder.relative_to(after),
    )

    assert current.returncode == 0, current.stdout + current.stderr
    assert (command, folder) == ("uv sync --locked", after / "apps" / "demo")
    assert install.returncode == 0, install.stdout + install.stderr


def test_a_project_outside_the_workspace_installs_without_the_flag_that_uv_refuses(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    binary = require_uv()
    (tmp_path / ".git").mkdir()
    (tmp_path / "pyproject.toml").write_text(
        '[project]\nname = "init-workspace"\nversion = "0.1.0"\nrequires-python = ">=3.11"\n'
        '\n[tool.uv.workspace]\nmembers = ["packages/*"]\n'
    )
    lib = tmp_path / "packages" / "lib"
    lib.mkdir(parents=True)
    (lib / "pyproject.toml").write_text('[project]\nname = "init-lib"\nversion = "0.1.0"\n')
    lock = run_uv(binary, "lock", "--offline", cwd=tmp_path)
    project = tmp_path / "apps" / "demo"
    project.mkdir(parents=True)
    (project / "pyproject.toml").write_text(
        '[project]\nname = "init-demo"\nversion = "0.1.0"\nrequires-python = ">=3.11"\n'
    )

    # Both installs run before init, whose `pytest-evalmany` requirement no index serves offline.
    plain = run_uv(binary, "sync", "--dry-run", "--offline", cwd=project)
    locked = run_uv(binary, "sync", "--locked", "--dry-run", "--offline", cwd=project)
    init_project(project, capsys, "--pm", "uv")
    command, _folder = head_install(
        tmp_path,
        "evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml",
    )

    assert lock.returncode == 0, lock.stdout + lock.stderr
    assert plain.returncode == 0, plain.stdout + plain.stderr
    assert locked.returncode != 0
    assert "uv.lock" in locked.stderr
    assert command == "uv sync"
