"""Tests of the check of the options. They mirror `the options` in `requests.test.ts`.

The reporter checks its options when it is made, so that a mistake never waits for a run.
"""

from __future__ import annotations

import functools
from dataclasses import dataclass
from typing import Any

import pytest
from mlflow_fake import FakeMlflow
from mlflow_support import HOST

from evalmany.report_mlflow import HttpRequest, HttpResponse, mlflow_reporter
from evalmany.report_mlflow._connection import Connection, check_connection
from evalmany.report_mlflow._reporter import check_options

VALID: dict[str, Any] = {"host": HOST, "experiment_id": "7"}


def noop(request: HttpRequest) -> HttpResponse:
    return HttpResponse(200, b"{}")


class Unprintable:
    def __repr__(self) -> str:
        raise RuntimeError("no text")


class TestOptionsThatAreWrong:
    @pytest.mark.parametrize(
        ("options", "message"),
        [
            (
                {"host": HOST},
                r"^mlflow_reporter needs exactly one of experiment_id or experiment_name$",
            ),
            (
                {"host": HOST, "experiment_id": "7", "experiment_name": "evals"},
                r"^mlflow_reporter needs exactly one of experiment_id or experiment_name$",
            ),
            (
                {"host": HOST, "experiment_id": ""},
                r'^mlflow_reporter: experiment_id must be a non-empty string, got ""$',
            ),
            (
                {"host": HOST, "experiment_id": 7},
                r"^mlflow_reporter: experiment_id must be a non-empty string, got 7$",
            ),
            (
                {"host": HOST, "experiment_name": "  "},
                r"experiment_name must be a non-empty string, got \"  \"$",
            ),
            (
                {"host": HOST, "experiment_name": None, "experiment_id": None},
                r"needs exactly one of experiment_id or experiment_name",
            ),
            (
                {"host": "", "experiment_id": "7"},
                r"^mlflow_reporter: host must be the http\(s\) URL of the server, such as "
                r"https://mlflow.example.com, got a blank string$",
            ),
            (
                {"host": 5000, "experiment_id": "7"},
                r"host must be the http\(s\) URL of the server, such as .*, got a number$",
            ),
            (
                {"host": None, "experiment_id": "7"},
                r"host must be the http\(s\) URL of the server, such as .*, got null$",
            ),
            (
                {"host": "localhost:5000", "experiment_id": "7"},
                r"host must be the http\(s\) URL.*, got a string that is not an http\(s\) URL$",
            ),
            (
                {"host": "mlflow.test", "experiment_id": "7"},
                r"host must be the http\(s\) URL.*, got a string that is not an http\(s\) URL$",
            ),
            (
                {"host": "ftp://mlflow.test", "experiment_id": "7"},
                r"host must be the http\(s\) URL.*, got a string that is not an http\(s\) URL$",
            ),
            ({"host": "http://", "experiment_id": "7"}, r"host must be the http\(s\) URL"),
            ({"host": "http://:5000", "experiment_id": "7"}, r"host must be the http\(s\) URL"),
            (
                {"host": "http://localhost:port", "experiment_id": "7"},
                r"host must be the http\(s\)",
            ),
            (
                {"host": "http://localhost:99999", "experiment_id": "7"},
                r"host must be the http\(s\)",
            ),
            ({"host": "http://ml flow.test", "experiment_id": "7"}, r"host must be the http\(s\)"),
            (
                {"host": f"{HOST}/?o=1", "experiment_id": "7"},
                r"host must be the http\(s\) URL.*, got a URL with a query or a fragment$",
            ),
            (
                {"host": f"{HOST}/#/experiments/1", "experiment_id": "7"},
                r"host must be.*, got a URL with a query or a fragment$",
            ),
            (
                {"host": "http://user@mlflow.test", "experiment_id": "7"},
                r"host must be.*, got a URL with a user name or password$",
            ),
            (
                {**VALID, "token": ""},
                r"token must be a non-empty string or a function, got a blank string$",
            ),
            ({**VALID, "token": "  "}, r"token must be a non-empty string or a function"),
            (
                {**VALID, "token": "secret\ud800"},
                r"^mlflow_reporter: token must not have a lone surrogate$",
            ),
            (
                {**VALID, "token": 5},
                r"token must be a non-empty string or a function, got a number$",
            ),
            (
                {**VALID, "token": b"bytes"},
                r"token must be a non-empty string or a function, got an object$",
            ),
            ({**VALID, "run_name": ""}, r'run_name must be a non-empty string, got ""$'),
            (
                {"host": HOST, "experiment_name": "a\ud800"},
                r"^mlflow_reporter: experiment_name must not have a lone surrogate, got ",
            ),
            (
                {"host": HOST, "experiment_id": "7\udc00"},
                r"^mlflow_reporter: experiment_id must not have a lone surrogate, got ",
            ),
            (
                {**VALID, "run_name": "\ud800"},
                r"^mlflow_reporter: run_name must not have a lone surrogate, got ",
            ),
            ({**VALID, "run_name": 3}, r"run_name must be a non-empty string, got 3$"),
            ({**VALID, "transport": "nope"}, r'transport must be a function, got "nope"$'),
        ],
    )
    def test_are_refused_when_the_reporter_is_made(
        self, options: dict[str, Any], message: str
    ) -> None:
        with pytest.raises(TypeError, match=message):
            mlflow_reporter(**options)

    @pytest.mark.parametrize(
        "value",
        [0, -1, 1.5, 2**31, float("nan"), float("inf"), "5", True, False, [30000]],
        ids=repr,
    )
    def test_refuse_a_request_timeout_ms_that_is_not_an_integer_from_1_to_2147483647(
        self, value: Any
    ) -> None:
        with pytest.raises(
            ValueError, match=r"^mlflow_reporter: request_timeout_ms must be an integer"
        ):
            mlflow_reporter(**VALID, request_timeout_ms=value)

    def test_name_the_option_and_the_value_of_a_request_timeout_ms_that_is_wrong(self) -> None:
        with pytest.raises(
            ValueError,
            match=(
                r"^mlflow_reporter: request_timeout_ms must be an integer "
                r"from 1 to 2147483647, got 0$"
            ),
        ):
            mlflow_reporter(**VALID, request_timeout_ms=0)

    @pytest.mark.parametrize("value", [1, 30_000, 2**31 - 1])
    def test_accept_a_request_timeout_ms_from_1_to_2147483647(self, value: int) -> None:
        mlflow_reporter(**VALID, request_timeout_ms=value)

    def test_describe_a_value_that_cannot_be_turned_into_text_and_still_raise_a_type_error(
        self,
    ) -> None:
        with pytest.raises(TypeError, match="host must be"):
            mlflow_reporter(host=Unprintable(), experiment_id="7")  # type: ignore[arg-type]
        with pytest.raises(TypeError, match="token must be a non-empty string or a function"):
            mlflow_reporter(**VALID, token=10j)  # type: ignore[arg-type]

    def test_need_the_host_as_a_keyword(self) -> None:
        with pytest.raises(TypeError):
            mlflow_reporter(experiment_id="7")  # type: ignore[call-arg]
        with pytest.raises(TypeError):
            mlflow_reporter(HOST)  # type: ignore[call-arg]


class TestOptionsThatAreRight:
    def test_accept_an_experiment_id_or_an_experiment_name(self) -> None:
        mlflow_reporter(host=HOST, experiment_id="7", transport=noop)
        mlflow_reporter(host=HOST, experiment_name="evals", transport=noop)

    def test_accept_a_token_as_text_or_as_a_function(self) -> None:
        mlflow_reporter(**VALID, token="secret")
        mlflow_reporter(**VALID, token=lambda: "secret")

    def test_accept_a_none_for_each_option_that_is_not_required(self) -> None:
        mlflow_reporter(
            host=HOST,
            experiment_id="7",
            experiment_name=None,
            token=None,
            run_name=None,
            transport=None,
        )

    def test_accept_a_host_with_a_path_a_port_and_slashes_at_its_end(self) -> None:
        for host in (
            "http://localhost:5000",
            "https://dbc-a1b2345c-d6e7.cloud.databricks.com",
            "http://proxy.test/mlflow//",
            "http://127.0.0.1:0",
            "  http://padded.test  ",
        ):
            mlflow_reporter(host=host, experiment_id="7")

    def test_accept_a_transport_that_is_a_function_a_coroutine_function_or_a_method(self) -> None:
        async def coroutine(request: HttpRequest) -> HttpResponse:
            return HttpResponse(200, b"{}")

        fake = FakeMlflow()
        mlflow_reporter(**VALID, transport=noop)
        mlflow_reporter(**VALID, transport=coroutine)
        mlflow_reporter(**VALID, transport=fake.transport)

    def test_check_nothing_at_import_and_make_no_request(self) -> None:
        fake = FakeMlflow()

        mlflow_reporter(host=HOST, experiment_name="evals", token="t", transport=fake.transport)

        assert fake.calls == []


@dataclass(frozen=True)
class Vault:
    """A token function that is an object. Its `repr` shows the secret that it holds."""

    secret: str

    def __call__(self) -> str:
        return self.secret


class TestTheTokenIsNotInTheRepr:
    """The checked options appear in a log, in a failed `assert` and in a traceback with its
    locals (`python -m pytest -l`). The token must not."""

    @staticmethod
    def connection(token: Any) -> Connection:
        return check_connection(
            "mlflow_reporter", host=HOST, token=token, request_timeout_ms=None, transport=noop
        )

    def test_for_a_token_that_is_text(self) -> None:
        text = repr(self.connection("s3cr3t"))

        assert "s3cr3t" not in text
        # The other options are there.
        assert f"base={HOST!r}" in text
        assert "timeout_ms=30000" in text

    @pytest.mark.parametrize(
        "token",
        [functools.partial(lambda secret: secret, "s3cr3t"), Vault("s3cr3t")],
        ids=["a partial function", "an object with a call method"],
    )
    def test_for_a_token_function_that_shows_what_it_holds_in_its_repr(self, token: Any) -> None:
        # The premise: the function itself prints the secret.
        assert "s3cr3t" in repr(token)

        assert "s3cr3t" not in repr(self.connection(token))

    def test_for_the_settings_that_hold_the_connection_of_a_reporter(self) -> None:
        settings = check_options(
            "mlflow_reporter",
            host=HOST,
            token="s3cr3t",
            experiment_id="7",
            experiment_name=None,
            run_name=None,
            request_timeout_ms=None,
            transport=noop,
        )

        assert "s3cr3t" not in repr(settings)
        assert "experiment_id='7'" in repr(settings)
