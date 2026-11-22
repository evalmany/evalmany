"""Tests of `load_prompt`. They mirror `prompt.test.ts`.

The server is the fake of the REST API, with the registry of MLflow: its checks and the shape of its
replies are those of a real MLflow 3.17.2. The test of a time limit is about a real timer, so it
waits for 20 ms.
"""

from __future__ import annotations

import json
import threading
import traceback
import urllib.request
from collections.abc import Iterator
from typing import Any

import pytest
from mlflow_fake import (
    FakeMlflow,
    MlflowHttpServer,
    ModelSeed,
    error_reply,
    prompt_version,
)
from mlflow_support import HOST, asynctest

from trialkit.core import InfrastructureError, is_infrastructure_error
from trialkit.core.util import canonical_json
from trialkit.report_mlflow import HttpRequest, HttpResponse, Prompt, load_prompt
from trialkit.report_mlflow import _connection as connection_module

BY_VERSION = "/api/2.0/mlflow/model-versions/get"
BY_ALIAS = "/api/2.0/mlflow/registered-models/alias"

MESSAGES = [
    {"role": "system", "content": "You classify tickets."},
    {"role": "user", "content": "{{ticket}}"},
]

# A prompt with a text version, a longer one, and a chat version.
TRIAGE: ModelSeed = {
    "name": "triage",
    "versions": [
        prompt_version("Classify {{ticket}}.", "first draft"),
        prompt_version("Classify the ticket {{ticket}} as billing, bug or other."),
        prompt_version(MESSAGES),
    ],
    "aliases": {"production": 2, "staging": 3},
}

# A name that needs encoding: a space, an ampersand, a hash, a plus, a percent sign and a letter
# outside ASCII, with an alias that has a letter outside ASCII.
ODD_NAME = "my prompt&v=2#1+\u00e9%41"
ODD_ALIAS = "prod-\u00e9_1"
ODD: ModelSeed = {
    "name": ODD_NAME,
    "versions": [prompt_version("Odd.")],
    "aliases": {ODD_ALIAS: 1},
}

VALID: dict[str, Any] = {"host": HOST, "name": "triage", "version": 1}


def registry(*models: ModelSeed, **options: Any) -> FakeMlflow:
    return FakeMlflow(models=models or [TRIAGE], **options)


async def load(fake: FakeMlflow, **options: Any) -> Prompt:
    given = {"host": HOST, "transport": fake.transport, "name": "triage", **options}
    return await load_prompt(**given)


def intercepting(reply: object) -> FakeMlflow:
    """A fake that answers each request with this JSON and the status 200."""
    return registry(
        intercept=lambda call, fake: HttpResponse(200, json.dumps(reply).encode("utf-8"))
    )


class Unprintable:
    def __repr__(self) -> str:
        raise RuntimeError("no text")


class TestLoadingAVersionByItsNumber:
    @asynctest
    async def test_gives_the_template_the_version_and_the_uri_after_one_request(self) -> None:
        fake = registry()

        prompt = await load(fake, version=2)

        assert prompt == {
            "template": "Classify the ticket {{ticket}} as billing, bug or other.",
            "version": 2,
            "uri": "prompts:/triage/2",
        }
        (call,) = fake.calls
        assert (call.method, call.path, call.query) == (
            "GET",
            BY_VERSION,
            {"name": "triage", "version": "2"},
        )

    @asynctest
    async def test_gives_the_template_as_it_is_no_placeholder_is_filled_and_no_space_is_trimmed(
        self,
    ) -> None:
        text = "  You are {{ role }}.\n\t{{x}} \u00fc \u65e5\u672c\u8a9e \U0001f600  \n"
        fake = registry({"name": "p", "versions": [prompt_version(text)]})

        prompt = await load(fake, name="p", version=1)

        assert prompt["template"] == text

    @asynctest
    async def test_loads_a_prompt_of_an_older_mlflow_that_has_no_type_tag_as_a_text_prompt(
        self,
    ) -> None:
        tags = {"mlflow.prompt.is_prompt": "true", "mlflow.prompt.text": "Old {{x}}"}
        fake = registry({"name": "old", "versions": [{"tags": tags}]})

        prompt = await load(fake, name="old", version=1)

        assert prompt == {"template": "Old {{x}}", "version": 1, "uri": "prompts:/old/1"}

    @asynctest
    async def test_reads_the_prompt_tag_without_regard_to_case_as_the_server_does(self) -> None:
        tags = {"mlflow.prompt.is_prompt": "True", "mlflow.prompt.text": "x"}
        fake = registry({"name": "p", "versions": [{"tags": tags}]})

        assert (await load(fake, name="p", version=1))["template"] == "x"

    @asynctest
    async def test_accepts_a_whole_number_that_is_a_float(self) -> None:
        # `2.0` is what `4.0 / 2` gives: the same rule as for `request_timeout_ms`.
        prompt = await load(registry(), version=2.0)

        assert prompt["version"] == 2
        assert isinstance(prompt["version"], int)


class TestLoadingAVersionByAnAlias:
    @asynctest
    async def test_gives_the_version_that_the_alias_points_to(self) -> None:
        fake = registry()

        prompt = await load(fake, alias="production")

        assert prompt == {
            "template": "Classify the ticket {{ticket}} as billing, bug or other.",
            "version": 2,
            "uri": "prompts:/triage/2",
        }
        (call,) = fake.calls
        assert (call.method, call.path, call.query) == (
            "GET",
            BY_ALIAS,
            {"name": "triage", "alias": "production"},
        )

    @asynctest
    async def test_says_which_version_it_loaded_when_the_alias_moves(self) -> None:
        fake = registry()

        before = await load(fake, alias="production")
        fake.models["triage"].aliases["production"] = 1
        after = await load(fake, alias="production")

        assert (before["version"], before["uri"]) == (2, "prompts:/triage/2")
        assert (after["version"], after["uri"]) == (1, "prompts:/triage/1")
        assert after["template"] == "Classify {{ticket}}."

    @asynctest
    async def test_gives_the_highest_version_for_the_alias_latest_which_mlflow_reserves(
        self,
    ) -> None:
        prompt = await load(registry(), alias="latest")

        assert (prompt["version"], prompt["uri"]) == (3, "prompts:/triage/3")


class TestAChatPrompt:
    @asynctest
    async def test_gives_its_template_as_a_list_of_messages(self) -> None:
        prompt = await load(registry(), version=3)

        assert prompt == {"template": MESSAGES, "version": 3, "uri": "prompts:/triage/3"}
        assert isinstance(prompt["template"], list)

    @pytest.mark.parametrize(
        "text",
        [
            '{"role": "user"}',
            '["hello"]',
            '[{"role": "user", "content": "x"}, null]',
            "not json",
            "[" * 100_000 + "]" * 100_000,
        ],
        ids=["an object", "a list of strings", "a list that has a null", "not JSON", "too deep"],
    )
    @asynctest
    async def test_is_refused_when_its_template_is_no_list_of_messages(self, text: str) -> None:
        tags = {
            "mlflow.prompt.is_prompt": "true",
            "mlflow.prompt.text": text,
            "_mlflow_prompt_type": "chat",
        }
        fake = registry({"name": "chat", "versions": [{"tags": tags}]})

        with pytest.raises(RuntimeError) as error:
            await load(fake, name="chat", version=1)

        assert str(error.value) == (
            'mlflow: version 1 of "chat" is a chat prompt, '
            "but its template is not a list of messages"
        )
        assert not is_infrastructure_error(error.value)


class TestTheResult:
    @asynctest
    async def test_is_json_so_that_it_can_go_in_the_config_of_a_run(self) -> None:
        fake = registry()

        for prompt in [await load(fake, version=2), await load(fake, version=3)]:
            assert json.loads(json.dumps(prompt)) == prompt
            assert json.loads(canonical_json({"prompt": prompt})) == {"prompt": prompt}
            assert sorted(prompt) == ["template", "uri", "version"]

    @asynctest
    async def test_has_a_text_for_a_text_prompt_and_a_list_of_messages_for_a_chat_prompt(
        self,
    ) -> None:
        fake = registry()

        text = await load(fake, version=1)
        chat = await load(fake, version=3)

        assert isinstance(text["template"], str)
        assert isinstance(chat["template"], list)


class TestANameThatIsNoPrompt:
    @pytest.mark.parametrize(
        "model",
        [
            {"name": "m", "versions": [{}]},
            {"name": "m", "versions": [{"tags": {"team": "search"}}]},
            {
                "name": "m",
                "versions": [
                    {"tags": {"mlflow.prompt.is_prompt": "false", "mlflow.prompt.text": "x"}}
                ],
            },
        ],
        ids=["no tags", "other tags", "marked as no prompt"],
    )
    @asynctest
    async def test_is_refused_it_is_a_model_not_a_prompt(self, model: ModelSeed) -> None:
        fake = registry(model)

        with pytest.raises(RuntimeError) as error:
            await load(fake, name="m", version=1)

        assert str(error.value) == 'mlflow: "m" is registered as a model, not as a prompt'
        # A wrong name is a mistake of the caller, not a problem of the server.
        assert not is_infrastructure_error(error.value)

    @asynctest
    async def test_is_refused_for_an_alias_too(self) -> None:
        fake = registry({"name": "m", "versions": [{}], "aliases": {"champion": 1}})

        with pytest.raises(RuntimeError) as error:
            await load(fake, name="m", alias="champion")

        assert str(error.value) == 'mlflow: "m" is registered as a model, not as a prompt'

    @asynctest
    async def test_is_refused_when_its_version_has_no_template(self) -> None:
        tags = {"mlflow.prompt.is_prompt": "true"}
        fake = registry({"name": "empty", "versions": [{"tags": tags}]})

        with pytest.raises(RuntimeError) as error:
            await load(fake, name="empty", version=1)

        assert str(error.value) == (
            'mlflow: version 1 of "empty" has no template (no tag mlflow.prompt.text)'
        )
        assert not is_infrastructure_error(error.value)


class TestAServerThatSaysNo:
    @asynctest
    async def test_is_an_infrastructure_error_for_a_version_that_does_not_exist(self) -> None:
        with pytest.raises(InfrastructureError) as error:
            await load(registry(), version=9)

        message = str(error.value)
        assert message.startswith(f"mlflow: GET {BY_VERSION}?name=triage&version=9 returned 404: ")
        assert "Model Version (name=triage, version=9) not found" in message
        assert is_infrastructure_error(error.value)

    @asynctest
    async def test_answers_an_alias_that_does_not_exist_with_400_as_the_real_server_does(
        self,
    ) -> None:
        with pytest.raises(InfrastructureError) as error:
            await load(registry(), alias="beta")

        message = str(error.value)
        assert f"mlflow: GET {BY_ALIAS}?name=triage&alias=beta returned 400: " in message
        assert "Registered model alias beta not found." in message

    @asynctest
    async def test_answers_a_prompt_that_does_not_exist_with_404(self) -> None:
        with pytest.raises(InfrastructureError) as error:
            await load(registry(), name="nope", alias="production")

        message = str(error.value)
        assert "returned 404" in message
        assert "Registered Model with name=nope not found" in message

    @asynctest
    async def test_refuses_a_name_that_has_a_slash_the_name_is_one_parameter_not_a_path(
        self,
    ) -> None:
        fake = registry()

        with pytest.raises(InfrastructureError) as error:
            await load(fake, name="team/triage", version=1)

        assert "returned 400" in str(error.value)
        assert "Names cannot contain '/' or ':'" in str(error.value)
        assert [call.query["name"] for call in fake.calls] == ["team/triage"]

    @asynctest
    async def test_is_not_retried_when_it_fails_with_500(self) -> None:
        fake = registry(intercept=lambda call, fake: error_reply("INTERNAL_ERROR", "later"))

        with pytest.raises(InfrastructureError, match="returned 500"):
            await load(fake, version=1)

        assert len(fake.calls) == 1

    @asynctest
    async def test_is_an_infrastructure_error_when_the_transport_raises_with_the_error_as_cause(
        self,
    ) -> None:
        cause = ConnectionRefusedError("connect ECONNREFUSED 127.0.0.1:5000")

        def transport(request: HttpRequest) -> HttpResponse:
            raise cause

        with pytest.raises(InfrastructureError) as error:
            await load_prompt(host=HOST, name="triage", version=1, transport=transport)

        assert str(error.value) == (
            f"mlflow: GET {BY_VERSION}?name=triage&version=1 failed: "
            "connect ECONNREFUSED 127.0.0.1:5000"
        )
        assert error.value.__cause__ is cause

    @asynctest
    async def test_is_an_infrastructure_error_when_the_reply_is_not_json_for_example_a_proxy(
        self,
    ) -> None:
        def transport(request: HttpRequest) -> HttpResponse:
            return HttpResponse(200, b"<html>Login</html>")

        with pytest.raises(InfrastructureError) as error:
            await load_prompt(host=HOST, name="triage", version=1, transport=transport)

        assert str(error.value) == (
            f"mlflow: GET {BY_VERSION}?name=triage&version=1 "
            "replied with text that is not JSON: <html>Login</html>"
        )

    @pytest.mark.parametrize(
        ("reply", "text"),
        [
            ({}, 'has no "model_version.version"'),
            ({"model_version": {}}, 'has no "model_version.version"'),
            ({"model_version": {"version": 2}}, 'has no "model_version.version"'),
            (
                {"model_version": {"version": "v2"}},
                'has the version "v2", which is no version number',
            ),
            (
                {"model_version": {"version": "0"}},
                'has the version "0", which is no version number',
            ),
            (
                {"model_version": {"version": "02"}},
                'has the version "02", which is no version number',
            ),
            (
                {"model_version": {"version": "9007199254740993"}},
                'has the version "9007199254740993", which is no version number',
            ),
        ],
        ids=[
            "no model version",
            "no number",
            "a number that is not text",
            "not a number",
            "zero",
            "a zero in front",
            "more than a number holds",
        ],
    )
    @asynctest
    async def test_is_an_infrastructure_error_when_the_reply_has_no_valid_version(
        self, reply: object, text: str
    ) -> None:
        with pytest.raises(InfrastructureError) as error:
            await load(intercepting(reply), version=2)

        assert (
            str(error.value)
            == f"mlflow: the reply of GET {BY_VERSION}?name=triage&version=2 {text}"
        )

    @asynctest
    async def test_reads_the_tags_that_it_can_use_and_leaves_out_the_others(self) -> None:
        reply = {
            "model_version": {
                "version": "4",
                "tags": [
                    {"key": "mlflow.prompt.is_prompt", "value": "true"},
                    {"key": "mlflow.prompt.text"},
                    {"key": "mlflow.prompt.text", "value": "second"},
                    "junk",
                    {"value": "no key"},
                ],
            }
        }

        prompt = await load(intercepting(reply), version=4)

        assert prompt == {"template": "second", "version": 4, "uri": "prompts:/triage/4"}

    @asynctest
    async def test_does_not_find_a_prompt_in_a_reply_whose_tags_are_no_list(self) -> None:
        reply = {"model_version": {"version": "4", "tags": "oops"}}

        with pytest.raises(RuntimeError) as error:
            await load(intercepting(reply), version=4)

        assert str(error.value) == 'mlflow: "triage" is registered as a model, not as a prompt'


TOKEN = "xxxx-redact-me-xxxx"
TOKEN_PATH = f"{BY_VERSION}?name=triage&version=1"


def printed(error: BaseException) -> list[str]:
    """Every text that a log can print for the error, with its causes."""
    return [str(error), repr(error), "".join(traceback.format_exception(error))]


def chain_texts(error: BaseException | None) -> list[str]:
    """The message of the error and of each error in its `__cause__` and `__context__` chains."""
    texts: list[str] = []
    seen: set[int] = set()
    pending = [error]
    while pending:
        item = pending.pop()
        if item is None or id(item) in seen:
            continue
        seen.add(id(item))
        texts.append(str(item))
        pending += [item.__cause__, item.__context__]
    return texts


async def load_with(transport: Any, token: Any = TOKEN) -> Prompt:
    return await load_prompt(host=HOST, name="triage", version=1, token=token, transport=transport)


class TestTheTokenInAnError:
    @asynctest
    async def test_is_replaced_in_the_body_of_a_failed_reply(self) -> None:
        body = json.dumps({"error_code": f"BAD_{TOKEN}", "message": f"echo Bearer {TOKEN}"})

        with pytest.raises(InfrastructureError) as error:
            await load_with(lambda request: HttpResponse(500, body.encode()))

        assert str(error.value) == (
            f"mlflow: GET {TOKEN_PATH} returned 500: "
            '{"error_code": "BAD_[redacted]", "message": "echo Bearer [redacted]"}'
        )
        assert all(TOKEN not in text for text in printed(error.value))

    @asynctest
    async def test_is_not_shown_when_a_token_function_returns_an_object_that_holds_it(self) -> None:
        fake = registry()

        def token() -> Any:
            return {"access_token": TOKEN}

        with pytest.raises(TypeError) as error:
            await load(fake, version=1, token=token)

        assert str(error.value) == "mlflow: the token must be a non-empty string, got an object"
        assert all(TOKEN not in text for text in printed(error.value))
        assert fake.calls == []

    @asynctest
    async def test_is_replaced_in_a_transport_error_and_in_its_causes_which_are_copies(
        self,
    ) -> None:
        original = ConnectionRefusedError(f"refused for Bearer {TOKEN}")
        original.__cause__ = OSError(f"connect ECONNREFUSED, header Bearer {TOKEN}")

        def transport(request: HttpRequest) -> HttpResponse:
            raise original

        with pytest.raises(InfrastructureError) as error:
            await load_with(transport)

        assert str(error.value) == f"mlflow: GET {TOKEN_PATH} failed: refused for Bearer [redacted]"
        cause = error.value.__cause__
        assert cause is not None
        assert cause is not original
        assert str(cause) == "refused for Bearer [redacted]"
        assert str(cause.__cause__) == "connect ECONNREFUSED, header Bearer [redacted]"
        assert all(TOKEN not in text for text in printed(error.value))

    @asynctest
    async def test_leaves_the_original_error_in_no_cause_and_no_context(self) -> None:
        def transport(request: HttpRequest) -> HttpResponse:
            try:
                raise OSError(f"inner, header Bearer {TOKEN}")
            except OSError:
                raise ConnectionRefusedError(f"refused for Bearer {TOKEN}") from None

        with pytest.raises(InfrastructureError) as error:
            await load_with(transport)

        assert error.value.__context__ is None
        texts = chain_texts(error.value)
        assert len(texts) >= 2
        assert all(TOKEN not in text for text in texts)

    @asynctest
    async def test_is_replaced_in_the_text_of_a_valid_reply_that_the_client_refuses(self) -> None:
        body = json.dumps({"model_version": {"version": f"v{TOKEN}", "tags": []}})

        with pytest.raises(InfrastructureError) as error:
            await load_with(lambda request: HttpResponse(200, body.encode()))

        assert str(error.value) == (
            f'mlflow: the reply of GET {TOKEN_PATH} has the version "v[redacted]", '
            "which is no version number"
        )
        assert all(TOKEN not in text for text in printed(error.value))

    @asynctest
    async def test_is_replaced_in_a_reply_that_is_not_json_before_the_text_is_cut(self) -> None:
        text = "x" * 290 + TOKEN

        with pytest.raises(InfrastructureError) as error:
            await load_with(lambda request: HttpResponse(200, text.encode()))

        assert str(error.value) == (
            f"mlflow: GET {TOKEN_PATH} replied with text that is not JSON: {'x' * 290}[redacted]"
        )
        assert all("redact-me" not in shown for shown in printed(error.value))

    @asynctest
    async def test_is_replaced_in_what_a_transport_returned_that_is_no_reply(self) -> None:
        with pytest.raises(TypeError) as error:
            await load_with(lambda request: f"Bearer {TOKEN}")

        assert "[redacted]" in str(error.value)
        assert all(TOKEN not in text for text in printed(error.value))

    @asynctest
    async def test_is_the_value_that_the_token_function_gave_for_that_request(self) -> None:
        calls: list[int] = []

        def token() -> str:
            calls.append(1)
            return f"renewed-{len(calls)}"

        def echo(request: HttpRequest) -> HttpResponse:
            return HttpResponse(502, f"you sent {request.headers['authorization']}".encode())

        messages = []
        for _ in range(2):
            with pytest.raises(InfrastructureError) as error:
                await load_with(echo, token)
            messages.append(str(error.value))

        assert (
            messages == [f"mlflow: GET {TOKEN_PATH} returned 502: you sent Bearer [redacted]"] * 2
        )


class TestTheRequest:
    @asynctest
    async def test_sends_the_token_as_a_bearer_token_and_asks_a_token_function_each_time(
        self,
    ) -> None:
        fake = registry(token="secret")
        asked: list[int] = []

        def token_function() -> str:
            asked.append(1)
            return "secret"

        async def token_coroutine() -> str:
            return "secret"

        await load(fake, version=1, token=token_function)
        await load(fake, alias="staging", token=token_function)
        await load(fake, alias="staging", token=token_coroutine)
        await load(fake, alias="staging", token="secret")

        assert [call.headers["authorization"] for call in fake.calls] == ["Bearer secret"] * 4
        assert len(asked) == 2

    @asynctest
    async def test_sends_no_authorization_header_without_a_token_and_the_server_says_401(
        self,
    ) -> None:
        fake = registry(token="secret")

        with pytest.raises(InfrastructureError) as error:
            await load(fake, version=1)

        assert "authorization" not in fake.calls[0].headers
        assert "returned 401" in str(error.value)
        assert "secret" not in str(error.value)

    @asynctest
    async def test_refuses_a_token_function_that_returns_an_empty_string_before_any_request(
        self,
    ) -> None:
        fake = registry()

        with pytest.raises(TypeError) as error:
            await load(fake, version=1, token=lambda: "")

        assert (
            str(error.value) == "mlflow: the token must be a non-empty string, got a blank string"
        )
        assert fake.calls == []

    @asynctest
    async def test_goes_to_a_server_behind_a_path_and_ignores_the_slash_at_the_end_of_the_host(
        self,
    ) -> None:
        fake = registry(prefix="/mlflow")

        await load(fake, host=f"{HOST}/mlflow/", version=1)

        assert [call.url for call in fake.calls] == [
            f"{HOST}/mlflow{BY_VERSION}?name=triage&version=1"
        ]

    @asynctest
    async def test_encodes_the_name_and_the_alias_and_the_server_reads_them_back_as_they_are(
        self,
    ) -> None:
        fake = registry(ODD)
        name, alias = ODD_NAME, ODD_ALIAS

        by_version = await load(fake, name=name, version=1)
        by_alias = await load(fake, name=name, alias=alias)

        assert [call.query for call in fake.calls] == [
            {"name": name, "version": "1"},
            {"name": name, "alias": alias},
        ]
        assert by_version == by_alias
        assert by_version["uri"] == f"prompts:/{name}/1"

    @asynctest
    async def test_has_the_text_of_the_url_that_javascript_has(self) -> None:
        seen: list[str] = []

        def transport(request: HttpRequest) -> HttpResponse:
            seen.append(request.url)
            return HttpResponse(404, b"{}")

        with pytest.raises(InfrastructureError):
            await load_prompt(host=HOST, name="a!b*c'd(e)f~g h", alias="x-y_z", transport=transport)

        # `encodeURIComponent` of JavaScript leaves `!*'()~` as they are, and codes the space.
        assert seen == [f"{HOST}{BY_ALIAS}?name=a!b*c'd(e)f~g%20h&alias=x-y_z"]

    @asynctest
    async def test_sends_a_get_with_no_body_and_only_the_accept_header_without_a_token(
        self,
    ) -> None:
        fake = registry()

        await load(fake, version=1)

        (call,) = fake.calls
        assert call.body is None
        assert call.headers == {"accept": "application/json"}

    @asynctest
    async def test_uses_the_default_transport_when_it_has_no_transport_and_none_means_the_default(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        fake = registry()
        monkeypatch.setattr(connection_module, "urllib_transport", fake.transport)

        prompt = await load_prompt(
            host=HOST,
            name="triage",
            version=1,
            token=None,
            request_timeout_ms=None,
            transport=None,
        )

        assert prompt["version"] == 1
        assert len(fake.calls) == 1

    # The next test is about a real timer, so it waits for 20 ms.
    @asynctest
    async def test_stops_waiting_for_a_server_that_does_not_answer_after_request_timeout_ms(
        self,
    ) -> None:
        release = threading.Event()

        def transport(request: HttpRequest) -> HttpResponse:
            # A function that ignores its time limit: the worker thread waits, the call does not.
            release.wait(30)
            return HttpResponse(200, b"{}")

        try:
            with pytest.raises(InfrastructureError) as error:
                await load_prompt(
                    host=HOST,
                    name="triage",
                    version=1,
                    request_timeout_ms=20,
                    transport=transport,
                )
        finally:
            release.set()

        assert str(error.value) == (
            f"mlflow: GET {BY_VERSION}?name=triage&version=1 failed: no reply within 20 ms"
        )


class TestTheOptions:
    @pytest.mark.parametrize(
        ("options", "message"),
        [
            (
                {"host": HOST, "name": "triage"},
                r"^load_prompt needs exactly one of alias or version$",
            ),
            (
                {**VALID, "alias": "production"},
                r"^load_prompt needs exactly one of alias or version$",
            ),
            (
                {"host": HOST, "name": None, "version": 1},
                r"^load_prompt: name must be a non-empty string, got null$",
            ),
            ({**VALID, "name": ""}, r'name must be a non-empty string, got ""'),
            ({**VALID, "name": "  "}, r"name must be a non-empty string"),
            ({**VALID, "name": 7}, r"name must be a non-empty string, got 7"),
            (
                {"host": HOST, "name": "triage", "alias": ""},
                r'alias must be a non-empty string, got ""',
            ),
            (
                {"host": HOST, "name": "triage", "alias": 3},
                r"alias must be a non-empty string, got 3",
            ),
            (
                {"host": None, "name": "triage", "version": 1},
                r"^load_prompt: host must be the http\(s\) URL of the server",
            ),
            ({**VALID, "host": "ftp://mlflow.test"}, r"host must be the http\(s\) URL"),
            ({**VALID, "host": f"{HOST}/?o=1"}, r"host must be the http\(s\) URL"),
            (
                {**VALID, "host": "https://user:secret@mlflow.test"},
                r"host must be.*, got a URL with a user name or password$",
            ),
            (
                {**VALID, "token": ""},
                r"token must be a non-empty string or a function, got a blank string",
            ),
            ({**VALID, "transport": "nope"}, r'transport must be a function, got "nope"'),
        ],
        ids=[
            "neither alias nor version",
            "both alias and version",
            "a name that is None",
            "an empty name",
            "a blank name",
            "a number as the name",
            "an empty alias",
            "a number as the alias",
            "no host",
            "a host that is not http",
            "a host with a query",
            "a host with a password",
            "an empty token",
            "a transport that is no function",
        ],
    )
    @asynctest
    async def test_refuse_it_with_a_type_error_before_any_request(
        self, options: dict[str, Any], message: str
    ) -> None:
        fake = registry()

        with pytest.raises(TypeError, match=message):
            await load_prompt(**{"transport": fake.transport, **options})

        assert fake.calls == []

    @pytest.mark.parametrize(
        "version",
        [0, -3, 1.5, float("nan"), float("inf"), 2**53, "2", True],
        ids=["zero", "negative", "a fraction", "NaN", "Infinity", "too big", "text", "a bool"],
    )
    @asynctest
    async def test_refuse_a_version_that_is_no_integer_from_1_with_a_value_error(
        self, version: Any
    ) -> None:
        fake = registry()

        with pytest.raises(
            ValueError, match=r"^load_prompt: version must be an integer from 1, got "
        ):
            await load(fake, version=version)

        assert fake.calls == []

    @pytest.mark.parametrize("value", [0, 1.5, 2**31, float("nan"), "5", True])
    @asynctest
    async def test_refuse_a_request_timeout_ms_that_is_no_integer_from_1_to_2147483647(
        self, value: Any
    ) -> None:
        with pytest.raises(
            ValueError,
            match=r"^load_prompt: request_timeout_ms must be an integer from 1 to 2147483647, got ",
        ):
            await load(registry(), version=1, request_timeout_ms=value)

    @pytest.mark.parametrize("value", [30_000, 2**31 - 1, 60000.0])
    @asynctest
    async def test_accept_a_request_timeout_ms_from_1_to_2147483647(self, value: Any) -> None:
        prompt = await load(registry(), version=1, request_timeout_ms=value)

        assert prompt["version"] == 1

    @asynctest
    async def test_accept_a_request_timeout_ms_of_1_which_a_server_that_does_not_answer_exceeds(
        self,
    ) -> None:
        release = threading.Event()

        def transport(request: HttpRequest) -> HttpResponse:
            release.wait(30)
            return HttpResponse(200, b"{}")

        try:
            with pytest.raises(InfrastructureError) as error:
                await load(registry(), version=1, request_timeout_ms=1, transport=transport)
        finally:
            release.set()

        assert str(error.value) == (
            f"mlflow: GET {BY_VERSION}?name=triage&version=1 failed: no reply within 1 ms"
        )

    @asynctest
    async def test_describe_a_value_that_cannot_be_turned_into_text_and_still_raise_a_type_error(
        self,
    ) -> None:
        with pytest.raises(TypeError, match="name must be a non-empty string"):
            await load(registry(), name=Unprintable(), version=1)
        with pytest.raises(TypeError, match="host must be"):
            await load(registry(), host=Unprintable(), version=1)
        with pytest.raises(TypeError, match="token must be a non-empty string or a function"):
            await load(registry(), version=1, token=10j)

    @asynctest
    async def test_need_the_options_as_keywords(self) -> None:
        with pytest.raises(TypeError):
            await load_prompt(HOST, "triage")  # type: ignore[call-arg]

    @asynctest
    async def test_check_everything_before_the_first_request(self) -> None:
        fake = registry()

        with pytest.raises(TypeError):
            await load(fake, version=1, token=5)

        assert fake.calls == []


class TestTheFakeRegistry:
    """The tests above rely on its checks, which are those of the real server (`handlers.py`,
    `validation.py` and `sqlalchemy_store.py` of MLflow 3.17.2, which also answered the shape of the
    replies in a manual run). Here they are asked directly."""

    @staticmethod
    def ask(path: str, *models: ModelSeed) -> tuple[int, dict[str, Any]]:
        request = HttpRequest("GET", f"{HOST}{path}", {}, None, 1)
        reply = registry(*models).transport(request)
        body: dict[str, Any] = json.loads(reply.body)
        return reply.status, body

    @pytest.mark.parametrize(
        ("path", "status", "code", "message"),
        [
            (
                f"{BY_VERSION}?version=1",
                400,
                "INVALID_PARAMETER_VALUE",
                "Missing value for required parameter 'name'.",
            ),
            (
                f"{BY_VERSION}?name=triage",
                400,
                "INVALID_PARAMETER_VALUE",
                "Missing value for required parameter 'version'.",
            ),
            (
                f"{BY_VERSION}?name=triage&version=",
                400,
                "INVALID_PARAMETER_VALUE",
                "Missing value for required parameter 'version'.",
            ),
            (
                f"{BY_VERSION}?name=triage&version=v1",
                400,
                "INVALID_PARAMETER_VALUE",
                "Parameter 'version' must be an integer, got 'v1'.",
            ),
            (
                f"{BY_VERSION}?name=triage&version=4",
                404,
                "RESOURCE_DOES_NOT_EXIST",
                "Model Version (name=triage, version=4) not found",
            ),
            (
                f"{BY_VERSION}?name=nope&version=1",
                404,
                "RESOURCE_DOES_NOT_EXIST",
                "Model Version (name=nope, version=1) not found",
            ),
            (
                f"{BY_VERSION}?name=a%3Ab&version=1",
                400,
                "INVALID_PARAMETER_VALUE",
                "Invalid model name 'a:b'. Names cannot contain '/' or ':'.",
            ),
            (
                f"{BY_ALIAS}?name=triage",
                400,
                "INVALID_PARAMETER_VALUE",
                "Missing value for required parameter 'alias'.",
            ),
            (
                f"{BY_ALIAS}?name=triage&alias=a%2Fb",
                400,
                "INVALID_PARAMETER_VALUE",
                "Invalid alias name: 'a/b'.",
            ),
            (
                f"{BY_ALIAS}?name=triage&alias=beta",
                400,
                "INVALID_PARAMETER_VALUE",
                "Registered model alias beta not found.",
            ),
            (
                f"{BY_ALIAS}?name=nope&alias=production",
                404,
                "RESOURCE_DOES_NOT_EXIST",
                "Registered Model with name=nope not found",
            ),
            (
                f"{BY_ALIAS}?name=nope&alias=latest",
                404,
                "RESOURCE_DOES_NOT_EXIST",
                "Registered Model with name=nope not found",
            ),
        ],
        ids=[
            "no name",
            "no version",
            "an empty version",
            "a version that is no integer",
            "a version that does not exist",
            "a model that does not exist",
            "a name with a colon",
            "no alias",
            "an alias with a slash",
            "an alias that does not exist",
            "an alias of a model that does not exist",
            "the alias latest of a model that does not exist",
        ],
    )
    def test_refuses(self, path: str, status: int, code: str, message: str) -> None:
        got, body = self.ask(path)

        assert (got, body["error_code"]) == (status, code)
        assert message in body["message"]

    def test_writes_a_version_as_the_real_server_does_the_number_as_text_and_no_empty_list(
        self,
    ) -> None:
        status, body = self.ask(f"{BY_VERSION}?name=triage&version=1")

        assert status == 200
        assert body == {
            "model_version": {
                "name": "triage",
                "version": "1",
                "creation_timestamp": 1_730_000_000_000,
                "last_updated_timestamp": 1_730_000_000_000,
                "current_stage": "None",
                "description": "first draft",
                "source": "dummy-source",
                "run_id": "",
                "status": "READY",
                "tags": [
                    {"key": "mlflow.prompt.is_prompt", "value": "true"},
                    {"key": "mlflow.prompt.text", "value": "Classify {{ticket}}."},
                    {"key": "_mlflow_prompt_type", "value": "text"},
                ],
                "run_link": "",
            }
        }

    def test_writes_a_model_version_that_has_no_tags_and_no_description_without_a_list_of_tags(
        self,
    ) -> None:
        _, body = self.ask(f"{BY_VERSION}?name=m&version=1", {"name": "m", "versions": [{}]})

        assert body["model_version"] == {
            "name": "m",
            "version": "1",
            "creation_timestamp": 1_730_000_000_000,
            "last_updated_timestamp": 1_730_000_000_000,
            "current_stage": "None",
            "description": "",
            "source": "s3://bucket/model",
            "run_id": "",
            "status": "READY",
            "run_link": "",
        }

    def test_lists_the_aliases_of_a_version(self) -> None:
        _, body = self.ask(f"{BY_ALIAS}?name=triage&alias=production")

        assert body["model_version"]["version"] == "2"
        assert body["model_version"]["aliases"] == ["production"]


class TestOverHttp:
    """`load_prompt` with its default transport, against the fake behind a real HTTP server."""

    @pytest.fixture(autouse=True)
    def no_proxy(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """A machine that has a proxy must not send the requests of a test to it."""
        monkeypatch.setattr(urllib.request, "getproxies", dict)

    @pytest.fixture
    def server(self) -> Iterator[MlflowHttpServer]:
        with MlflowHttpServer(FakeMlflow(models=[TRIAGE, ODD], token="secret")) as running:
            yield running

    @asynctest
    async def test_reads_a_prompt_by_version_and_by_alias(self, server: MlflowHttpServer) -> None:
        by_version = await load_prompt(host=server.host, name="triage", version=2, token="secret")
        by_alias = await load_prompt(
            host=server.host, name="triage", alias="production", token="secret"
        )

        assert by_version == by_alias
        assert by_version["uri"] == "prompts:/triage/2"
        assert [call.path for call in server.fake.calls] == [BY_VERSION, BY_ALIAS]

    @asynctest
    async def test_sends_a_name_and_an_alias_that_need_encoding_over_the_wire(
        self, server: MlflowHttpServer
    ) -> None:
        by_version = await load_prompt(host=server.host, name=ODD_NAME, version=1, token="secret")
        by_alias = await load_prompt(
            host=server.host, name=ODD_NAME, alias=ODD_ALIAS, token="secret"
        )

        odd = {"template": "Odd.", "version": 1, "uri": f"prompts:/{ODD_NAME}/1"}
        assert by_version == by_alias == odd
        assert [call.query["name"] for call in server.fake.calls] == [ODD_NAME, ODD_NAME]

    @asynctest
    async def test_raises_what_the_server_says_when_the_token_is_missing(
        self, server: MlflowHttpServer
    ) -> None:
        with pytest.raises(InfrastructureError, match="returned 401"):
            await load_prompt(host=server.host, name="triage", version=1)
