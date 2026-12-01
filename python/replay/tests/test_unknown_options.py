"""Every public replay factory brands unknown keyword options without losing their name."""

from __future__ import annotations

import asyncio
import importlib
from typing import Any

import pytest

from python.core.tests.support import equals
from trialkit.core import Dataset, EvalCase, EvalDefinition, run_eval
from trialkit.judge.http import HttpResponse
from trialkit.replay import recording_http, replay_http


@pytest.mark.parametrize(
    "factory",
    [
        "recording_http",
        "replay_http",
        "httpx-record",
        "httpx-replay",
        "httpx2-record",
        "httpx2-replay",
    ],
)
@pytest.mark.parametrize("keyword", ["mtach_headers", "api_key"])
def test_unknown_keyword_is_misuse(factory: str, keyword: str) -> None:
    secret = "private-keyword-value-marker"
    options: Any = {keyword: secret}

    def task(_: str) -> str:
        if factory == "recording_http":
            recording_http(lambda _: HttpResponse(200, {}, b"{}"), [], **options)
        elif factory == "replay_http":
            replay_http([], **options)
        else:
            family, mode = factory.split("-")
            client = importlib.import_module(family)
            integration = importlib.import_module(f"trialkit.replay.{family}")
            if mode == "record":
                integration.recording_transport(
                    client.MockTransport(lambda _: client.Response(200, json={})), [], **options
                )
            else:
                integration.replay_transport([], **options)
        return ""

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="unknown option",
                dataset=Dataset(cases=[EvalCase("one", "")]),
                task=task,
                scorers=[equals],
            )
        )
    )
    case = result.cases[0]
    assert case.outcome == "error"
    assert case.failures == 0
    assert case.trials[0].error_class == "misuse"
    assert case.reason is not None
    assert keyword in case.reason
    assert secret not in case.reason
