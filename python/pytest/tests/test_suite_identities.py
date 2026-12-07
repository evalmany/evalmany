"""The shared suite identity contract, through pytest collection and both eval forms."""

from __future__ import annotations

import itertools
import json
from typing import Any

import pytest

from python.core.tests.support import read_spec
from python.pytest.tests.support import run_module

FIXTURE = read_spec("fixtures/suite-identities.json")
ROWS = FIXTURE["cases"]
FORMS = list(itertools.product(("definition", "test"), repeat=2))


def source(
    form: str,
    variable: str,
    identity: dict[str, Any],
    *,
    reporters: str = "[]",
    labels_expression: str | None = None,
) -> str:
    name = repr(identity["name"])
    labels = repr(identity.get("labels", {})) if labels_expression is None else labels_expression
    if form == "definition":
        return (
            f"test_{variable} = eval_suite(define(case('a'), name={name}), "
            f"reporters={reporters}, labels={labels})\n"
        )
    return (
        f"@describe_eval({name}, task=task, reporters={reporters}, labels={labels})\n"
        f"class Test{variable}:\n"
        "    def test_a(self, run):\n"
        "        assert run('ok') == 'ok'\n"
    )


@pytest.mark.parametrize("forms", FORMS)
@pytest.mark.parametrize("row", ROWS, ids=[row["title"] for row in ROWS])
def test_suite_identities_fixture(
    pytester: pytest.Pytester, row: dict[str, Any], forms: tuple[str, str]
) -> None:
    result = run_module(
        pytester,
        "from trialkit.pytest import describe_eval\n"
        + source(forms[0], "First", row["base"])
        + source(forms[1], "Second", row["head"]),
        "--collect-only",
        "-q",
    )
    if row["duplicate"]:
        assert result.ret == pytest.ExitCode.USAGE_ERROR
        text = result.stdout.str() + result.stderr.str()
        assert f'eval "{row["head"]["name"]}" has two suites with the same labels' in text
        for key, value in row["head"].get("labels", {}).items():
            assert json.dumps(key) in text
            assert json.dumps(value) in text
    else:
        assert result.ret == pytest.ExitCode.OK
        assert "2 tests collected" in result.stdout.str()


@pytest.mark.parametrize("forms", FORMS)
def test_reused_labels_record_the_revision_at_declaration(
    pytester: pytest.Pytester, forms: tuple[str, str]
) -> None:
    row = FIXTURE["reusedLabels"]
    result = run_module(
        pytester,
        """
import json
from collections import UserDict
from pathlib import Path
from trialkit.pytest import describe_eval

class RecordLabels:
    def on_event(self, event):
        if event["type"] == "RunStarted":
            with Path("labels.jsonl").open("a") as stream:
                print(json.dumps(event["labels"]), file=stream)

record = RecordLabels()
"""
        + f"labels = UserDict({row['base']!r})\n"
        + source(forms[0], "First", row, reporters="[record]", labels_expression="labels")
        + f"labels.update({row['head']!r})\n"
        + source(forms[1], "Second", row, reporters="[record]", labels_expression="labels"),
    )
    result.assert_outcomes(passed=2)
    recorded = (pytester.path / "labels.jsonl").read_text().splitlines()
    # Each suite records the labels it had at declaration; pytest may run the two suites in
    # either order, so compare the recorded set, not the sequence.
    recorded_labels = sorted(json.dumps(json.loads(line), sort_keys=True) for line in recorded)
    expected_labels = sorted(
        json.dumps(labels, sort_keys=True) for labels in (row["base"], row["head"])
    )
    assert recorded_labels == expected_labels


def test_labels_do_not_accept_a_list_of_pairs(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        test_invalid = eval_suite(define(case("a")), labels=[("revision", "A")], reporters=[])
        """,
        "--collect-only",
    )
    assert result.ret == pytest.ExitCode.INTERRUPTED
    result.stdout.fnmatch_lines(["*labels must be a dict of strings*"])


def test_display_names_and_configs_do_not_hide_duplicates(pytester: pytest.Pytester) -> None:
    result = run_module(
        pytester,
        """
        test_first = eval_suite(define(case('a'), name='shared'), name='first display',
                                labels={'model': 'm1'}, config={'n': 1}, reporters=[])
        test_second = eval_suite(define(case('b'), name='shared'), name='second display',
                                 labels={'model': 'm1'}, config={'n': 2}, reporters=[])
        """,
        "-q",
    )
    assert result.ret == pytest.ExitCode.USAGE_ERROR
    assert 'eval "shared" has two suites with the same labels {"model":"m1"}' in result.stderr.str()


def test_separate_test_files_may_reuse_an_eval_identity(pytester: pytest.Pytester) -> None:
    pytester.makepyfile(
        test_other="""
        from trialkit.core import Dataset, EvalCase, EvalDefinition, scorer, ScoreValue
        from trialkit.pytest import eval_suite
        @scorer(name="exact", version="1")
        def exact(case, output, ctx):
            return ScoreValue(1, True)
        definition = EvalDefinition(
            name="shared",
            dataset=Dataset(cases=[EvalCase(id="a", input="ok")]),
            task=lambda value: value,
            scorers=[exact],
        )
        test_other = eval_suite(definition, reporters=[])
        """
    )
    result = run_module(
        pytester,
        "test_first = eval_suite(define(case('a'), name='shared'), reporters=[])",
        "-q",
    )
    result.assert_outcomes(passed=2)


def test_direct_node_id_does_not_hide_an_equal_definition_declaration(
    pytester: pytest.Pytester,
) -> None:
    identical: dict[str, Any] = {"name": "same", "labels": {"model": "m1"}}
    result = run_module(
        pytester,
        "from pathlib import Path\n"
        "def task(text):\n"
        "    Path('task-called').touch()\n"
        "    return text\n"
        + source("definition", "First", identical)
        + source("definition", "Second", identical),
        "test_demo.py::test_First[a]",
    )
    assert result.ret == pytest.ExitCode.USAGE_ERROR
    assert 'eval "same" has two suites with the same labels' in result.stderr.str()
    assert not (pytester.path / "task-called").exists()


@pytest.mark.parametrize("form", ["definition", "test"])
@pytest.mark.parametrize("outcome", ["fail", "error"])
def test_filtered_set_check_still_fails_the_session(
    pytester: pytest.Pytester, form: str, outcome: str
) -> None:
    check = f"""
class Floor:
    name = "quality floor"
    def evaluate(self, results):
        if {outcome!r} == "error":
            raise ConnectionError("unavailable")
        return ScoreValue(0, False, "below threshold")
"""
    declaration = (
        "test_eval = eval_suite(define(case('case_a'), checks=[Floor()]), reporters=[])\n"
        if form == "definition"
        else """
from trialkit.pytest import describe_eval
@describe_eval("floor", task=task, checks=[Floor()], reporters=[])
class TestFloor:
    def test_case_a(self, run):
        assert run("ok") == "ok"
"""
    )
    result = run_module(pytester, check + declaration, "-k", "case_a", "-q")
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    assert f"quality floor: {outcome}" in result.stdout.str() + result.stderr.str()
