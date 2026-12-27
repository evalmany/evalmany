"""A scorer's name and version are read once, when core validates it."""

from __future__ import annotations

from typing import Any

from evalmany.core import Dataset, EvalCase, EvalDefinition, ScoreValue, TrialContext, run_eval
from evalmany.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings
from python.core.tests.support import MemoryReporter, asynctest

PASS = ScoreValue(1, passed=True)
DATASET = Dataset(cases=[EvalCase("a", "x")])


class Renaming:
    """A scorer that changes its own identity when it scores."""

    def __init__(self, name: str, version: str, becomes: tuple[str, str]) -> None:
        self.name = name
        self.version = version
        self._becomes = becomes

    def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        self.name, self.version = self._becomes
        return PASS


class Drifting:
    """A scorer whose name and version are different on every read after the first ones."""

    def __init__(self) -> None:
        self.reads = 0

    @property
    def name(self) -> str:
        self.reads += 1
        return "first" if self.reads == 1 else "assert"

    @property
    def version(self) -> str:
        self.reads += 1
        return "1" if self.reads == 2 else ""

    def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        return PASS


def identities(trial: Any) -> list[tuple[str, str]]:
    return [(score.name, score.version) for score in trial.scores]


@asynctest
async def test_the_definition_form_records_the_identity_that_the_run_validated() -> None:
    result = await run_eval(
        EvalDefinition(
            name="identity",
            dataset=DATASET,
            task=lambda value: value,
            scorers=[Renaming("valid", "1", ("", ""))],
        )
    )

    assert result.summary.ok
    assert identities(result.cases[0].trials[0]) == [("valid", "1")]


@asynctest
async def test_the_run_calls_the_score_that_it_validated_when_the_scorer_replaces_it() -> None:
    calls = 0

    class Swapping:
        name = "swapped"
        version = "1"

        def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
            nonlocal calls
            calls += 1
            self.score = lambda *_: ScoreValue(0, passed=False)  # type: ignore[method-assign]
            return PASS

    result = await run_eval(
        EvalDefinition(
            name="identity",
            dataset=DATASET,
            task=lambda value: value,
            scorers=[Swapping()],
            trials=2,
        )
    )

    assert calls == 2
    assert result.summary.ok


@asynctest
async def test_two_scorers_stay_apart_when_one_takes_the_name_of_the_other() -> None:
    result = await run_eval(
        EvalDefinition(
            name="identity",
            dataset=DATASET,
            task=lambda value: value,
            scorers=[
                Renaming("alpha", "1", ("check", "1")),
                Renaming("check", "1", ("check", "1")),
            ],
        )
    )

    assert [name for name, _ in identities(result.cases[0].trials[0])] == ["alpha", "check"]


@asynctest
async def test_the_test_form_records_the_identity_that_score_accepted() -> None:
    reporter = MemoryReporter()
    suite = create_eval_suite(
        eval_settings("identity", task=lambda value: value),
        [("a", CaseMarks())],
        reporters=[reporter],
    )

    async def body(test: EvalTestContext) -> None:
        output = await test.run("x")
        await test.score(Drifting(), output)
        await test.score(Renaming("second", "1", ("first", "1")), output)

    await suite.cases[0].run(body)
    await suite.close()

    completed = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert [(score["name"], score["version"]) for score in completed["scores"]] == [
        ("first", "1"),
        ("second", "1"),
        ("assert", "1"),
    ]
