"""Tests of the requests that the reporter sends, and of what it does when a request fails.

The wire and error cases mirror `requests.test.ts`; Python passes the budget to the transport.
"""

from __future__ import annotations

import asyncio
import contextvars
import dataclasses
import json
import re
import threading
import traceback
import urllib.parse
from collections.abc import Awaitable
from pathlib import Path
from typing import Any

import pytest
from mlflow_fake import Call, FakeExperiment, FakeMlflow, error_reply, latest_metrics
from mlflow_support import (
    CREATE,
    CREATE_EXPERIMENT,
    GET_BY_NAME,
    HOST,
    LOG,
    Recorder,
    animals,
    asynctest,
    calls_to,
    capitals,
    deliver,
    event_of,
    hits_json_decoder_limit,
    metadata_of,
    only_run,
    run_with,
    tiny,
)

from trialkit.core import InfrastructureError
from trialkit.report_mlflow import HttpRequest, HttpResponse, mlflow_reporter
from trialkit.report_mlflow import _api as api_module

EXPERIMENTS = [("7", "evals")]


def reporter_for(fake: FakeMlflow, **options: Any) -> Any:
    return mlflow_reporter(host=HOST, transport=fake.transport, **{"experiment_id": "7", **options})


class TestTheExperiment:
    @asynctest
    async def test_is_used_by_its_id_with_no_call_to_look_it_up(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)

        await run_with(reporter_for(fake), tiny())

        assert not [call for call in fake.calls if "/experiments/" in call.path]
        assert only_run(fake).experiment_id == "7"

    @asynctest
    async def test_is_found_by_its_name(self) -> None:
        fake = FakeMlflow(experiments=[("7", "/Shared/evals")])
        reporter = reporter_for(fake, experiment_id=None, experiment_name="/Shared/evals")

        await run_with(reporter, tiny())

        assert [call.query for call in calls_to(fake, "GET", GET_BY_NAME)] == [
            {"experiment_name": "/Shared/evals"}
        ]
        assert calls_to(fake, "POST", CREATE_EXPERIMENT) == []
        assert only_run(fake).experiment_id == "7"

    @asynctest
    async def test_is_created_when_no_experiment_has_the_name(self) -> None:
        fake = FakeMlflow()
        reporter = reporter_for(fake, experiment_id=None, experiment_name="new evals")

        await run_with(reporter, tiny())

        assert [call.body for call in calls_to(fake, "POST", CREATE_EXPERIMENT)] == [
            {"name": "new evals"}
        ]
        (experiment,) = fake.experiments.values()
        assert experiment.name == "new evals"
        assert only_run(fake).experiment_id == experiment.id

    @asynctest
    async def test_is_created_when_the_token_is_a_part_of_the_error_code_that_says_it_is_missing(
        self,
    ) -> None:
        # The client decides from the code that the server sent. Only the text of an error is
        # redacted.
        fake = FakeMlflow(token="RESOURCE")
        reporter = reporter_for(
            fake, experiment_id=None, experiment_name="new evals", token="RESOURCE"
        )

        await run_with(reporter, tiny())

        assert [call.body for call in calls_to(fake, "POST", CREATE_EXPERIMENT)] == [
            {"name": "new evals"}
        ]

    @pytest.mark.parametrize("code", ["RESOURCE_ALREADY_EXISTS", "ALREADY_EXISTS"])
    @asynctest
    async def test_is_the_one_that_another_process_created_between_the_lookup_and_the_create(
        self, code: str
    ) -> None:
        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            if call.path != CREATE_EXPERIMENT:
                return None
            fake.experiments["55"] = FakeExperiment("55", "raced")
            return error_reply(code, "exists") if code == "ALREADY_EXISTS" else None

        fake = FakeMlflow(intercept=intercept)
        reporter = reporter_for(fake, experiment_id=None, experiment_name="raced")

        _, result = await run_with(reporter, tiny())

        assert result.reporter_errors == ()
        assert only_run(fake).experiment_id == "55"

    @asynctest
    async def test_is_looked_up_once_for_runs_that_share_the_reporter_also_at_the_same_time(
        self,
    ) -> None:
        fake = FakeMlflow()
        reporter = reporter_for(fake, experiment_id=None, experiment_name="shared")

        await asyncio.gather(run_with(reporter, tiny("one")), run_with(reporter, tiny("two")))
        await run_with(reporter, tiny("three"))

        assert len(calls_to(fake, "GET", GET_BY_NAME)) == 1
        assert len(calls_to(fake, "POST", CREATE_EXPERIMENT)) == 1
        assert len({run.experiment_id for run in fake.runs}) == 1
        assert len(fake.runs) == 3

    @asynctest
    async def test_is_looked_up_again_by_the_next_run_when_the_lookup_failed(self) -> None:
        lookups = 0

        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            nonlocal lookups
            if call.path == GET_BY_NAME:
                lookups += 1
                if lookups == 1:
                    return error_reply("INTERNAL_ERROR", "later")
            return None

        fake = FakeMlflow(experiments=EXPERIMENTS, intercept=intercept)
        reporter = reporter_for(fake, experiment_id=None, experiment_name="evals")

        _, first = await run_with(reporter, tiny())
        _, second = await run_with(reporter, tiny())

        assert len(first.reporter_errors) == 1
        assert second.reporter_errors == ()
        assert len(fake.runs) == 1

    @asynctest
    async def test_is_kept_for_the_next_runs_of_another_event_loop(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        reporter = reporter_for(fake, experiment_id=None, experiment_name="evals")

        await run_with(reporter, tiny())
        # A second `asyncio.run` is another event loop: the reporter needs no task of the first.
        await asyncio.get_running_loop().run_in_executor(
            None, lambda: asyncio.run(run_with(reporter, tiny()))
        )

        assert len(fake.runs) == 2
        assert len(calls_to(fake, "GET", GET_BY_NAME)) == 1

    @pytest.mark.parametrize(
        ("status", "leaf", "diagnostic"),
        [
            (404, "invalid", "returned 404"),
            (500, "0", "returned 500"),
            (200, "invalid", "replied with text that is not JSON"),
            (200, "0", "reply exceeds the JSON decoder's nesting limit"),
        ],
    )
    @asynctest
    async def test_deep_experiment_replies_keep_the_http_error_category(
        self, status: int, leaf: str, diagnostic: str
    ) -> None:
        body = '{"extra":' + "[" * 10_000 + leaf + "]" * 10_000 + "}"

        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            return HttpResponse(status, body.encode()) if call.path == GET_BY_NAME else None

        fake = FakeMlflow(intercept=intercept)
        reporter = reporter_for(fake, experiment_id=None, experiment_name="evals")
        events, _ = await run_with(Recorder(), tiny())
        with pytest.raises(InfrastructureError) as raised:
            await deliver(reporter, event_of(events, "RunStarted"))
        if status == 200 and leaf == "0" and not hits_json_decoder_limit(body):
            diagnostic = 'has no "experiment.experiment_id"'
        assert f"GET {GET_BY_NAME}?experiment_name=evals {diagnostic}" in str(raised.value)
        assert [call.path for call in fake.calls] == [GET_BY_NAME]

    @asynctest
    async def test_is_not_created_when_the_lookup_fails_for_another_reason_than_a_missing_one(
        self,
    ) -> None:
        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            if call.path == GET_BY_NAME:
                return HttpResponse(404, b"<html>Not Found</html>")
            return None

        fake = FakeMlflow(intercept=intercept)
        reporter = reporter_for(fake, experiment_id=None, experiment_name="evals")

        _, result = await run_with(reporter, tiny())

        assert calls_to(fake, "POST", CREATE_EXPERIMENT) == []
        assert fake.runs == []
        assert f"GET {GET_BY_NAME}?experiment_name=evals returned 404" in (
            result.reporter_errors[0].message
        )

    @asynctest
    async def test_is_refused_when_it_was_deleted_because_a_run_cannot_go_into_it(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        fake.experiments["7"].lifecycle = "deleted"
        reporter = reporter_for(fake, experiment_id=None, experiment_name="evals")

        _, result = await run_with(reporter, tiny())

        assert 'experiment "evals" is deleted' in result.reporter_errors[0].message
        assert fake.runs == []

    @asynctest
    async def test_is_looked_up_with_a_name_that_a_url_query_must_encode(self) -> None:
        name = "/Shared/trialkit evals (new)?a=b&c#d+é"
        fake = FakeMlflow(experiments=[("7", name)])
        reporter = reporter_for(fake, experiment_id=None, experiment_name=name)

        _, result = await run_with(reporter, tiny())

        assert result.reporter_errors == ()
        (lookup,) = calls_to(fake, "GET", GET_BY_NAME)
        assert lookup.query == {"experiment_name": name}
        # The URL has the characters that JavaScript leaves alone, and encodes the others.
        assert lookup.url.endswith(
            "?experiment_name=%2FShared%2Ftrialkit%20evals%20(new)%3Fa%3Db%26c%23d%2B%C3%A9"
        )


class TestTheRequests:
    @asynctest
    async def test_go_to_the_host_with_its_path_also_when_the_host_ends_in_slashes(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS, prefix="/mlflow")
        reporter = mlflow_reporter(
            host="http://proxy.test/mlflow//", experiment_id="7", transport=fake.transport
        )

        _, result = await run_with(reporter, tiny())

        assert result.reporter_errors == ()
        assert fake.calls[0].url == "http://proxy.test/mlflow/api/2.0/mlflow/runs/create"

    @asynctest
    async def test_ask_for_json_and_say_that_the_body_is_json(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)

        await run_with(reporter_for(fake), tiny())

        for call in fake.calls:
            assert call.headers["accept"] == "application/json"
            assert call.headers["content-type"] == "application/json"

    @asynctest
    async def test_say_no_content_type_for_a_get(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        reporter = reporter_for(fake, experiment_id=None, experiment_name="evals")

        await run_with(reporter, tiny())

        (lookup,) = calls_to(fake, "GET", GET_BY_NAME)
        assert lookup.headers["accept"] == "application/json"
        assert "content-type" not in lookup.headers

    @asynctest
    async def test_carry_a_token_as_a_bearer_token_and_no_authorization_header_without_one(
        self,
    ) -> None:
        with_token = FakeMlflow(experiments=EXPERIMENTS, token="secret")
        open_server = FakeMlflow(experiments=EXPERIMENTS)

        _, authorized = await run_with(reporter_for(with_token, token="secret"), tiny())
        await run_with(reporter_for(open_server), tiny())

        assert authorized.reporter_errors == ()
        assert all(call.headers["authorization"] == "Bearer secret" for call in with_token.calls)
        assert not any("authorization" in call.headers for call in open_server.calls)

    def test_show_no_header_in_their_repr_so_that_a_log_of_a_request_has_no_token(self) -> None:
        request = HttpRequest(
            method="POST",
            url=f"{HOST}/api/2.0/mlflow/runs/create",
            headers={
                "accept": "application/json",
                "authorization": "Bearer s3cr3t",
                "content-type": "application/json",
            },
            body=b'{"run_id":"1"}',
            timeout=30.0,
        )

        text = repr(request)

        assert "s3cr3t" not in text
        assert "authorization" not in text
        # What finds a request in a log is still there.
        assert "method='POST'" in text
        assert f"url={request.url!r}" in text
        assert f"body={request.body!r}" in text
        assert "timeout=30.0" in text

    def test_keep_the_headers_in_the_request_and_in_its_comparison(self) -> None:
        request = HttpRequest("GET", f"{HOST}/x", {"authorization": "Bearer s3cr3t"}, None, 5.0)
        other = dataclasses.replace(request, headers={"authorization": "Bearer other"})

        assert request.headers["authorization"] == "Bearer s3cr3t"
        # `repr` leaves a field out of the text only: two requests that differ in a header differ.
        assert request != other
        assert request == dataclasses.replace(request)

    @asynctest
    async def test_show_no_token_in_the_repr_that_a_transport_that_logs_the_request_prints(
        self,
    ) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS, token="s3cr3t")
        seen: list[tuple[str, str | None]] = []

        def transport(request: HttpRequest) -> HttpResponse:
            seen.append((repr(request), request.headers.get("authorization")))
            return fake.transport(request)

        reporter = mlflow_reporter(
            host=HOST, experiment_id="7", token="s3cr3t", transport=transport
        )

        _, result = await run_with(reporter, tiny())

        # The fake needs the token: the run went through because each request carried it.
        assert result.reporter_errors == ()
        assert len(seen) > 3
        assert {header for _, header in seen} == {"Bearer s3cr3t"}
        assert not any("s3cr3t" in text for text, _ in seen)

    @pytest.mark.parametrize("kind", ["function", "coroutine function"])
    @asynctest
    async def test_call_a_token_function_before_each_request_so_a_renewed_token_is_used(
        self, kind: str
    ) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        issued = 0

        def token() -> str:
            nonlocal issued
            issued += 1
            return f"token-{issued}"

        async def async_token() -> str:
            return token()

        reporter = reporter_for(fake, token=token if kind == "function" else async_token)

        await run_with(reporter)

        assert len(fake.calls) > 10
        assert issued == len(fake.calls)
        assert [call.headers["authorization"] for call in fake.calls] == [
            f"Bearer token-{index + 1}" for index in range(len(fake.calls))
        ]

    @asynctest
    async def test_calls_plain_token_providers_and_transports_off_the_event_loop(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        token_threads: set[threading.Thread] = set()
        transport_threads: set[threading.Thread] = set()

        def token() -> str:
            token_threads.add(threading.current_thread())
            return "t"

        def transport(request: HttpRequest) -> HttpResponse:
            transport_threads.add(threading.current_thread())
            return fake.transport(request)

        await run_with(
            mlflow_reporter(host=HOST, experiment_id="7", token=token, transport=transport),
            tiny(),
        )

        assert token_threads
        assert transport_threads
        assert threading.current_thread() not in token_threads | transport_threads

    @asynctest
    async def test_reports_a_token_provider_failure_without_the_providers_message(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)

        def token() -> str:
            raise RuntimeError("the vault is sealed: private-provider-credential")

        _, result = await run_with(reporter_for(fake, token=token), tiny())

        assert result.reporter_errors[0].name == "InfrastructureError"
        assert result.reporter_errors[0].message == (
            f"mlflow: POST {CREATE} failed: token provider failed"
        )
        assert fake.calls == []

    @pytest.mark.parametrize("returns_coroutine", [False, True])
    @asynctest
    async def test_deferred_provider_cancellation_cannot_reach_transport(
        self, *, returns_coroutine: bool
    ) -> None:
        async def token() -> str:
            provider = asyncio.current_task()
            assert provider is not None
            provider.cancel("provider-only private refresh credential")
            return "unrelated-bearer"

        def sync_token() -> Awaitable[str]:
            return token()

        dispatched: list[str] = []

        async def transport(request: HttpRequest) -> HttpResponse:
            dispatched.append(request.url)
            await asyncio.sleep(0)
            return HttpResponse(500)

        reporter = mlflow_reporter(
            host=HOST,
            experiment_id="7",
            token=sync_token if returns_coroutine else token,
            transport=transport,
        )
        _, result = await run_with(reporter, tiny())

        (error,) = result.reporter_errors
        assert error.name == "InfrastructureError"
        assert error.message == f"mlflow: POST {CREATE} failed: token provider failed"
        assert error.cause is None
        assert dispatched == []

    @asynctest
    async def test_report_a_token_function_that_returns_no_text(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)

        _, result = await run_with(reporter_for(fake, token=lambda: ""), tiny())

        assert "the token must be a non-empty string" in result.reporter_errors[0].message
        assert fake.calls == []

    @asynctest
    async def test_give_the_transport_the_time_limit_in_seconds(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        loop = asyncio.get_running_loop()
        monkeypatch.setattr(loop, "time", lambda: 0.0)
        fake = FakeMlflow(experiments=EXPERIMENTS)
        limits: list[float] = []

        def transport(request: HttpRequest) -> HttpResponse:
            limits.append(request.timeout)
            return fake.transport(request)

        reporter = mlflow_reporter(
            host=HOST, experiment_id="7", transport=transport, request_timeout_ms=1500
        )

        await run_with(reporter, tiny())

        assert limits
        assert set(limits) == {1.5}

    @pytest.mark.parametrize(
        ("value", "seconds"), [(None, 30.0), (60000.0, 60.0)], ids=["none", "whole-float"]
    )
    @asynctest
    async def test_give_the_default_or_a_whole_float_as_the_time_limit(
        self, value: Any, seconds: float, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        loop = asyncio.get_running_loop()
        monkeypatch.setattr(loop, "time", lambda: 0.0)
        fake = FakeMlflow(experiments=EXPERIMENTS)
        limits: list[float] = []

        def transport(request: HttpRequest) -> HttpResponse:
            limits.append(request.timeout)
            return fake.transport(request)

        reporter = mlflow_reporter(
            host=HOST, experiment_id="7", transport=transport, request_timeout_ms=value
        )

        await run_with(reporter, tiny())

        assert set(limits) == {seconds}

    @asynctest
    async def test_calls_an_async_transport_on_the_event_loop(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        loop_thread = threading.current_thread()
        on_loop: set[bool] = set()

        async def coroutine(request: HttpRequest) -> HttpResponse:
            on_loop.add(threading.current_thread() is loop_thread)
            return fake.transport(request)

        await run_with(mlflow_reporter(host=HOST, experiment_id="7", transport=coroutine), tiny())

        assert on_loop == {True}

    @asynctest
    async def test_give_a_transport_the_context_variables_of_the_caller(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        variable: contextvars.ContextVar[str] = contextvars.ContextVar("variable", default="none")
        seen: set[str] = set()

        def transport(request: HttpRequest) -> HttpResponse:
            seen.add(variable.get())
            return fake.transport(request)

        variable.set("caller")
        await run_with(mlflow_reporter(host=HOST, experiment_id="7", transport=transport), tiny())

        assert seen == {"caller"}

    @asynctest
    async def test_use_the_urllib_transport_when_there_is_no_transport_option(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        monkeypatch.setattr(api_module, "urllib_transport", fake.transport)

        _, result = await run_with(mlflow_reporter(host=HOST, experiment_id="7"), tiny())

        assert result.reporter_errors == ()
        assert len(only_run(fake).metrics) > 0

    @asynctest
    async def test_report_a_transport_that_returns_no_response(self) -> None:
        reporter = mlflow_reporter(
            host=HOST,
            experiment_id="7",
            transport=lambda request: {"status": 200},  # type: ignore[arg-type,return-value]
        )

        _, result = await run_with(reporter, tiny())

        assert "the transport returned" in result.reporter_errors[0].message
        assert "not an HttpResponse" in result.reporter_errors[0].message


class TestAnError:
    @asynctest
    async def test_from_the_server_names_the_method_the_path_the_status_and_the_start_of_the_body(
        self,
    ) -> None:
        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            if call.path == LOG:
                return error_reply("INTERNAL_ERROR", f"database is down {'.' * 500}")
            return None

        fake = FakeMlflow(experiments=EXPERIMENTS, intercept=intercept)

        _, result = await run_with(reporter_for(fake))

        assert len(result.reporter_errors) == 1
        (error,) = result.reporter_errors
        assert error.name == "InfrastructureError"
        assert "POST /api/2.0/mlflow/runs/log-batch returned 500" in error.message
        assert '"error_code": "INTERNAL_ERROR"' in error.message
        assert "database is down" in error.message
        # Only the start of a long body.
        assert len(error.message) < 500

    @asynctest
    async def test_never_changes_an_outcome_and_ends_the_run_as_failed(self) -> None:
        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            return error_reply("INTERNAL_ERROR", "down") if call.path == LOG else None

        fake = FakeMlflow(experiments=EXPERIMENTS, intercept=intercept)

        _, result = await run_with(reporter_for(fake))

        assert dict(result.summary.cases) == {
            "pass": 3,
            "fail": 1,
            "error": 1,
            "skip": 1,
            "xfail": 0,
            "xpass": 0,
        }
        assert only_run(fake).status == "FAILED"
        # The first call to log-batch failed, so the run got no event after RunStarted.
        assert ["/".join(call.path.split("/")[-2:]) for call in fake.calls] == [
            "runs/create",
            "runs/log-batch",
            "runs/update",
        ]

    @asynctest
    async def test_while_the_run_completes_leaves_the_metrics_out_and_ends_the_run_as_failed(
        self,
    ) -> None:
        batches = 0

        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            nonlocal batches
            if call.path == LOG:
                batches += 1
                if batches == 2:
                    return error_reply("INTERNAL_ERROR", "down")
            return None

        fake = FakeMlflow(experiments=EXPERIMENTS, intercept=intercept)

        _, result = await run_with(reporter_for(fake))

        assert len(result.reporter_errors) == 1
        run = only_run(fake)
        assert run.status == "FAILED"
        assert run.metrics == []
        # No assessment goes to a trace of a run that failed.
        assert fake.assessments == []

    @asynctest
    async def test_from_an_event_that_is_not_valid_ends_the_run_as_failed_and_is_forgotten(
        self,
    ) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        reporter = reporter_for(fake)
        events, _ = await run_with(Recorder(), tiny())
        trial = event_of(events, "TrialCompleted")
        # An event that another writer made, and that breaks the schema: the scores are missing.
        broken = {**trial, "scores": None}

        await reporter.on_event(event_of(events, "RunStarted"))
        with pytest.raises(TypeError):
            await reporter.on_event(broken)
        calls = len(fake.calls)
        await reporter.on_event(event_of(events, "CaseCompleted"))
        await reporter.on_event(event_of(events, "RunCompleted"))

        assert only_run(fake).status == "FAILED"
        # The run is gone from the reporter: the events after the error send nothing.
        assert len(fake.calls) == calls

    @asynctest
    async def test_from_the_network_names_the_method_and_path_without_retaining_the_error(
        self,
    ) -> None:
        marker = RuntimeError("failure details not for logs")

        def transport(request: HttpRequest) -> HttpResponse:
            raise ConnectionRefusedError("connect ECONNREFUSED 127.0.0.1:5000") from marker

        reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=transport)

        _, result = await run_with(reporter, tiny())

        (error,) = result.reporter_errors
        assert error.name == "InfrastructureError"
        assert error.message == f"mlflow: POST {CREATE} failed: transport failed"
        assert error.cause is None

    @asynctest
    async def test_from_a_transport_that_raises_an_empty_error_uses_fixed_text(self) -> None:
        def transport(request: HttpRequest) -> HttpResponse:
            raise TimeoutError

        reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=transport)

        _, result = await run_with(reporter, tiny())

        assert (
            result.reporter_errors[0].message == f"mlflow: POST {CREATE} failed: transport failed"
        )

    @asynctest
    async def test_does_not_dispatch_if_token_lookup_uses_the_whole_budget(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        loop = asyncio.get_running_loop()
        elapsed = 0.0
        monkeypatch.setattr(loop, "time", lambda: elapsed)

        def token() -> str:
            nonlocal elapsed
            elapsed = 0.100
            return "t"

        reporter = reporter_for(fake, token=token, request_timeout_ms=100)

        _, result = await run_with(reporter, tiny())

        assert result.reporter_errors[0].message == (
            "mlflow: POST /api/2.0/mlflow/runs/create failed: no reply within 100 ms"
        )
        assert fake.calls == []

    @pytest.mark.parametrize("asynchronous", [False, True])
    @asynctest
    async def test_from_a_transport_that_times_out_itself_uses_fixed_text(
        self, *, asynchronous: bool
    ) -> None:
        def transport(request: HttpRequest) -> HttpResponse:
            raise TimeoutError("timed out")

        async def async_transport(request: HttpRequest) -> HttpResponse:
            return transport(request)

        reporter = mlflow_reporter(
            host=HOST, experiment_id="7", transport=async_transport if asynchronous else transport
        )

        _, result = await run_with(reporter, tiny())

        assert result.reporter_errors[0].name == "InfrastructureError"
        assert (
            result.reporter_errors[0].message == f"mlflow: POST {CREATE} failed: transport failed"
        )

    @asynctest
    async def test_is_clear_when_the_reply_is_not_json_for_example_the_login_page_of_a_proxy(
        self,
    ) -> None:
        reporter = mlflow_reporter(
            host=HOST,
            experiment_id="7",
            transport=lambda request: HttpResponse(200, b"<html>Sign in</html>"),
        )

        _, result = await run_with(reporter, tiny())

        assert result.reporter_errors[0].message == (
            "mlflow: POST /api/2.0/mlflow/runs/create replied with text that is not JSON: "
            "<html>Sign in</html>"
        )

    @asynctest
    async def test_is_clear_when_a_reply_has_no_run_id(self) -> None:
        reporter = mlflow_reporter(
            host=HOST,
            experiment_id="7",
            transport=lambda request: HttpResponse(200, b'{"run":{}}'),
        )

        _, result = await run_with(reporter, tiny())

        assert result.reporter_errors[0].message == (
            'mlflow: the reply of POST /api/2.0/mlflow/runs/create has no "run.info.run_id"'
        )

    @asynctest
    async def test_is_clear_when_the_reply_has_bytes_that_are_not_utf8(self) -> None:
        reporter = mlflow_reporter(
            host=HOST,
            experiment_id="7",
            transport=lambda request: HttpResponse(500, b"bad \xff byte"),
        )

        _, result = await run_with(reporter, tiny())

        assert result.reporter_errors[0].message == (
            "mlflow: POST /api/2.0/mlflow/runs/create returned 500: bad \ufffd byte"
        )

    @asynctest
    async def test_is_a_401_when_the_token_is_wrong_with_the_code_of_the_server(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS, token="right")

        _, result = await run_with(reporter_for(fake, token="s3cr3t-token"), tiny())

        message = result.reporter_errors[0].message
        assert "returned 401" in message
        assert "UNAUTHENTICATED" in message
        # The error never holds the token.
        assert "s3cr3t-token" not in message


class TestAReporterThatSeveralRunsShare:
    def expect_separate(self, fake: FakeMlflow, run_ids: dict[str, str]) -> None:
        assert len(fake.runs) == 2

        def run_of(name: str) -> Any:
            return next(run for run in fake.runs if run.tags["trialkit.eval"] == name)

        capitals_run, animals_run = run_of("capitals"), run_of("animals")

        assert capitals_run.tags["trialkit.run_id"] == run_ids["capitals"]
        assert animals_run.tags["trialkit.run_id"] == run_ids["animals"]
        assert latest_metrics(animals_run)["cases.pass"] == 2
        assert latest_metrics(capitals_run)["cases.pass"] == 3
        assert not [key for key in latest_metrics(animals_run) if "europe" in key]
        assert not [key for key in latest_metrics(capitals_run) if "pets" in key]
        assert latest_metrics(animals_run)["tag.pets.cases.pass_rate"] == 1

        # Each assessment names the run of its own eval, both ways.
        for item in fake.assessments:
            metadata = metadata_of(item)
            owner = (
                animals_run if metadata["trialkit.run_id"] == run_ids["animals"] else capitals_run
            )
            assert metadata["mlflow.assessment.sourceRunId"] == owner.id
        of_animals = [item for item in fake.assessments if item.trace_id.startswith("tr-animals")]
        assert len(of_animals) == 2
        assert [metadata_of(item)["trialkit.run_id"] for item in of_animals] == [
            run_ids["animals"],
            run_ids["animals"],
        ]

    @asynctest
    async def test_keeps_each_run_apart_when_they_run_one_after_another(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        reporter = reporter_for(fake)

        first, _ = await run_with(reporter, capitals())
        second, _ = await run_with(reporter, animals())

        self.expect_separate(
            fake,
            {
                "capitals": event_of(first, "RunStarted")["runId"],
                "animals": event_of(second, "RunStarted")["runId"],
            },
        )

    @asynctest
    async def test_keeps_each_run_apart_when_they_run_at_the_same_time(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        reporter = reporter_for(fake)

        (first, first_result), (second, second_result) = await asyncio.gather(
            run_with(reporter, capitals(), concurrency=3),
            run_with(reporter, animals(), concurrency=2),
        )

        self.expect_separate(
            fake,
            {
                "capitals": event_of(first, "RunStarted")["runId"],
                "animals": event_of(second, "RunStarted")["runId"],
            },
        )
        assert first_result.reporter_errors == ()
        assert second_result.reporter_errors == ()

    @asynctest
    async def test_forgets_a_run_when_it_completes_so_that_a_late_event_does_nothing(self) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)
        reporter = reporter_for(fake)
        events, _ = await run_with(reporter)
        calls = len(fake.calls)

        for event in events:
            if event["type"] != "RunStarted":
                await reporter.on_event(event)

        assert len(fake.calls) == calls


class TestASecretInAnError:
    SECRET = "xxxx-leak-me-xxxx"

    @staticmethod
    def printed(error: BaseException) -> str:
        """Every text that a log can print for the error and its causes."""
        return "".join(traceback.format_exception(error))

    @pytest.mark.parametrize(
        ("token", "kind"),
        [({"access_token": SECRET, "expires_in": 3}, "an object"), ([SECRET], "an array")],
        ids=["an object", "a list"],
    )
    def test_says_the_kind_of_a_token_that_is_wrong_and_not_what_it_holds(
        self, token: Any, kind: str
    ) -> None:
        with pytest.raises(TypeError) as raised:
            mlflow_reporter(host=HOST, experiment_id="7", token=token)

        assert str(raised.value) == (
            f"mlflow_reporter: token must be a non-empty string or a function, got {kind}"
        )
        assert self.SECRET not in self.printed(raised.value)

    @asynctest
    async def test_says_the_kind_of_the_result_of_a_token_function_and_not_what_it_holds(
        self,
    ) -> None:
        fake = FakeMlflow(experiments=EXPERIMENTS)

        def token() -> Any:
            # The reply of an OAuth server, which a function that renews a token can return by
            # mistake.
            return {"access_token": self.SECRET, "expires_in": 3}

        _, result = await run_with(reporter_for(fake, token=token), tiny())

        assert [error.message for error in result.reporter_errors] == [
            "mlflow: the token must be a non-empty string, got an object"
        ]
        assert self.SECRET not in repr(result.reporter_errors)
        assert fake.calls == []

    @pytest.mark.parametrize(
        "host",
        [
            f"https://user:{SECRET}@h.example/?o=1",
            f"https://user:{SECRET}@h.example",
            f"user:{SECRET}@h.example",
            urllib.parse.urlsplit(f"https://user:{SECRET}@h.example"),
            [f"https://user:{SECRET}@h.example"],
        ],
        ids=["a password and a query", "a password", "no scheme", "a parsed URL", "a list"],
    )
    def test_does_not_show_a_host_that_holds_a_password(self, host: Any) -> None:
        with pytest.raises(
            TypeError,
            match=(
                r"^mlflow_reporter: host must be the http\(s\) URL of the server, such as .*, "
                r"got "
            ),
        ) as raised:
            mlflow_reporter(host=host, experiment_id="7")

        assert self.SECRET not in self.printed(raised.value)


@pytest.mark.parametrize("asynchronous", [False, True])
@asynctest
async def test_rejects_a_missing_token_callback_result(*, asynchronous: bool) -> None:
    fake = FakeMlflow(experiments=EXPERIMENTS)

    async def async_token() -> Any:
        return None

    _, result = await run_with(
        reporter_for(fake, token=async_token if asynchronous else lambda: None),
        tiny(),
    )
    assert [error.message for error in result.reporter_errors] == [
        "mlflow: the token must be a non-empty string, got null"
    ]
    assert fake.calls == []


@pytest.mark.parametrize(
    "row",
    json.loads(
        (Path(__file__).resolve().parents[3] / "spec/fixtures/mlflow-hosts.json").read_text("utf-8")
    ),
    ids=lambda row: ascii(row["host"]),
)
@asynctest
async def test_checks_the_host_before_transport(row: dict[str, Any]) -> None:
    fake = FakeMlflow(experiments=EXPERIMENTS, prefix=row.get("prefix", ""))
    options: dict[str, Any] = {
        "host": row["host"],
        "experiment_id": "7",
        "transport": fake.transport,
    }
    if not row["valid"]:
        message = (
            "mlflow_reporter: host must be the http(s) URL of the server, such as "
            f"https://mlflow.example.com, got {row['got']}"
        )
        with pytest.raises(TypeError, match=f"^{re.escape(message)}$"):
            mlflow_reporter(**options)
        assert fake.calls == []
    else:
        _, result = await run_with(mlflow_reporter(**options), tiny())
        assert result.reporter_errors == ()
        assert fake.calls[0].url == f"{row.get('base', row['host'])}/api/2.0/mlflow/runs/create"
