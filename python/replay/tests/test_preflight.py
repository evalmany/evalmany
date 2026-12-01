"""Multipart headers are refused independently of an already buffered body form."""

from __future__ import annotations

import importlib

import pytest

from trialkit.replay import Cassette


@pytest.mark.parametrize("backend", ["httpx", "httpx2"])
@pytest.mark.parametrize("content", ["multipart text", b"multipart text"])
@pytest.mark.parametrize("mode", ["record", "auto", "replay"])
def test_effective_multipart_headers_precede_body_and_upstream(
    backend: str, content: str | bytes, mode: str
) -> None:
    http = importlib.import_module(backend)
    adapter = importlib.import_module(f"trialkit.replay.{backend}")
    cassette: Cassette = []
    transport = (
        adapter.replay_transport(cassette)
        if mode == "replay"
        else adapter.recording_transport(
            http.MockTransport(lambda _: pytest.fail("multipart preflight reached upstream")),
            cassette,
            mode=mode,
        )
    )
    with (
        http.Client(transport=transport, trust_env=False) as client,
        pytest.raises(TypeError, match="multipart"),
    ):
        client.post(
            "https://model.test/v1",
            headers={"content-type": "multipart/form-data; boundary=local"},
            content=content,
        )
    assert cassette == []
