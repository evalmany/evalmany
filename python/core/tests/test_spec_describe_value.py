"""Runs `spec/fixtures/describe-value.json`, which the TypeScript tests run as well.

A message shows a value with `describe_value`, so both languages must give the same text for it.
A value in the file is JSON, except for the tags that `revive` turns into values (`spec/README.md`).
"""

from __future__ import annotations

from python.core.tests.support import read_spec, revive
from trialkit.core.util import describe_value


def test_describe_value_gives_the_text_of_every_case_of_the_fixture() -> None:
    cases = read_spec("fixtures/describe-value.json")["cases"]

    # An empty list must not pass.
    assert len(cases) >= 20
    differences = [
        (case["why"], describe_value(revive(case["value"])), case["text"])
        for case in cases
        if describe_value(revive(case["value"])) != case["text"]
    ]
    assert differences == [], "each tuple is: the case, what Python gives, what the fixture says"
