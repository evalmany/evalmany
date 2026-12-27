"""Tool result checks share their contract with the TypeScript scorer."""

from __future__ import annotations

import asyncio
import math
import re
import sys
from collections.abc import Iterator, Mapping
from typing import Any, Literal

import pytest

from evalmany.core import Dataset, EvalCase, EvalDefinition, Span, TrialContext, run_eval
from evalmany.core._errors import is_misuse
from evalmany.scorers import tool_calls
from python.scorers.tests.support import context, read_fixture

FIXTURE = read_fixture("tool-results.json")
LOOKUP = {"name": "lookup", "result": 42}


class _ResultCall(Mapping[object, object]):
    def __init__(self, error: BaseException | None = None) -> None:
        self.error = error
        self.reads = 0

    def __getitem__(self, key: object) -> object:
        if key == "name":
            return "lookup"
        if key == "result":
            self.reads += 1
            if self.error is not None:
                raise self.error
            return 42
        raise KeyError(key)

    def __iter__(self) -> Iterator[object]:
        return iter(("name", "result"))

    def __len__(self) -> int:
        return 2


def _options(raw: dict[str, Any]) -> dict[str, Any]:
    options = dict(raw)
    if options.get("order") == "inOrder":
        options["order"] = "in_order"
    for wire, keyword in (("argsMatch", "args_match"), ("resultsMatch", "results_match")):
        if wire in options:
            options[keyword] = options.pop(wire)
    return options


def _span(status: Any, result: Any = None, *, present: bool = True) -> Span:
    attributes = {"gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup"}
    if present:
        attributes["gen_ai.tool.call.result"] = result
    return {"name": "lookup", "spanId": "tool", "status": status, "attributes": attributes}


def _score(judge: Any, output: Any, expected: Any = None) -> Any:
    return judge.score(EvalCase("case", "question", expected), output, context("case"))


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["name"])
def test_shared_result_verdicts(row: dict[str, Any]) -> None:
    options = _options(row["options"])
    if row.get("pickCalls"):
        options["output"] = lambda output: output["calls"]
    judge: Any = tool_calls(**options)
    assert judge.version == FIXTURE["version"]
    ctx = context("case")
    for span in row.get("spans", []):
        ctx.span(span)
    case = EvalCase("case", "question", row["expected"])
    if "error" in row:
        with pytest.raises(TypeError, match=re.escape(row["error"])) as caught:
            judge.score(case, row.get("output"), ctx)
        assert is_misuse(caught.value)
        with pytest.raises(TypeError, match=re.escape(row["error"])):
            tool_calls(**options, expected=row["expected"])
    else:
        result = judge.score(case, row.get("output"), ctx)
        assert result.value == row["value"]
        assert result.passed is row["pass"]
        for text in row.get("reasonIncludes", []):
            assert text in result.reason


@pytest.mark.parametrize(
    "row", [row for row in FIXTURE["cases"] if "outcome" in row], ids=lambda row: row["name"]
)
def test_shared_mixed_fault_outcomes(row: dict[str, Any]) -> None:
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="mixed-tool-result-faults",
                dataset=Dataset(cases=[EvalCase("mixed", "question", row["expected"])]),
                task=lambda _: row["output"],
                scorers=[tool_calls(**_options(row["options"]))],
            )
        )
    )
    assert result.cases[0].outcome == row["outcome"]
    assert row["error"] in (result.cases[0].reason or "")


@pytest.mark.parametrize(
    "row",
    [
        *FIXTURE["invalidCalls"],
        {
            "name": "mapping converts to a JSON string",
            # The input is a Mapping, but canonical JSON treats str subclasses as strings.
            "calls": [{"name": "lookup", "args": type("_TextArgs", (str, Mapping), {})("bad")}],
            "reason": "args must be an object after JSON conversion",
        },
    ],
    ids=lambda row: row["name"],
)
@pytest.mark.parametrize("side", ["fixed", "expected", "output"])
def test_invalid_dense_calls_are_classified_by_selection(row: dict[str, Any], side: str) -> None:
    if side == "fixed":
        with pytest.raises(TypeError, match=row["reason"]):
            tool_calls(expected=row["calls"])
        return
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="invalid-dense-tool-call",
                dataset=Dataset(cases=[EvalCase("c", "", [LOOKUP])]),
                task=lambda _: "raw",
                scorers=[
                    tool_calls(
                        expected=lambda _: row["calls"] if side == "expected" else [LOOKUP],
                        output=lambda _: row["calls"] if side == "output" else [LOOKUP],
                    )
                ],
            )
        )
    )
    item = result.cases[0]
    assert item.outcome == ("error" if side == "expected" else "fail")
    assert row["reason"] in (item.reason or "")
    if side == "expected":
        assert (item.trials[0].error_class, item.trials[0].scores) == ("misuse", ())


@pytest.mark.parametrize("row", FIXTURE["invalidOptions"])
def test_invalid_results_fail_at_creation(row: dict[str, Any]) -> None:
    with pytest.raises(TypeError, match=row["error"].replace("resultsMatch", "results_match")):
        tool_calls(results_match=row["resultsMatch"])


# The task returns the expected calls, so only the recorded spans are at fault.
@pytest.mark.parametrize("row", FIXTURE["invalidEvidence"], ids=lambda row: row["name"])
def test_invalid_recorded_evidence_is_misuse(row: dict[str, Any]) -> None:
    judge: Any = tool_calls(**_options(row["options"]))
    ctx = context("case")
    for recorded in row["spans"]:
        ctx.span(recorded)
    with pytest.raises(TypeError, match=re.escape(f"tool-calls: {row['error']}")) as caught:
        judge.score(EvalCase("case", "question", row["expected"]), row["expected"], ctx)
    assert is_misuse(caught.value)


@pytest.mark.parametrize("row", FIXTURE["invalidEvidence"], ids=lambda row: row["name"])
def test_invalid_recorded_evidence_ends_the_trial_in_error(row: dict[str, Any]) -> None:
    def task(_: Any, ctx: TrialContext) -> Any:
        for recorded in row["spans"]:
            ctx.span(recorded)
        return row["expected"]

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="invalid-tool-evidence",
                dataset=Dataset(cases=[EvalCase("evidence", "question", row["expected"])]),
                task=task,
                scorers=[tool_calls(**_options(row["options"]))],
            )
        )
    )
    assert result.cases[0].outcome == "error"
    assert row["error"] in (result.cases[0].reason or "")


@pytest.mark.parametrize("value", [None, False, 0, "", [], {}])
def test_all_json_result_types(value: Any) -> None:
    call = {"name": "lookup", "result": value}
    result = _score(tool_calls(results_match="equal"), [call], [call])
    assert (result.value, result.passed) == (1, True)


def test_compared_mapping_result_is_read_once_per_call() -> None:
    wanted, actual = _ResultCall(), _ResultCall()
    judge = tool_calls(results_match="equal", expected=[wanted])
    assert _score(judge, [actual]).passed
    assert (wanted.reads, actual.reads) == (1, 1)


def test_ignored_mapping_result_is_not_read() -> None:
    call = _ResultCall(TypeError("ignored result was read"))
    assert _score(tool_calls(expected=[call]), [call]).passed
    assert call.reads == 0


@pytest.mark.parametrize("field", ["args", "result"])
@pytest.mark.parametrize("side", ["expected", "output"])
def test_nested_tool_read_keeps_infrastructure_class(field: str, side: str) -> None:
    class Offline(TypeError):
        status = 503

    class Broken(dict[str, str]):
        def __getitem__(self, key: str) -> str:
            raise Offline("lookup metadata unavailable")

    broken = [{**LOOKUP, field: Broken(code="unused")}]
    judge = tool_calls(
        results_match="equal",
        expected=lambda _: broken if side == "expected" else [LOOKUP],
        output=lambda _: broken if side == "output" else [LOOKUP],
    )
    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="nested-tool-error",
                dataset=Dataset(cases=[EvalCase("c", "", [LOOKUP])]),
                task=lambda _: "raw",
                scorers=[judge],
            )
        )
    )
    trial = run.cases[0].trials[0]
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", "infrastructure", ())
    assert trial.error is not None
    assert trial.error.message == "lookup metadata unavailable"


class _ResultDict(dict[object, object]):
    def __init__(self, error: Exception) -> None:
        super().__init__(LOOKUP.items())
        self.error = error

    @property
    def result(self) -> object:
        raise self.error

    def __getitem__(self, key: object) -> object:
        return self.result if key == "result" else super().__getitem__(key)


def test_mapping_key_error_means_result_is_absent() -> None:
    judge = tool_calls(results_match="equal", expected=[{"name": "lookup", "result": None}])
    output = _ResultCall(KeyError("result"))
    score = _score(judge, [output])
    assert not score.passed
    assert "no recorded result" in score.reason
    assert output.reads == 1


@pytest.mark.parametrize(
    ("row", "lookup"),
    [
        pytest.param(
            row, lookup, id=f"{row['side']}-{row['kind']}-{lookup}-{row.get('errorClass')}"
        )
        for row in FIXTURE["resultReadErrors"]
        for lookup in ("mapping", "dict-property", "mapping-key-error")
        if lookup != "mapping-key-error" or "status" in row
    ],
)
def test_result_read_error_classification(row: dict[str, Any], lookup: str) -> None:
    class UnreadableResult(TypeError):
        status_code = row.get("status")

    class UnreadableKey(KeyError):
        status_code = row.get("status")

    message = "unreadable tool result"
    error_type: type[Exception]
    if lookup == "mapping-key-error":
        error_type = UnreadableKey
    elif row["kind"] == "runtime":
        error_type = RuntimeError
    else:
        error_type = UnreadableResult
    error = error_type(message)
    broken = [_ResultDict(error) if lookup == "dict-property" else _ResultCall(error)]
    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="result-read-error",
                dataset=Dataset(cases=[EvalCase("c", "question", [LOOKUP])]),
                task=lambda _: [LOOKUP],
                scorers=[
                    tool_calls(
                        results_match="equal",
                        expected=lambda _: broken if row["side"] == "expected" else [LOOKUP],
                        output=lambda _: broken if row["side"] == "output" else [LOOKUP],
                    )
                ],
            )
        )
    )
    case = run.cases[0]
    trial = case.trials[0]
    assert trial.outcome == row["outcome"]
    assert trial.error_class == row.get("errorClass")
    if row["outcome"] == "error":
        assert trial.scores == ()
    else:
        [score] = trial.scores
        assert score.value == 0
        assert not score.passed
    assert "unreadable tool result" in (case.reason or "")
    if row["kind"] == "runtime":
        assert not is_misuse(error)


@pytest.mark.parametrize("side", ["expected", "output"])
def test_result_read_cancellation_propagates(side: str) -> None:
    cancelled = asyncio.CancelledError("result lookup cancelled")
    broken = [_ResultCall(cancelled)]
    judge = tool_calls(
        results_match="equal",
        expected=lambda _: broken if side == "expected" else [LOOKUP],
    )
    with pytest.raises(asyncio.CancelledError) as caught:
        _score(judge, broken if side == "output" else [LOOKUP], [LOOKUP])
    assert caught.value is cancelled


def test_fixed_expected_results_are_snapshots() -> None:
    value = {"id": 42}
    judge = tool_calls(results_match="equal", expected=[{"name": "lookup", "result": value}])
    value["id"] = 43
    assert _score(judge, [{"name": "lookup", "result": {"id": 42}}]).passed


def test_result_pickers_and_recorded_precedence() -> None:
    judge = tool_calls(
        results_match="equal",
        output=lambda output: output["calls"],
        expected=lambda expected: expected["calls"],
    )
    assert _score(judge, {"calls": [LOOKUP]}, {"calls": [LOOKUP]}).passed
    recorded: Any = tool_calls(
        results_match="equal",
        expected=[LOOKUP],
        output=lambda _: pytest.fail("output picker was called"),
    )
    ctx = context("case")
    ctx.span(_span("ok", 42))
    assert recorded.score(EvalCase("case", "question"), None, ctx).passed


def test_output_error_fields_are_not_span_statuses() -> None:
    call = {**LOOKUP, "error": True}
    assert _score(tool_calls(results_match="equal"), [call], [LOOKUP]).passed


def test_result_reasons_are_clipped() -> None:
    result = _score(
        tool_calls(results_match="equal"),
        [{"name": "lookup", "result": "a" * 1000}],
        [{"name": "lookup", "result": "b" * 1000}],
    )
    assert not result.passed
    assert "…" in result.reason
    assert "a" * 201 not in result.reason
    assert "b" * 201 not in result.reason
    assert len(result.reason) < 500


def test_result_readme_example() -> None:
    required_result = tool_calls(
        args_match="ignore",
        results_match="subset",
        expected=[{"name": "lookup", "result": {"found": True}}],
    )
    assert _score(required_result, [{"name": "lookup", "result": {"found": True, "id": 42}}]).passed
    assert not _score(required_result, [{"name": "lookup", "result": {"found": False}}]).passed


def _non_json_values() -> list[Any]:
    circular: dict[str, Any] = {}
    circular["self"] = circular
    deep: Any = {}
    for _ in range(600):
        deep = {"next": deep}
    return [math.nan, math.inf, object(), {1}, {"nested": object()}, circular, deep]


@pytest.mark.parametrize("value", _non_json_values())
def test_non_json_results_are_rejected(value: Any) -> None:
    call = {"name": "lookup", "result": value}
    with pytest.raises(TypeError, match=r"output call 1 \(lookup\): result is not JSON:"):
        _score(tool_calls(results_match="equal"), [call], [LOOKUP])
    with pytest.raises(TypeError, match=r"expected call 1 \(lookup\): result is not JSON:"):
        tool_calls(results_match="subset", expected=[call])


def test_default_ignores_non_json_results() -> None:
    call = {"name": "lookup", "result": object()}
    assert _score(tool_calls(), [call], [call]).passed


@pytest.mark.parametrize("field", ["args", "result"])
@pytest.mark.parametrize("mode", ["equal", "subset"])
@pytest.mark.parametrize("kind", ["objects", "arrays"])
def test_compares_500_levels(field: str, mode: Literal["equal", "subset"], kind: str) -> None:
    actual_leaf: dict[str, Any] = {"value": True}
    if mode == "subset":
        actual_leaf["extra"] = 1
    wanted_value: Any = {"value": True}
    actual_value: Any = actual_leaf
    wrap_args = field == "args" and kind == "arrays"
    levels = 499 if wrap_args else 500
    for _ in range(1, levels):
        wanted_value = [wanted_value] if kind == "arrays" else {"k": wanted_value}
        actual_value = [actual_value] if kind == "arrays" else {"k": actual_value}
    if wrap_args:
        wanted_value = {"k": wanted_value}
        actual_value = {"k": actual_value}
    wanted_call = {"name": "lookup", field: wanted_value}
    actual_call = {"name": "lookup", field: actual_value}
    judge = tool_calls(
        args_match=mode if field == "args" else "ignore",
        results_match=mode if field == "result" else "ignore",
    )
    limit = sys.getrecursionlimit()
    # The JSON parser needs 500 levels; matching must not multiply that stack depth.
    sys.setrecursionlimit(800)
    try:
        result = _score(judge, [actual_call], [wanted_call])
        assert (result.value, result.passed) == (1, True)
        actual_leaf["value"] = False
        mismatch = _score(judge, [actual_call], [wanted_call])
        assert (mismatch.value, mismatch.passed) == (0, False)
        with pytest.raises(TypeError, match="nested deeper than 500 levels"):
            _score(judge, [{"name": "lookup", field: {"k": actual_value}}], [wanted_call])
    finally:
        sys.setrecursionlimit(limit)


def test_dataset_mistakes_and_wrong_answers_have_distinct_outcomes() -> None:
    def task(input: dict[str, str], ctx: TrialContext) -> dict[str, Any]:
        if input["kind"] == "missing-actual":
            ctx.span(_span("ok", present=False))
        if input["kind"] == "error-span":
            ctx.span(_span("error", 42))
        value: Any = 42
        if input["kind"] == "wrong":
            value = 43
        if input["kind"] == "non-json":
            value = object()
        return {"calls": [{"name": "lookup", "result": value}]}

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="tool-results",
                dataset=Dataset(
                    cases=[
                        EvalCase(
                            kind,
                            {"kind": kind},
                            [{"name": "lookup"}] if kind == "missing-expected" else [LOOKUP],
                        )
                        for kind in (
                            "pass",
                            "missing-expected",
                            "missing-actual",
                            "error-span",
                            "wrong",
                            "non-json",
                        )
                    ]
                ),
                task=task,
                scorers=[tool_calls(results_match="equal", output=lambda output: output["calls"])],
            )
        )
    )
    assert [case.outcome for case in result.cases] == [
        "pass",
        "error",
        "fail",
        "fail",
        "fail",
        "fail",
    ]
    assert "result is required" in (result.cases[1].reason or "")
    assert "no recorded result" in (result.cases[2].trials[0].scores[0].reason or "")
    assert "span status is error" in (result.cases[3].trials[0].scores[0].reason or "")
    assert "result is not JSON" in (result.cases[5].reason or "")


def test_non_json_expected_picker_results_are_dataset_errors() -> None:
    judge = tool_calls(
        results_match="equal", expected=lambda _: [{"name": "lookup", "result": object()}]
    )
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="tool-results-picker",
                dataset=Dataset(cases=[EvalCase("lookup", "question", 42)]),
                task=lambda _: [LOOKUP],
                scorers=[judge],
            )
        )
    )
    assert result.cases[0].outcome == "error"
    assert "expected call 1 (lookup): result is not JSON" in (result.cases[0].reason or "")
