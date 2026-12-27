"""The options of a run: one list, and every entry point takes each of them.

Python cannot give one signature to several functions without hiding it from the editor, the type
checker and `help()`. So `start_run`, `run_eval`, `create_suite` and `eval_settings` each have a
keyword for each option, as do `describe_eval` and `eval_suite` of the pytest plugin
(`python/pytest/tests/test_options.py`). `RUN_OPTIONS` in `evalmany.core.validate` lists the options
once. The first tests compare each signature with it. The others run each option through each entry
point: a call that forgets to pass an option on leaves the run with its default, and nothing else
fails.
"""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import inspect
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    SetCheck,
    TrialContext,
    rate,
    run_eval,
)
from evalmany.core._validate import RUN_OPTIONS, RunOptions, resolve_options
from evalmany.core.adapter import (
    Body,
    CaseMarks,
    EvalTestContext,
    create_eval_suite,
    create_suite,
    eval_settings,
    start_run,
)
from python.core.tests.support import MemoryReporter, asynctest, equals, keyword_defaults

# The keywords of each entry point that are not options of a run.
OTHER_KEYWORDS: dict[Callable[..., Any], set[str]] = {
    start_run: set(),
    run_eval: {"concurrency"},
    create_suite: {"name", "concurrency"},
    eval_settings: {
        "task",
        "trials",
        "verdict",
        "early_stop",
        "error_retries",
        "checks",
        "assertion_errors",
        "exit_errors",
    },
}
NAMES = [function.__name__ for function in OTHER_KEYWORDS]
MISSING = object()


@pytest.mark.parametrize("function", OTHER_KEYWORDS, ids=NAMES)
def test_an_entry_point_takes_each_option_of_the_list_with_its_default(
    function: Callable[..., Any],
) -> None:
    keywords = keyword_defaults(function)

    assert {name: keywords.get(name, MISSING) for name in RUN_OPTIONS} == dict(RUN_OPTIONS)


@pytest.mark.parametrize("function", OTHER_KEYWORDS, ids=NAMES)
def test_an_entry_point_takes_no_keyword_that_the_list_and_its_own_keywords_do_not_name(
    function: Callable[..., Any],
) -> None:
    assert set(keyword_defaults(function)) == set(RUN_OPTIONS) | OTHER_KEYWORDS[function]


def test_resolve_options_and_the_resolved_options_name_the_options_of_the_list() -> None:
    parameters = keyword_defaults(resolve_options)

    assert set(parameters) == set(RUN_OPTIONS)
    # No default: an entry point that forgets an option fails when it calls.
    assert set(parameters.values()) == {inspect.Parameter.empty}
    assert {field.name for field in dataclasses.fields(RunOptions)} == set(RUN_OPTIONS)


def test_the_default_of_each_option_in_the_list_gives_the_options_that_none_gives() -> None:
    assert resolve_options(**RUN_OPTIONS) == resolve_options(**dict.fromkeys(RUN_OPTIONS))


# --- each option reaches the run of each entry point ---------------------------------------------

CASES = ("a", "b")


@dataclass(frozen=True)
class Played:
    """The events that one run recorded."""

    events: list[dict[str, Any]]

    def case(self, case_id: str) -> dict[str, Any]:
        (event,) = [
            e for e in self.events if e["type"] == "CaseCompleted" and e["caseId"] == case_id
        ]
        return event

    def checks(self) -> list[dict[str, Any]]:
        return [e for e in self.events if e["type"] == "CheckCompleted"]


async def answer(case_id: str, ctx: TrialContext) -> str:
    return "right"


async def hang(case_id: str, ctx: TrialContext) -> str:
    await asyncio.Event().wait()
    return "never"


async def down(case_id: str, ctx: TrialContext) -> str:
    raise InfrastructureError("the service is down")


async def spend(case_id: str, ctx: TrialContext) -> str:
    ctx.add_usage(5, 0)
    return "right"


async def skip_the_second(case_id: str, ctx: TrialContext) -> str:
    if case_id == "b":
        ctx.skip("later")
    return "right"


@dataclass(frozen=True)
class Row:
    """An option of a run, and what it changes."""

    options: dict[str, Any]
    check: Callable[[Played], None]
    task: Callable[[str, TrialContext], Awaitable[str]] = answer
    checks: Sequence[SetCheck] = ()


def started(played: Played) -> None:
    assert played.events[0]["type"] == "RunStarted"


def started_with(field: str, value: object) -> Callable[[Played], None]:
    def check(played: Played) -> None:
        assert played.events[0]["type"] == "RunStarted"
        assert played.events[0][field] == value

    return check


def second_case(outcome: str, reason: str | None) -> Callable[[Played], None]:
    def check(played: Played) -> None:
        assert (played.case("b")["outcome"], played.case("b").get("reason")) == (outcome, reason)

    return check


def timed_out(played: Played) -> None:
    assert played.case("a")["reason"] == "TimeoutError: trial timed out after 20 ms"


def stopped_by_the_run_limit(played: Played) -> None:
    assert played.events[-1]["summary"]["stoppedBy"] == "runTimeout"


def check_failed(played: Played) -> None:
    assert [check["outcome"] for check in played.checks()] == ["fail"]


def hide_the_labels(record: dict[str, Any]) -> dict[str, Any]:
    return {**record, "labels": {"model": "hidden"}} if record["type"] == "RunStarted" else record


def kept_one_case(played: Played) -> None:
    (kept,) = played.events[0]["sample"]["ids"]
    assert played.events[0]["sample"]["total"] == len(CASES)
    assert [e["caseId"] for e in played.events if e["type"] == "CaseCompleted"] == [kept]


# The rows that time out wait for a real timer of 20 ms: the limit is what the row tests.
ROWS: dict[str, Row] = {
    "reporters": Row({}, started),
    "redact": Row(
        {"redact": hide_the_labels, "labels": {"model": "m"}},
        started_with("labels", {"model": "hidden"}),
    ),
    "trial_timeout_ms": Row({"trial_timeout_ms": 20}, timed_out, task=hang),
    "run_timeout_ms": Row({"run_timeout_ms": 20}, stopped_by_the_run_limit, task=hang),
    "max_errors": Row(
        {"max_errors": 1}, second_case("skip", "error limit of 1 reached"), task=down
    ),
    "labels": Row({"labels": {"model": "m"}}, started_with("labels", {"model": "m"})),
    "config": Row({"config": {"effort": "low"}}, started_with("config", {"effort": "low"})),
    "filter": Row({"filter": lambda case: case.id == "a"}, second_case("skip", "filtered out")),
    "sample": Row({"sample": {"cases": 1, "seed": "pr"}}, kept_one_case),
    "partial_checks": Row(
        {"partial_checks": "fail"},
        check_failed,
        task=skip_the_second,
        checks=[rate("pass rate").at_least(0.5)],
    ),
    "token_budget": Row(
        {"token_budget": 1}, second_case("skip", "token budget of 1 reached"), task=spend
    ),
}


def definition_of(row: Row) -> EvalDefinition[str, str, str]:
    return EvalDefinition(
        name="options",
        dataset=Dataset(cases=[EvalCase(case_id, case_id, "right") for case_id in CASES]),
        task=row.task,
        scorers=[equals],
        checks=row.checks,
    )


def body_of(case_id: str) -> Body:
    async def body(test: EvalTestContext) -> None:
        await test.run(case_id)

    return body


async def through_start_run(row: Row, reporter: MemoryReporter) -> None:
    definition = definition_of(row)
    run = await start_run(definition, reporters=[reporter], **row.options)
    for case in run.cases:
        await run.run_case(case)
    await run.finish()


async def through_run_eval(row: Row, reporter: MemoryReporter) -> None:
    await run_eval(definition_of(row), reporters=[reporter], **row.options)


async def through_create_suite(row: Row, reporter: MemoryReporter) -> None:
    suite = create_suite(definition_of(row), reporters=[reporter], **row.options)
    for test in suite.tests:
        with contextlib.suppress(Exception):
            await test.run()
    await suite.close()


async def through_the_test_form(row: Row, reporter: MemoryReporter) -> None:
    settings = eval_settings(
        "options", task=row.task, checks=row.checks, reporters=[reporter], **row.options
    )
    suite = create_eval_suite(settings, [(case_id, CaseMarks()) for case_id in CASES])
    for test in suite.cases:
        with contextlib.suppress(Exception):
            await test.run(body_of(test.name))
    if suite.checks is not None:
        with contextlib.suppress(Exception):
            await suite.checks.run()
    await suite.close()


ENTRY_POINTS: Mapping[str, Callable[[Row, MemoryReporter], Awaitable[None]]] = {
    "start_run": through_start_run,
    "run_eval": through_run_eval,
    "create_suite": through_create_suite,
    "eval_settings and create_eval_suite": through_the_test_form,
}


def test_there_is_a_row_for_each_option_of_the_list() -> None:
    assert set(ROWS) == set(RUN_OPTIONS)


@pytest.mark.parametrize("option", ROWS)
@pytest.mark.parametrize("entry_point", ENTRY_POINTS)
@asynctest
async def test_each_option_reaches_the_run_of_each_entry_point(
    entry_point: str, option: str
) -> None:
    reporter = MemoryReporter()

    await ENTRY_POINTS[entry_point](ROWS[option], reporter)

    ROWS[option].check(Played(reporter.events))
