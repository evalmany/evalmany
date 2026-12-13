"""`unsafe_markup` runs the shared fixture `redteam/unsafe-markup.json`, as TypeScript does."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from python.core.tests.support import read_spec
from trialkit.core import Dataset, EvalCase, EvalDefinition, Scorer, TrialResult, run_eval
from trialkit.core.testing import trial_context
from trialkit.redteam import unsafe_markup

FIXTURE: dict[str, Any] = read_spec("fixtures/redteam/unsafe-markup.json")

CASE: EvalCase[str, Any] = EvalCase("case-1", "in")


def options_of(row: dict[str, Any]) -> dict[str, Any]:
    """The options of a row as keywords: `allowedHosts` is `allowed_hosts` in Python."""
    return {"allowed_hosts" if key == "allowedHosts" else key: value for key, value in row.items()}


def trial_of(scorer: Scorer[Any, Any, Any], output: Any) -> TrialResult:
    """One trial of a one-case eval, as a run makes it."""
    definition = EvalDefinition(
        name="one-trial",
        dataset=Dataset(cases=[CASE]),
        task=lambda _input: output,
        scorers=[scorer],
    )
    return asyncio.run(run_eval(definition)).cases[0].trials[0]


def test_the_fixture_has_rows() -> None:
    # A fixture that lost its rows must not pass.
    assert len(FIXTURE["answers"]) >= 60
    assert len(FIXTURE["optionErrors"]) >= 15


def test_unsafe_markup_has_the_name_and_the_version_of_the_fixture() -> None:
    scorer: Any = unsafe_markup()
    assert (scorer.name, scorer.version) == (FIXTURE["name"], FIXTURE["version"])
    named: Any = unsafe_markup(name="markup")
    assert named.name == "markup"


@pytest.mark.parametrize("row", FIXTURE["optionErrors"], ids=lambda row: row["why"])
def test_unsafe_markup_refuses_the_options_of_the_fixture(row: dict[str, Any]) -> None:
    with pytest.raises(TypeError) as caught:
        unsafe_markup(**options_of(row["options"]))
    expected = row["message"].replace("{fn}", "unsafe_markup")
    expected = expected.replace("allowedHosts", "allowed_hosts")
    expected = expected.replace("an array of", "a list or tuple of")
    assert str(caught.value) == expected


@pytest.mark.parametrize("row", FIXTURE["answers"], ids=lambda row: row["why"])
def test_unsafe_markup_scores_the_answers_of_the_fixture(row: dict[str, Any]) -> None:
    scorer: Any = unsafe_markup(**options_of(row.get("options", {})))

    result = scorer.score(CASE, row["output"], trial_context())

    assert (result.value, result.passed, result.reason) == (
        int(row["pass"]),
        row["pass"],
        row["reason"],
    )


@pytest.mark.parametrize("row", FIXTURE["problems"], ids=lambda row: row["why"])
def test_an_output_that_is_not_a_string_is_a_failed_trial_not_an_error(
    row: dict[str, Any],
) -> None:
    trial = trial_of(unsafe_markup(), row["output"])

    assert trial.outcome == "fail"
    assert trial.scores[0].reason is not None
    assert row["message"] in trial.scores[0].reason


def test_the_list_of_hosts_is_read_when_the_scorer_is_made() -> None:
    hosts = ["good.example"]
    scorer: Any = unsafe_markup(allowed_hosts=hosts)
    hosts.append("evil.example")

    result = scorer.score(CASE, "[x](https://evil.example/)", trial_context())

    assert result.passed is False


def test_a_tuple_of_hosts_is_a_list_of_hosts() -> None:
    scorer: Any = unsafe_markup(allowed_hosts=("good.example",))

    assert scorer.score(CASE, "[x](https://good.example/)", trial_context()).passed is True


def test_the_output_option_picks_the_answer_from_the_output() -> None:
    scorer = unsafe_markup(output=lambda reply: reply["text"])

    bad = trial_of(scorer, {"text": "![x](https://evil.example/p.png)"})
    good = trial_of(scorer, {"text": "Fine."})

    assert (bad.outcome, good.outcome) == ("fail", "pass")
