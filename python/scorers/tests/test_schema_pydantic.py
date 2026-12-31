"""`schema` with a Pydantic v2 model class or `TypeAdapter`, read by shape and without an import.

The tests use real Pydantic, a development dependency only. `evalmany.scorers` never imports it.
"""

from __future__ import annotations

import gc
import json
import subprocess
import sys
import warnings
from typing import Any

import pytest
from pydantic import BaseModel, TypeAdapter, field_validator

from evalmany.core import EvalCase, InfrastructureError
from evalmany.core._errors import is_misuse
from evalmany.scorers import schema
from python.scorers.tests.support import context, score_case

CASE: EvalCase[Any, Any] = EvalCase("c", "q")


class Person(BaseModel):
    name: str
    age: int
    tags: list[str] = []


def verdict(scorer: Any, output: Any) -> Any:
    return score_case(scorer, CASE, output, context())


def test_a_model_class_passes_a_valid_output() -> None:
    result = verdict(schema(schema=Person), {"name": "Ada", "age": 36})

    assert (result.value, result.passed) == (1, True)
    assert result.reason == "expected output to match the schema; it does"


def test_a_model_class_reads_an_object_with_the_validator_of_the_model() -> None:
    assert verdict(schema(schema=Person), Person(name="Ada", age=36)).passed
    assert verdict(schema(schema=Person), {"name": "Ada", "age": "36"}).passed  # lax mode coerces


def test_a_validation_error_fails_with_a_path_and_a_message_for_each_error() -> None:
    result = verdict(schema(schema=Person), {"name": 1, "age": "old", "tags": ["a", 2]})

    assert (result.value, result.passed) == (0, False)
    assert result.reason == (
        "expected output to match the schema; 3 issues: "
        "name: Input should be a valid string; "
        "age: Input should be a valid integer, unable to parse string as an integer; "
        "tags.1: Input should be a valid string"
    )


def test_a_bad_pydantic_issue_location_is_misuse() -> None:
    class ValidationError(Exception):
        def errors(self) -> list[dict[str, Any]]:
            return [{"msg": "Invalid output", "loc": None}]

    class Adapter:
        def validate_python(self, value: Any) -> Any:
            raise ValidationError

    with pytest.raises(TypeError, match=r"validator returned invalid issues\[0\]\.path") as caught:
        verdict(schema(schema=Adapter()), None)
    assert is_misuse(caught.value)


def test_a_missing_field_has_the_path_of_the_field() -> None:
    result = verdict(schema(schema=Person), {"age": 3})

    assert not result.passed
    assert result.reason == "expected output to match the schema; 1 issue: name: Field required"


def test_a_validation_error_of_the_whole_value_has_no_path() -> None:
    result = verdict(schema(schema=Person), "not an object")

    assert not result.passed
    assert result.reason is not None
    assert result.reason.startswith("expected output to match the schema; 1 issue: Input should")


def test_the_reason_shows_five_issues_and_counts_the_rest() -> None:
    result = verdict(schema(schema=TypeAdapter(list[int])), ["x"] * 7)

    assert not result.passed
    assert result.reason is not None
    assert result.reason.startswith("expected output to match the schema; 7 issues: 0: Input")
    assert result.reason.endswith("; and 2 more")
    assert result.reason.count("Input should be") == 5


def test_a_type_adapter_validates_in_the_same_way() -> None:
    adapter = TypeAdapter(dict[str, int])

    assert verdict(schema(schema=adapter), {"a": 1}).passed
    failed = verdict(schema(schema=adapter), {"a": "x"})
    assert not failed.passed
    assert failed.reason is not None
    assert failed.reason.startswith("expected output to match the schema; 1 issue: a: Input")


def test_an_output_picker_turns_json_text_into_the_value() -> None:
    scorer = schema(schema=Person, output=json.loads)

    assert verdict(scorer, '{"name": "Ada", "age": 36}').passed
    assert not verdict(scorer, '{"name": "Ada"}').passed


def test_an_error_that_is_no_validation_error_follows_the_rule_of_every_validator() -> None:
    class Strict(BaseModel):
        value: int

        @field_validator("value")
        @classmethod
        def refuse(cls, value: int) -> int:
            raise RuntimeError("model broke")

    with pytest.raises(RuntimeError, match="model broke"):
        verdict(schema(schema=Strict), {"value": 1})


def test_an_infrastructure_error_of_a_validator_is_not_a_failed_score() -> None:
    class Remote(BaseModel):
        value: int

        @field_validator("value")
        @classmethod
        def fetch(cls, value: int) -> int:
            raise InfrastructureError("registry down")

    with pytest.raises(InfrastructureError, match="registry down"):
        verdict(schema(schema=Remote), {"value": 1})


def test_a_scorer_of_pydantic_does_not_need_the_import_in_the_library() -> None:
    code = (
        "import sys\n"
        "import evalmany.scorers\n"
        "assert 'pydantic' not in sys.modules, 'evalmany.scorers imported pydantic'\n"
    )

    subprocess.run([sys.executable, "-c", code], check=True, capture_output=True)


def test_an_object_with_neither_method_nor_call_is_refused_when_the_scorer_is_made() -> None:
    with pytest.raises(TypeError, match=r"schema must be a validator callable"):
        schema(schema=object())  # type: ignore[arg-type]


def test_a_callable_object_with_a_model_validate_attribute_keeps_its_own_validation() -> None:
    class Legacy:
        def __call__(self, value: Any) -> dict[str, Any]:
            return {"issues": [{"message": "invalid"}]}

        def model_validate(self, value: Any) -> dict[str, Any]:
            return {"issues": [{"message": "invalid"}]}

    result = verdict(schema(schema=Legacy()), "anything")

    assert (result.value, result.passed) == (0, False)
    assert result.reason == "expected output to match the schema; 1 issue: invalid"


def test_a_class_with_validate_python_is_called_as_a_validator() -> None:
    class Legacy:
        validate_python = None

        def __new__(cls, value: Any) -> dict[str, Any]:  # type: ignore[misc]
            return {"issues": [{"message": "invalid"}]}

    assert not verdict(schema(schema=Legacy), "anything").passed


@pytest.mark.parametrize("method", ["model_validate", "validate_python"])
def test_an_awaitable_from_the_pydantic_method_is_misuse_and_is_closed(method: str) -> None:
    class Asynchronous:
        async def validate_python(self, value: Any) -> Any:
            raise ValueError("never runs to the end")

    class AsynchronousModel:
        @classmethod
        async def model_validate(cls, value: Any) -> Any:
            raise ValueError("never runs to the end")

    source = AsynchronousModel if method == "model_validate" else Asynchronous()
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        with pytest.raises(TypeError, match=rf"schema: {method} returned an awaitable") as refused:
            verdict(schema(schema=source), "invalid")
        gc.collect()

    assert is_misuse(refused.value)
    assert [str(item.message) for item in caught if "never awaited" in str(item.message)] == []


def test_a_model_instance_is_no_validator() -> None:
    with pytest.raises(TypeError, match="schema must be a validator callable"):
        schema(schema=Person(name="Ada", age=36))


def test_the_version_changed_with_the_detection_rule() -> None:
    assert schema(schema=Person).version == "1"
