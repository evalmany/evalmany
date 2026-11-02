"""The `config` option of `eval_suite` and `describe_eval`: the run records it, with its hash.

Each test runs one eval in both forms, as `test_recording.py` does: the definition form
(`eval_suite`) and the test form (`describe_eval`).
"""

from __future__ import annotations

import pytest

from python.pytest.tests.support import read_run, read_runs, run_module
from trialkit.core.util import canonical_json, sha256_hex

CONFIG = {"model": "openai:gpt-5", "effort": "low", "tools": [{"name": "search"}]}
CONFIG_HASH = "sha256:" + sha256_hex(canonical_json(CONFIG))

# `{options}` is what the test adds to the call that declares the eval.
DEFINITION_FORM = """
    definition = define(case("a"), case("b"))
    test_demo = eval_suite(definition, reporters=[RECORD]{options})
"""
TEST_FORM = """
    from trialkit.pytest import describe_eval

    pytestmark = describe_eval("demo", task=task, reporters=[RECORD]{options})

    def test_a(run):
        assert run("ok") == "ok"

    def test_b(run):
        assert run("ok") == "ok"
"""
FORMS = pytest.mark.parametrize(
    "form", [DEFINITION_FORM, TEST_FORM], ids=["definition form", "test form"]
)


@FORMS
def test_the_run_records_the_config_and_the_hash_of_its_canonical_json(
    pytester: pytest.Pytester, form: str
) -> None:
    result = run_module(pytester, form.format(options=f", config={CONFIG!r}"))

    assert result.ret == pytest.ExitCode.OK
    started = read_run(pytester).started
    assert started["config"] == CONFIG
    assert started["configHash"] == CONFIG_HASH


@FORMS
@pytest.mark.parametrize("option", ["", ", config=None"], ids=["omitted", "None"])
def test_a_run_without_a_config_has_neither_field(
    pytester: pytest.Pytester, form: str, option: str
) -> None:
    result = run_module(pytester, form.format(options=option))

    assert result.ret == pytest.ExitCode.OK
    started = read_run(pytester).started
    assert "config" not in started
    assert "configHash" not in started


@pytest.mark.parametrize(
    ("form", "declaration"),
    [(DEFINITION_FORM, "*test_demo = eval_suite*"), (TEST_FORM, "*pytestmark = describe_eval*")],
    ids=["definition form", "test form"],
)
@pytest.mark.parametrize(
    ("config", "message"),
    [
        ('"model=gpt-5"', 'E*TypeError: config must be a JSON object, got "model=gpt-5"'),
        (
            '{"temperature": float("nan")}',
            "E*TypeError: config must be JSON: NaN is not valid JSON",
        ),
        ('{"prompt": "cut \\ud83d"}', "E*TypeError: config must be JSON: a string has a lone*"),
    ],
    ids=["not an object", "a number that JSON cannot write", "a lone surrogate"],
)
def test_a_wrong_config_fails_the_test_module_with_the_line_of_the_declaration(
    pytester: pytest.Pytester, form: str, declaration: str, config: str, message: str
) -> None:
    result = run_module(pytester, form.format(options=f", config={config}"), "-q")

    result.assert_outcomes(errors=1)
    result.stdout.fnmatch_lines([declaration, message])
    for library in ("*adapter.py*", "*validate.py*", "*hashing.py*"):
        result.stdout.no_fnmatch_line(library)


def test_suites_of_one_module_with_other_configs_record_other_hashes(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        first = define(case("a"), name="first")
        second = define(case("a"), name="second")
        test_first = eval_suite(first, reporters=[RECORD], config={"model": "m1"})
        test_second = eval_suite(second, reporters=[RECORD], config={"model": "m2"})
        """,
    )

    assert result.ret == pytest.ExitCode.OK
    first, second = (run.started for run in read_runs(pytester))
    assert (first["evalName"], first["config"]) == ("first", {"model": "m1"})
    assert (second["evalName"], second["config"]) == ("second", {"model": "m2"})
    assert first["configHash"] != second["configHash"]


def test_classes_of_the_test_form_with_other_configs_record_other_hashes(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from trialkit.pytest import describe_eval

        @describe_eval("first", task=task, reporters=[RECORD], config={"model": "m1"})
        class TestFirst:
            def test_a(self, run):
                assert run("ok") == "ok"

        @describe_eval("second", task=task, reporters=[RECORD], config={"model": "m2"})
        class TestSecond:
            def test_a(self, run):
                assert run("ok") == "ok"
        """,
    )

    assert result.ret == pytest.ExitCode.OK
    first, second = (run.started for run in read_runs(pytester))
    assert (first["evalName"], first["config"]) == ("first", {"model": "m1"})
    assert (second["evalName"], second["config"]) == ("second", {"model": "m2"})
    assert first["configHash"] != second["configHash"]
