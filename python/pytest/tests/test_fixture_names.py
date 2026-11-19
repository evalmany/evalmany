"""The plugin fixtures are `eval_run` and `eval_score`: a fixture of the user named `run` or `score`
is another fixture, and it does not replace them.
"""

from __future__ import annotations

import pytest

MODULE = """
import pytest

from trialkit.core import ScoreValue, scorer
from trialkit.pytest import describe_eval

pytestmark = describe_eval("names", task=lambda text: text, reporters=[])


@scorer(name="exact", version="1")
def exact(case, output, ctx):
    return ScoreValue(1.0, output == case.expected)


@pytest.fixture
def run():
    return "the fixture of the user"


@pytest.fixture
def score():
    return "the fixture of the user"


def test_names(run, score, eval_run, eval_score):
    assert (run, score) == ("the fixture of the user", "the fixture of the user")
    assert eval_run("x") == "x"
    assert eval_score(exact, "x", "x").passed
"""


def test_fixtures_of_the_user_named_run_and_score_do_not_replace_the_fixtures_of_the_plugin(
    pytester: pytest.Pytester,
) -> None:
    pytester.makepyfile(test_demo=MODULE)

    pytester.runpytest().assert_outcomes(passed=1)
