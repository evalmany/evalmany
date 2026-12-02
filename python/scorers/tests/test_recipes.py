"""Each test runs a snippet of the "Whole-string and JSON checks" section of the package README.

Change a snippet there and here together.
"""

from __future__ import annotations

import asyncio
import json
import re
from typing import Any

from trialkit.core import Dataset, EvalCase, EvalDefinition, Scorer, run_eval
from trialkit.scorers import exact, regex, schema


def passes(scorer: Scorer[Any, Any, Any], output: Any, expected: Any = None) -> bool:
    """Run a scorer through core on one case; the task returns the output."""
    definition = EvalDefinition(
        name="recipe",
        dataset=Dataset(cases=[EvalCase("c", "q", expected)]),
        task=lambda _: output,
        scorers=[scorer],
    )
    result = asyncio.run(run_eval(definition))
    return result.cases[0].outcome == "pass"


def test_exact_trim_ignores_whitespace_around_a_string_and_nothing_else() -> None:
    scorer = exact(trim=True)
    assert passes(scorer, "  billing\n", "billing")
    assert passes(scorer, "billing", " billing ")
    assert not passes(scorer, "Billing", "billing")
    assert not passes(scorer, "bill ing", "billing")
    assert not passes(scorer, "billing now", "billing")


WHOLE = regex(pattern=re.compile(r"\A(?:[A-Z]{3}-[0-9]{4})\Z"))


def test_whole_string_pattern_accepts_the_whole_string_and_rejects_text_around_it() -> None:
    assert passes(WHOLE, "ABC-1234")
    assert not passes(WHOLE, "ref ABC-1234")
    assert not passes(WHOLE, "ABC-1234 done")
    assert not passes(WHOLE, "ABC-12345")


def test_whole_string_pattern_rejects_digits_that_are_not_ascii() -> None:
    # The TypeScript check `\d` matches 0-9 only. A `str` pattern needs `[0-9]` for the same check.
    arabic_indic = "ABC-\u0661\u0662\u0663\u0664"
    assert not passes(WHOLE, arabic_indic)
    assert passes(regex(pattern=re.compile(r"\A(?:[A-Z]{3}-\d{4})\Z")), arabic_indic)
    assert not passes(regex(pattern=re.compile(r"\A(?:[A-Z]{3}-\d{4})\Z", re.ASCII)), arabic_indic)


def test_whole_string_pattern_rejects_a_final_newline_that_dollar_accepts() -> None:
    assert not passes(WHOLE, "ABC-1234\n")
    dollar = regex(pattern=re.compile(r"^(?:[A-Z]{3}-[0-9]{4})$"))
    assert passes(dollar, "ABC-1234\n")


def test_whole_string_pattern_rejects_a_match_on_one_line_of_several() -> None:
    text = "first line\nABC-1234\nlast line"
    assert not passes(WHOLE, text)
    # With re.MULTILINE, ^ and $ match at each line, and the same text passes.
    per_line = regex(pattern=re.compile(r"^(?:[A-Z]{3}-[0-9]{4})$", re.MULTILINE))
    assert passes(per_line, text)
    # \A and \Z match only at the ends of the string, so the flag changes nothing for them.
    anchored = regex(pattern=re.compile(r"\A(?:[A-Z]{3}-[0-9]{4})\Z", re.MULTILINE))
    assert not passes(anchored, text)
    assert passes(anchored, "ABC-1234")


def test_whole_string_pattern_with_an_output_picker_that_trims() -> None:
    trimmed = regex(
        pattern=re.compile(r"\A(?:[A-Z]{3}-[0-9]{4})\Z"), output=lambda text: text.strip()
    )
    assert passes(trimmed, " ABC-1234\n")
    assert not passes(trimmed, " ABC-1234 x\n")


def test_whole_string_pattern_wraps_an_alternation_so_the_anchors_cover_every_branch() -> None:
    either = regex(pattern=re.compile(r"\A(?:yes|no)\Z"))
    assert passes(either, "yes")
    assert passes(either, "no")
    assert not passes(either, "yes please")
    assert not passes(either, "say no")
    # Without the group, \Ayes|no\Z matches "yes please" and "say no".
    bare = regex(pattern=re.compile(r"\Ayes|no\Z"))
    assert passes(bare, "yes please")


def validate_person(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and isinstance(value.get("name"), str):
        return {"value": value}
    return {"issues": [{"message": "expected an object with a string name"}]}


JSON_PERSON = schema(schema=validate_person, output=json.loads)

JSON_INPUTS = {
    "valid": '{"name": "Ada"}',
    "wrong-shape": '{"name": 7}',
    "invalid-json": '{"name": ',
    "not-json": 'Sure! {"name": "Ada"}',
}


def run_json() -> Any:
    definition = EvalDefinition(
        name="json-recipe",
        dataset=Dataset(cases=[EvalCase(id, text) for id, text in JSON_INPUTS.items()]),
        task=lambda text: text,
        scorers=[JSON_PERSON],
    )
    return asyncio.run(run_eval(definition))


def test_json_correctness_passes_valid_json_of_the_right_shape_and_fails_the_rest() -> None:
    result = run_json()
    assert [(case.case_id, case.outcome) for case in result.cases] == [
        ("valid", "pass"),
        ("wrong-shape", "fail"),
        ("invalid-json", "fail"),
        ("not-json", "fail"),
    ]


def test_json_correctness_scores_a_parse_error_as_a_fail_with_the_parse_message() -> None:
    invalid = next(case for case in run_json().cases if case.case_id == "invalid-json")
    assert (invalid.outcome, invalid.failures, invalid.errors) == ("fail", 1, 0)
    try:
        json.loads(JSON_INPUTS["invalid-json"])
    except json.JSONDecodeError as error:
        parse_message = str(error)
    score = invalid.trials[0].scores[0]
    assert (score.name, score.version, score.value, score.passed) == ("schema", "4", 0, False)
    assert score.reason == parse_message


def test_json_correctness_reports_a_shape_problem_with_the_validator_issue() -> None:
    wrong = next(case for case in run_json().cases if case.case_id == "wrong-shape")
    assert "expected an object with a string name" in wrong.trials[0].scores[0].reason
