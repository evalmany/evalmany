"""Request deadlines own cancellation, even when application callbacks suppress it."""

from __future__ import annotations

import asyncio

import pytest
from mlflow_fake import FakeMlflow
from mlflow_support import HOST, asynctest

from trialkit.core import InfrastructureError
from trialkit.report_mlflow import HttpRequest, HttpResponse, load_prompt


@pytest.mark.parametrize("stage", ["token", "transport"])
@pytest.mark.parametrize("caller_cancel", [False, True])
@asynctest
async def test_ignores_a_callback_that_swallows_cancellation(
    stage: str, *, caller_cancel: bool
) -> None:
    fake = FakeMlflow(
        models=[
            {
                "name": "one",
                "versions": [
                    {"tags": {"mlflow.prompt.is_prompt": "true", "mlflow.prompt.text": "hello"}}
                ],
            }
        ]
    )
    entered = asyncio.Event()
    cancelled = asyncio.Event()

    async def late_success() -> None:
        entered.set()
        try:
            await asyncio.Future[None]()
        except asyncio.CancelledError:
            cancelled.set()

    async def token() -> str:
        if stage == "token":
            await late_success()
        return "fake-token"

    async def transport(request: HttpRequest) -> HttpResponse:
        if stage == "transport":
            await late_success()
        return fake.transport(request)

    # The test is about the actual request timer. Allow the async callback to start on Windows.
    task = asyncio.create_task(
        load_prompt(
            host=HOST,
            name="one",
            version=1,
            token=token,
            transport=transport,
            request_timeout_ms=200 if not caller_cancel else 30_000,
        )
    )
    await entered.wait()
    if caller_cancel:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        with pytest.raises(InfrastructureError, match="no reply within 200 ms"):
            await task
    # Let the owned task process cancellation; its late token or response must be ignored.
    await asyncio.sleep(0)
    assert cancelled.is_set()
    if stage == "token":
        assert fake.calls == []
