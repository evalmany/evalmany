"""Tests of `ctx.attach` and of the JSON Lines record: one bad value must not cut a file short.

A value that JSON cannot write used to fail the reporter at the event, so the file ended before
`RunCompleted` and `summary.ok` stayed true. The task now gets the error where it calls `attach`.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import math
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import (
    Attachment,
    CaseResult,
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    jsonl_file,
    read_runs,
    run_eval,
)
from python.core.tests.support import (
    MemoryReporter,
    asynctest,
    events_of_the_task,
    made_by_the_task,
    named_scorer,
    nested,
    scripted_eval,
    single_case_eval,
)

RIGHT = "right"


@dataclass
class Reply:
    text: str


def a_cycle() -> list[Any]:
    cycle: list[Any] = []
    cycle.append(cycle)
    return cycle


BAD_VALUES: dict[str, Any] = {
    "a dataclass": Reply("hi"),
    "a datetime": datetime(2026, 11, 1, 10, 11, 12),
    "a Path": Path("results"),
    "a set": {1, 2},
    "bytes": b"ab",
    "a dict with a tuple key": {(1, 2): "a"},
    "a NaN": math.nan,
    "an infinity": math.inf,
    "a cycle": a_cycle(),
    "a Decimal": Decimal("1.5"),
    "an int that no double holds": 10**4300,
    "a value inside a list": [1, [2, {"deep": Reply("hi")}]],
}


def events_of(file: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in file.read_text("utf-8").splitlines()]


class TestAttachRefusesAValueThatJsonCannotWrite:
    @pytest.mark.parametrize("value", BAD_VALUES.values(), ids=BAD_VALUES.keys())
    @asynctest
    async def test_raises_a_type_error_where_the_task_calls_it(self, value: Any) -> None:
        raised: list[BaseException] = []

        async def task(_: str, ctx: TrialContext) -> str:
            try:
                ctx.attach("reply", value)
            except BaseException as error:
                raised.append(error)
                raise
            return RIGHT

        result = await run_eval(single_case_eval(task))

        (error,) = raised
        assert isinstance(error, TypeError)
        assert str(error).startswith('ctx.attach: the value of "reply" must be JSON: ')
        assert error.__traceback__ is not None
        assert error.__traceback__.tb_next is not None, "the call of the task is in the traceback"
        assert result.cases[0].outcome == "error"
        assert (result.cases[0].reason or "").startswith(
            'TypeError: ctx.attach: the value of "reply" must be JSON: '
        )

    @pytest.mark.parametrize("value", BAD_VALUES.values(), ids=BAD_VALUES.keys())
    @asynctest
    async def test_raises_in_a_plain_task_too_and_leaves_a_whole_file(
        self, value: Any, tmp_path: Path
    ) -> None:
        def task(_: str, ctx: TrialContext) -> str:
            ctx.attach("reply", value)
            return RIGHT

        result = await run_eval(single_case_eval(task), reporters=[jsonl_file(dir=tmp_path)])

        assert result.cases[0].outcome == "error"
        # The reporter never saw the value, so it did not fail, and the file has its last line.
        assert result.reporter_errors == ()
        (file,) = tmp_path.iterdir()
        events = events_of(file)
        assert events[-1]["type"] == "RunCompleted"
        assert events[-1]["summary"]["ok"] is False
        assert "AttachmentAdded" not in {event["type"] for event in events_of_the_task(events)}
        (found,) = read_runs([file])
        assert found.problems == []
        assert found.runs[0].complete is True

    @asynctest
    async def test_names_the_attachment_in_the_message(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.attach("raw response", Reply("hi"))
            return RIGHT

        result = await run_eval(single_case_eval(task))

        assert (result.cases[0].reason or "").startswith(
            'TypeError: ctx.attach: the value of "raw response" must be JSON: '
        )

    @asynctest
    async def test_a_task_that_returns_an_int_that_no_double_holds_leaves_a_whole_file(
        self, tmp_path: Path
    ) -> None:
        # `math.factorial(2000)` has 5736 digits, and `json.dumps` refuses to print more than 4300.
        async def task(n: int, ctx: TrialContext) -> int:
            return math.factorial(n)

        definition = EvalDefinition(
            name="big",
            dataset=Dataset(id="big", cases=[EvalCase(id="a", input=2000)]),
            task=task,
            scorers=[named_scorer("ok")],
        )

        result = await run_eval(definition, reporters=[jsonl_file(dir=tmp_path)])

        assert (result.cases[0].outcome, result.reporter_errors) == ("pass", ())
        (file,) = tmp_path.iterdir()
        events = events_of(file)
        assert events[-1]["type"] == "RunCompleted"
        run = next(e for e in events if e["type"] == "AttachmentAdded" and e["name"] == "run")
        # The output is not JSON, so the attachment has its text, as for any value that is not JSON.
        assert run["value"] == {"input": 2000, "output": "Infinity"}
        (found,) = read_runs([file])
        assert (found.problems, found.runs[0].complete) == ([], True)

    @asynctest
    async def test_a_scorer_whose_data_is_an_int_that_no_double_holds_ends_the_trial_in_error(
        self, tmp_path: Path
    ) -> None:
        class Big:
            name = "big"
            version = "1"

            def score(self, case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
                return ScoreValue(1.0, passed=True, data={"n": 10**5000})

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(
            single_case_eval(task, scorers=[Big()]), reporters=[jsonl_file(dir=tmp_path)]
        )

        assert result.cases[0].outcome == "error"
        assert "Infinity is not valid JSON" in (result.cases[0].reason or "")
        assert result.reporter_errors == ()
        (file,) = tmp_path.iterdir()
        assert events_of(file)[-1]["type"] == "RunCompleted"

    @asynctest
    async def test_lets_the_task_handle_the_error_and_record_the_converted_value(self) -> None:
        reply = Reply("hi")

        async def task(_: str, ctx: TrialContext) -> str:
            try:
                ctx.attach("reply", reply)
            except TypeError:
                ctx.attach("reply", asdict(reply))
            return RIGHT

        result = await run_eval(single_case_eval(task), reporters=[MemoryReporter()])

        trial = result.cases[0].trials[0]
        assert trial.outcome == "pass"
        assert made_by_the_task(trial.attachments) == (Attachment("reply", {"text": "hi"}),)

    @pytest.mark.parametrize("name", [5, None, b"reply"])
    @asynctest
    async def test_refuses_a_name_that_is_not_a_string(self, name: Any) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.attach(name, "value")
            return RIGHT

        result = await run_eval(single_case_eval(task))

        assert (result.cases[0].reason or "").startswith(
            "TypeError: ctx.attach: name must be a string"
        )

    @asynctest
    async def test_ignores_a_wrong_value_after_the_trial_ended(self) -> None:
        late = asyncio.Event()
        errors: list[BaseException] = []

        async def task(_: str, ctx: TrialContext) -> str:
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.Event().wait()  # A task that ignores the cancellation goes on.
            try:
                ctx.attach("late", Reply("hi"))
            except TypeError as error:
                errors.append(error)
            late.set()
            return RIGHT

        # A real 10 ms wait: the trial must time out before the task attaches.
        await run_eval(single_case_eval(task), trial_timeout_ms=10)
        # The 10 ms timer ended the trial. 120 s only waits for the task to record that.
        await asyncio.wait_for(late.wait(), timeout=120)

        assert errors == []


class TestAttachAcceptsEveryJsonValue:
    @asynctest
    async def test_records_each_kind_of_json_value_as_it_is(self, tmp_path: Path) -> None:
        values: dict[str, Any] = {
            "text": "café 日本 😀",
            "number": [0, -1, 2.5, 1e300, 10**30],
            "flags": {"true": True, "false": False, "nothing": None},
            "nested": {"list": [[], {}, [1, [2, [3]]]], "tuple": (1, "two")},
            "empty": "",
        }

        async def task(_: str, ctx: TrialContext) -> str:
            for name, value in values.items():
                ctx.attach(name, value)
            return RIGHT

        result = await run_eval(single_case_eval(task), reporters=[jsonl_file(dir=tmp_path)])

        assert result.reporter_errors == ()
        (file,) = tmp_path.iterdir()
        written = {
            e["name"]: e["value"]
            for e in events_of_the_task(events_of(file))
            if e["type"] == "AttachmentAdded"
        }
        # The file writes a number as ECMAScript does, so that TypeScript reads the same number:
        # `10**30` is not a double, and the file holds the double that it becomes.
        assert b"[0,-1,2.5,1e+300,1e+30]" in file.read_bytes()
        assert written == {
            **values,
            "number": [0, -1, 2.5, 1e300, 1e30],
            "nested": {"list": values["nested"]["list"], "tuple": [1, "two"]},
        }


class TestAnEventThatHasALoneSurrogate:
    """Half of an emoji, as a streaming client gives it when it cuts a reply in the middle."""

    CUT = "reply \ud83d"

    @asynctest
    async def test_writes_the_text_as_an_escape_and_ends_the_file_with_run_completed(
        self, tmp_path: Path
    ) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.attach("reply", self.CUT)
            raise ValueError(f"cannot parse {self.CUT}")

        result = await run_eval(
            single_case_eval(task),
            reporters=[jsonl_file(dir=tmp_path)],
            labels={"note": self.CUT},
        )

        assert result.reporter_errors == ()
        (file,) = tmp_path.iterdir()
        raw = file.read_bytes()
        raw.decode("utf-8")  # The bytes are valid UTF-8: the surrogate is an escape in the text.
        assert b"\\ud83d" in raw
        events = events_of(file)
        assert events[-1]["type"] == "RunCompleted"
        attachment = next(e for e in events_of_the_task(events) if e["type"] == "AttachmentAdded")
        assert attachment["value"] == self.CUT
        assert events[0]["labels"] == {"note": self.CUT}
        (found,) = read_runs([file])
        assert found.runs[0].complete is True

    @asynctest
    async def test_writes_the_reason_of_a_score_with_a_lone_surrogate(self, tmp_path: Path) -> None:
        class Cut:
            name = "cut"
            version = "1"

            def score(self, case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
                return ScoreValue(
                    0.5, passed=False, reason=f"got {TestAnEventThatHasALoneSurrogate.CUT}"
                )

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(
            single_case_eval(task, scorers=[Cut()]), reporters=[jsonl_file(dir=tmp_path)]
        )

        assert result.reporter_errors == ()
        (file,) = tmp_path.iterdir()
        assert events_of(file)[-1]["type"] == "RunCompleted"

    @asynctest
    async def test_keeps_a_valid_emoji_as_text(self, tmp_path: Path) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.attach("reply", "ok 😀")
            return RIGHT

        await run_eval(single_case_eval(task), reporters=[jsonl_file(dir=tmp_path)])

        (file,) = tmp_path.iterdir()
        assert "ok 😀".encode() in file.read_bytes()


class TestTheDataOfAScore:
    """`data` goes into an event too, so it must be JSON as the value of `ctx.attach` must."""

    @asynctest
    async def test_a_scorer_that_returns_data_that_is_not_json_ends_the_trial_in_error(
        self, tmp_path: Path
    ) -> None:
        class Rich:
            name = "rich"
            version = "1"

            def score(self, case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
                return ScoreValue(1.0, passed=True, data=Reply("hi"))

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(
            single_case_eval(task, scorers=[Rich()]), reporters=[jsonl_file(dir=tmp_path)]
        )

        reason = result.cases[0].reason or ""
        assert result.cases[0].outcome == "error"
        assert reason.startswith('TypeError: scorer "rich" returned data ')
        assert "; it must be JSON: " in reason
        assert result.reporter_errors == ()
        (file,) = tmp_path.iterdir()
        assert events_of(file)[-1]["type"] == "RunCompleted"

    @asynctest
    async def test_a_set_check_that_returns_data_that_is_not_json_ends_in_error(self) -> None:
        class Rich:
            name = "rich"

            def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
                return ScoreValue(1, passed=True, data={"when": datetime(2026, 11, 1)})

        definition, _ = scripted_eval({"a": ["pass"]}, checks=[Rich()])

        result = await run_eval(definition, reporters=[MemoryReporter()])

        check = result.checks[0]
        assert check.outcome == "error"
        assert (check.reason or "").startswith('check "rich" returned data ')
        assert "; it must be JSON: " in (check.reason or "")
        assert result.reporter_errors == ()

    @asynctest
    async def test_accepts_data_that_is_json(self) -> None:
        class Rich:
            name = "rich"
            version = "1"

            def score(self, case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
                return ScoreValue(1.0, passed=True, data={"raw": [1, 2.5, None, "x"]})

        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(single_case_eval(task, scorers=[Rich()]))

        (score,) = result.cases[0].trials[0].scores
        assert score.data == {"raw": [1, 2.5, None, "x"]}


def test_the_cases_of_the_sample_have_no_bad_value() -> None:
    # A guard for the table above: a value that JSON can write must not be in it.
    for name, value in BAD_VALUES.items():
        with pytest.raises((TypeError, ValueError)):
            json.dumps(value, allow_nan=False)
        assert name
    assert EvalCase(id="a", input="x").input == "x"


class TestAttachRefusesWhatTheWriterWouldChange:
    @pytest.mark.parametrize(
        ("value", "reason"),
        [
            ({1: "a"}, "an object key must be a string, not an int"),
            ({None: "a"}, "an object key must be a string, not a NoneType"),
            ({"a": {True: 1}}, "an object key must be a string, not a bool"),
        ],
        ids=["an int key", "a None key", "a bool key"],
    )
    @asynctest
    async def test_refuses_a_key_that_json_would_turn_into_text(
        self, value: Any, reason: str
    ) -> None:
        # `json.dumps` writes {1: "a"} as {"1": "a"} without a word. A reader gets another value.
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.attach("reply", value)
            return RIGHT

        result = await run_eval(single_case_eval(task))

        assert result.cases[0].reason == (
            f'TypeError: ctx.attach: the value of "reply" must be JSON: {reason}'
        )

    @asynctest
    async def test_names_a_value_that_holds_itself_as_a_cycle(self) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.attach("reply", a_cycle())
            return RIGHT

        result = await run_eval(single_case_eval(task))

        assert result.cases[0].reason == (
            'TypeError: ctx.attach: the value of "reply" must be JSON: a value contains a cycle'
        )


def levels_of(value: Any) -> int:
    """The levels of lists and dicts in a parsed value, found without the code of the reader."""
    deepest = 0
    todo: list[tuple[Any, int]] = [(value, 1)]
    while todo:
        item, level = todo.pop()
        if isinstance(item, list | dict):
            deepest = max(deepest, level)
            children = item.values() if isinstance(item, dict) else item
            todo.extend((child, level + 1) for child in children)
    return deepest


# A reporter writes a value of the user in an event, and a reader counts the levels of the whole
# line. The deepest value that a writer takes must be a line that the reader reads, and the line
# must have the 500 levels that the reader takes, no fewer: a writer that is too strict would lose
# levels that a user may have. The mirror of `read-runs-corpus.test.ts` in TypeScript.
PLACES = [
    ("the value of ctx.attach", 499, "AttachmentAdded"),
    ("the data of a scorer", 497, "TrialCompleted"),
    ("the data of a set check", 499, "CheckCompleted"),
]


def eval_with(place: str, value: Any) -> EvalDefinition[str, str, str]:
    """An eval whose value goes to the place, with the value that the test gives."""

    async def task(_: str, ctx: TrialContext) -> str:
        if place == "the value of ctx.attach":
            ctx.attach("deep", value)
        return RIGHT

    class DeepScorer:
        name = "deep"
        version = "1"

        def score(self, case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
            return ScoreValue(1.0, passed=True, data=value)

    class DeepCheck:
        name = "deep"

        def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
            return ScoreValue(1, passed=True, data=value)

    if place == "the data of a scorer":
        return single_case_eval(task, scorers=[DeepScorer()])
    if place == "the data of a set check":
        return single_case_eval(task, checks=[DeepCheck()])
    return single_case_eval(task)


class TestTheDepthOfTheLinesThatARunWrites:
    @pytest.mark.parametrize("of", ["arrays", "objects"])
    @pytest.mark.parametrize(("place", "levels", "kind"), PLACES, ids=[p[0] for p in PLACES])
    @asynctest
    async def test_reads_the_line_of_the_deepest_value(
        self, place: str, levels: int, kind: str, of: Any, tmp_path: Path
    ) -> None:
        result = await run_eval(
            eval_with(place, nested(levels, of)), reporters=[jsonl_file(dir=tmp_path)]
        )

        assert result.reporter_errors == ()
        (file,) = tmp_path.iterdir()
        (found,) = read_runs([file])
        assert found.problems == []
        assert found.runs[0].complete is True
        events = [json.loads(line) for line in file.read_text("utf-8").splitlines()]
        deepest = max(events, key=levels_of)
        assert levels_of(deepest) == 500
        assert deepest["type"] == kind

    @pytest.mark.parametrize(("place", "levels", "kind"), PLACES, ids=[p[0] for p in PLACES])
    @asynctest
    async def test_refuses_one_level_more_where_the_user_gives_it(
        self, place: str, levels: int, kind: str
    ) -> None:
        result = await run_eval(eval_with(place, nested(levels + 1, "arrays")))

        refused = result.checks[0] if kind == "CheckCompleted" else result.cases[0]
        assert refused.outcome == "error"
        assert " must be JSON: nested deeper than 500 levels" in (refused.reason or "")

    @pytest.mark.parametrize(
        "config",
        [nested(499, "objects"), {"k": nested(498, "arrays")}],
        ids=["objects", "an array in an object"],
    )
    @asynctest
    async def test_reads_the_line_of_the_deepest_config(self, config: Any, tmp_path: Path) -> None:
        # The event holds the config, so the config has 499 levels, and the line has 500.
        async def task(_: str, ctx: TrialContext) -> str:
            return RIGHT

        result = await run_eval(
            single_case_eval(task), reporters=[jsonl_file(dir=tmp_path)], config=config
        )

        assert result.reporter_errors == ()
        (file,) = tmp_path.iterdir()
        (found,) = read_runs([file])
        assert found.problems == []
        assert found.runs[0].complete is True
        started = json.loads(file.read_text("utf-8").splitlines()[0])
        assert started["type"] == "RunStarted"
        assert started["config"] == config
        assert levels_of(started) == 500

    @pytest.mark.parametrize(
        "config",
        [nested(500, "objects"), {"k": nested(499, "arrays")}],
        ids=["objects", "an array in an object"],
    )
    @asynctest
    async def test_refuses_one_level_more_of_a_config_where_the_user_gives_it(
        self, config: Any
    ) -> None:
        calls: list[str] = []

        async def task(_: str, ctx: TrialContext) -> str:
            calls.append("called")
            return RIGHT

        with pytest.raises(TypeError) as raised:
            await run_eval(single_case_eval(task), config=config)

        assert str(raised.value) == "config must be JSON: nested deeper than 500 levels"
        assert calls == []
