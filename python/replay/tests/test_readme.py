"""The README's installed-technology examples execute with fake upstreams only."""

from __future__ import annotations

import re
from pathlib import Path

import httpx2
import pytest

from trialkit.replay import read_cassette

_ONBOARDING = Path(__file__).resolve().parents[3] / "spec/fixtures/replay/onboarding-openai.json"


def test_readme_examples_run_offline(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    readme = (Path(__file__).resolve().parents[1] / "README.md").read_text("utf-8")
    blocks = re.findall(r"```python\n(.*?)```", readme, re.DOTALL)
    assert len(blocks) == 3
    classic, sdk, stdlib = blocks
    namespace: dict[str, object] = {"__name__": "replay_readme"}
    exec(compile(sdk, "replay-README", "exec"), namespace)
    run = namespace["test_reply"]
    assert callable(run)
    monkeypatch.chdir(tmp_path)
    path = tmp_path / "cassettes" / "model.json"
    path.parent.mkdir()
    path.write_bytes(_ONBOARDING.read_bytes())

    def no_upstream(**_: object) -> httpx2.HTTPTransport:
        pytest.fail("the README replay must not construct an upstream")

    monkeypatch.delenv("TRIALKIT_RECORD", raising=False)
    monkeypatch.setattr(httpx2, "HTTPTransport", no_upstream)
    run()

    expected = read_cassette(_ONBOARDING)
    response = expected[0]["responses"][0]
    assert "body" in response
    body = response.get("body")

    def fake_upstream(*, trust_env: bool) -> httpx2.MockTransport:
        assert not trust_env
        return httpx2.MockTransport(lambda _: httpx2.Response(200, json=body))

    path.unlink()
    monkeypatch.setenv("TRIALKIT_RECORD", "1")
    monkeypatch.setenv("OPENAI_API_KEY", "fake-docs-key")
    monkeypatch.setattr(httpx2, "HTTPTransport", fake_upstream)
    run()
    assert read_cassette(path) == expected
    monkeypatch.delenv("TRIALKIT_RECORD")
    for block in (classic, stdlib):
        exec(compile(block, "replay-README", "exec"), {"__name__": "replay_readme"})
