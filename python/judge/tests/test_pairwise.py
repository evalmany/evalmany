"""pairwise_judge: the shared fixture `spec/fixtures/pairwise.json`, and what only Python shows.

No test calls a model: a scripted client answers each call in turn and records the requests.
"""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import suppress
from pathlib import Path
from types import MappingProxyType
from typing import Any, cast

import pytest

import evalmany.judge as evalmany_judge
import evalmany.judge.metrics as evalmany_metrics
from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Scorer,
    ScoreValue,
    TokenUsage,
    TrialContext,
    run_eval,
)
from evalmany.core._errors import error_class
from evalmany.core.util import canonical_json, sha256_hex
from evalmany.judge import (
    LabeledOutput,
    Metric,
    ModelClient,
    ModelReply,
    ModelRequest,
    PairwiseEvidence,
    PairwiseLabel,
    calibrate,
    classifier_judge,
    from_function,
    metric_judge,
    pairwise_judge,
    preference_v1,
    rubric_judge,
    trajectory_judge,
)

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = json.loads((ROOT / "spec/fixtures/pairwise.json").read_text(encoding="utf-8"))
CASE_ID: str = FIXTURE["caseId"]
RUBRIC: str = FIXTURE["rubric"]
EVIDENCE: dict[str, Any] = FIXTURE["evidence"]
FN = "pairwise_judge"
# The calls of a trial, as the fixture words them: the baseline is response A in the first one.
ORDERS = (("baseline", "candidate"), ("candidate", "baseline"))


def _snake(key: str) -> str:
    """`inputTokens` as `input_tokens`: the fixture names usage as TypeScript does."""
    return re.sub(r"[A-Z]", lambda match: "_" + match[0].lower(), key)


def _usage(row: Mapping[str, Any] | None) -> TokenUsage | None:
    return None if row is None else TokenUsage(**{_snake(key): value for key, value in row.items()})


def _step(row: Mapping[str, Any]) -> ModelReply | Exception:
    """A reply of the fixture: structured output or text, or a call that throws."""
    if "error" in row:
        return RuntimeError(row["error"])
    return ModelReply(
        text=row.get("text", ""),
        model=row.get("model", "fake-model"),
        json=row.get("json"),
        usage=_usage(row.get("usage")),
    )


def _scripted(*steps: ModelReply | BaseException) -> tuple[ModelClient, list[ModelRequest]]:
    """A client that answers call n with step n, or raises it, and records every request."""
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        step = steps[len(requests) - 1]
        if isinstance(step, BaseException):
            raise step
        return step

    return from_function("fake:judge", generate), requests


def _fixture_model(rows: Sequence[Mapping[str, Any]]) -> tuple[ModelClient, list[ModelRequest]]:
    return _scripted(*(_step(row) for row in rows))


def _reply(label: str, reason: str = "r") -> ModelReply:
    return ModelReply(text="", model="fake-1", json={"reason": reason, "label": label})


def _judge(model: ModelClient, **options: Any) -> Scorer[Any, Any, Any]:
    return pairwise_judge(model=model, rubric=RUBRIC, **options)


class _UsageLog:
    """A stand-in for the trial context that keeps each `add_usage` call, in order."""

    def __init__(self) -> None:
        self.calls: list[TokenUsage] = []

    def add_usage(
        self,
        input_tokens: float | None = None,
        output_tokens: float | None = None,
        *,
        cached_input_tokens: float | None = None,
        reasoning_tokens: float | None = None,
        cost: float | None = None,
    ) -> None:
        self.calls.append(
            TokenUsage(
                int(input_tokens or 0),
                int(output_tokens or 0),
                None if cached_input_tokens is None else int(cached_input_tokens),
                None if reasoning_tokens is None else int(reasoning_tokens),
                cost,
            )
        )


def _ctx() -> TrialContext:
    return TrialContext(CASE_ID, 1, lambda *_: None)


async def _score_async(
    judge: Scorer[Any, Any, Any],
    output: Any = EVIDENCE,
    ctx: TrialContext | _UsageLog | None = None,
    case: EvalCase[Any, Any] | None = None,
) -> ScoreValue:
    trial = cast("TrialContext", ctx or _ctx())
    result = judge.score(case or EvalCase(CASE_ID, "input"), output, trial)
    return await cast("Awaitable[ScoreValue]", result)


def _score(
    judge: Scorer[Any, Any, Any],
    output: Any = EVIDENCE,
    ctx: TrialContext | _UsageLog | None = None,
) -> ScoreValue:
    return asyncio.run(_score_async(judge, output, ctx))


def test_pending_cancellation_prevents_the_first_call() -> None:
    model, requests = _scripted(_reply("tie"))

    async def check() -> None:
        task = asyncio.current_task()
        assert task is not None
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await _score_async(_judge(model))

    asyncio.run(check())
    assert requests == []


def test_a_cancelled_first_call_cannot_start_the_second_and_keeps_usage() -> None:
    calls: list[ModelRequest] = []
    usage = TokenUsage(input_tokens=7, output_tokens=0)
    ctx = _UsageLog()

    async def check() -> None:
        started = asyncio.Event()

        async def generate(request: ModelRequest) -> ModelReply:
            calls.append(request)
            if len(calls) == 1:
                started.set()
                # The client ignores cancellation and returns its completed reply.
                with suppress(asyncio.CancelledError):
                    await asyncio.Future[None]()
            return ModelReply("", "snapshot", json={"label": "tie", "reason": "same"}, usage=usage)

        running = asyncio.create_task(
            _score_async(_judge(from_function("fake:pairwise", generate)), ctx=ctx)
        )
        await started.wait()
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running

    asyncio.run(check())
    assert len(calls) == 1
    assert ctx.calls == [usage]


def _filled(text: str, texts: Mapping[str, str]) -> str:
    """The text with each `{{name}}` replaced by its value, in one pass: a value stays as it is."""
    return re.sub(r"\{\{(\w+)\}\}", lambda match: texts.get(match[1], ""), text)


def _sent(requests: Sequence[ModelRequest]) -> str:
    return "".join(message.content for request in requests for message in request.messages)


def _why(row: Mapping[str, Any]) -> str:
    return str(row["why"])


# --- The shared rows: replies -------------------------------------------------------------------


@pytest.mark.parametrize("row", FIXTURE["replies"], ids=_why)
def test_the_two_replies_give_the_label_the_value_and_the_record_of_both_orders(
    row: dict[str, Any],
) -> None:
    model, requests = _fixture_model(row["replies"])
    result = _score(_judge(model))
    assert list(result.data) == FIXTURE["dataKeys"]
    assert result.data["label"] == row["label"]
    assert result.data["orderConsistent"] is row["orderConsistent"]
    assert result.data["orderFlipRate"] == row["orderFlipRate"]
    assert result.data["orders"] == row["orders"]
    assert (result.value, result.passed, result.reason) == (
        row["value"],
        row["pass"],
        row["reason"],
    )
    assert len(requests) == 2
    assert EVIDENCE["ticketId"] not in _sent(requests)


@pytest.mark.parametrize("row", FIXTURE["settings"], ids=_why)
def test_the_judge_record_has_the_settings_their_hash_and_one_hash_of_the_system_prompt(
    row: dict[str, Any],
) -> None:
    options: dict[str, Any] = {"temperature": row["temperature"]}
    if row["passing"] is not None:
        options["pass_label"] = lambda label: label in row["passing"]
    model, requests = _fixture_model(row["replies"])
    judge = _score(_judge(model, **options)).data["judge"]
    system = requests[0].messages[0].content
    assert requests[1].messages[0].content == system
    assert list(judge) == FIXTURE["judgeKeys"]
    assert (judge["model"], judge["template"], judge["promptSource"]) == (
        "fake:judge",
        "preference@1",
        "built-in",
    )
    assert judge["promptHash"] == "sha256:" + sha256_hex(system)
    if "replyModel" in row:
        assert judge["replyModel"] == row["replyModel"]
    assert {key: judge[key] for key in row["settings"]} == row["settings"]
    assert judge["settingsHash"] == row["settingsHash"]
    assert "sha256:" + sha256_hex(canonical_json(row["settings"])) == row["settingsHash"]
    assert [request.temperature for request in requests] == [row["temperature"]] * 2


@pytest.mark.parametrize("row", FIXTURE["passRules"], ids=_why)
def test_a_pass_rule_decides_which_labels_pass(row: dict[str, Any]) -> None:
    model, _requests = _fixture_model(row["replies"])
    result = _score(_judge(model, pass_label=lambda label: label in row["passing"]))
    assert (result.data["label"], result.passed) == (row["label"], row["pass"])


@pytest.mark.parametrize("row", FIXTURE["valid"], ids=_why)
def test_valid_evidence_is_sent_with_each_response_in_both_positions(row: dict[str, Any]) -> None:
    model, requests = _fixture_model(FIXTURE["settings"][0]["replies"])
    evidence = row["evidence"]
    _score(_judge(model), evidence)
    assert len(requests) == 2
    for request, (a, b) in zip(requests, ORDERS, strict=True):
        texts = {"request": evidence["request"], "responseA": evidence[a], "responseB": evidence[b]}
        assert request.messages[1].content == _filled(preference_v1.user, texts)


@pytest.mark.parametrize("row", FIXTURE["usage"], ids=_why)
def test_the_usage_of_each_reply_is_added_in_call_order(row: dict[str, Any]) -> None:
    model, _requests = _fixture_model(row["replies"])
    log = _UsageLog()
    _score(_judge(model), ctx=log)
    assert log.calls == [_usage(call) for call in row["usage"]]


@pytest.mark.parametrize("row", FIXTURE["errors"], ids=_why)
def test_a_failed_call_or_an_unreadable_reply_is_an_error_without_a_verdict(
    row: dict[str, Any],
) -> None:
    model, requests = _fixture_model(row["replies"])
    log = _UsageLog()
    with pytest.raises(InfrastructureError) as caught:
        _score(_judge(model), ctx=log)
    assert str(caught.value) == row["error"]
    assert error_class(caught.value) == "error"
    assert len(requests) == row["calls"]
    assert log.calls == [_usage(call) for call in row["usage"]]


@pytest.mark.parametrize("picked", [False, True], ids=["output", "picker"])
@pytest.mark.parametrize("row", FIXTURE["misuse"], ids=_why)
def test_bad_evidence_is_misuse_before_the_first_call(row: dict[str, Any], *, picked: bool) -> None:
    model, requests = _scripted()
    if picked:
        judge = _judge(model, evidence=lambda _case, _output: row["evidence"])
        output: Any = "the output is not the evidence of a picker"
    else:
        judge = _judge(model)
        output = row["evidence"]
    with pytest.raises(TypeError) as caught:
        _score(judge, output)
    assert str(caught.value) == row["error"].replace("{fn}", FN)
    assert error_class(caught.value) == "error"
    assert not requests


def _creation_options(row: Mapping[str, Any], asked: list[str]) -> dict[str, Any]:
    options: dict[str, Any] = {"model": _scripted()[0], "rubric": RUBRIC}
    for key, value in row.get("options", {}).items():
        options["pass_label" if key == "passLabel" else key] = value
    if "passReturns" in row:
        options["pass_label"] = lambda _label: row["passReturns"]
    if row.get("passThrows"):

        def throws(label: str) -> bool:
            asked.append(label)
            raise RuntimeError("the pass rule ran")

        options["pass_label"] = throws
    return options


@pytest.mark.parametrize("row", FIXTURE["creation"], ids=_why)
def test_creating_the_judge_refuses_each_bad_option_in_the_order_of_the_checks(
    row: dict[str, Any],
) -> None:
    asked: list[str] = []
    with pytest.raises(Exception) as caught:  # noqa: PT011 - the error type is part of the row
        pairwise_judge(**_creation_options(row, asked))
    if row["error"] == "the pass rule ran":
        # The error of the rule of the caller stays, and it was asked about the first label only.
        assert isinstance(caught.value, RuntimeError)
        assert str(caught.value) == "the pass rule ran"
        assert asked == ["candidate"]
        return
    assert isinstance(caught.value, TypeError | ValueError)
    assert str(caught.value).startswith(f"{FN}: ")
    assert row["error"] in str(caught.value)
    # A check that fails first hides the rule: the pass rule is asked last.
    assert not asked


JUDGES: dict[str, tuple[str, Callable[[ModelClient], Scorer[Any, Any, Any]]]] = {
    "metricJudge": ("metric_judge", lambda model: metric_judge(Metric(preference_v1), model=model)),
    "rubricJudge": (
        "rubric_judge",
        lambda model: rubric_judge(model=model, rubric="r", template=preference_v1),
    ),
    "classifierJudge": (
        "classifier_judge",
        lambda model: classifier_judge(
            model=model, rubric="r", choices={"A": 1, "B": 0, "tie": 0.5}, template=preference_v1
        ),
    ),
    "trajectoryJudge": (
        "trajectory_judge",
        lambda model: trajectory_judge(model=model, rubric="r", template=preference_v1),
    ),
}


@pytest.mark.parametrize("row", FIXTURE["refusedBy"], ids=lambda row: row["judge"])
def test_the_other_judges_refuse_the_template_that_compares_two_responses(
    row: dict[str, Any],
) -> None:
    name, make = JUDGES[row["judge"]]
    model, requests = _scripted()
    with pytest.raises(TypeError) as caught:
        make(model)
    assert str(caught.value) == row["error"].replace("{judge}", name).replace("{pairwise}", FN)
    assert not requests


def test_every_judge_that_the_fixture_names_is_tested_and_the_others_have_no_row() -> None:
    assert sorted(row["judge"] for row in FIXTURE["refusedBy"]) == sorted(JUDGES)


# --- What only Python shows ---------------------------------------------------------------------


def test_the_judge_keeps_its_template_and_reply_reader_versions_separate() -> None:
    model, _requests = _scripted()
    judge = _judge(model)
    assert (judge.name, judge.version) == ("preference", "preference@1:reply")
    assert (preference_v1.id, preference_v1.version, preference_v1.output) == (
        "preference",
        "1",
        "choice",
    )
    assert _judge(model, name="reply-preference").name == "reply-preference"


def test_the_template_is_a_constant_of_the_package_and_no_metric() -> None:
    assert evalmany_judge.preference_v1 is preference_v1
    assert not hasattr(evalmany_metrics, "preference_v1")
    exported = {"pairwise_judge", "preference_v1", "PairwiseEvidence", "PairwiseLabel"}
    assert exported <= set(evalmany_judge.__all__)


def test_the_two_calls_of_a_trial_are_never_in_flight_together() -> None:
    async def run() -> None:
        in_flight = 0
        peak = 0
        calls = 0

        async def generate(_request: ModelRequest) -> ModelReply:
            nonlocal in_flight, peak, calls
            calls += 1
            in_flight += 1
            peak = max(peak, in_flight)
            await asyncio.sleep(0)
            in_flight -= 1
            return _reply("B" if calls == 1 else "A")

        await _score_async(_judge(from_function("fake:judge", generate)))
        assert (peak, calls) == (1, 2)

    asyncio.run(run())


def test_trials_that_overlap_keep_their_own_evidence_and_replies() -> None:
    async def run() -> None:
        async def generate(request: ModelRequest) -> ModelReply:
            await asyncio.sleep(0)
            user = request.messages[1].content
            # The judge prefers the candidate of the trial: the text that starts with `NEW`.
            label = "A" if "<responseA>\nNEW" in user else "B"
            return _reply(label, reason=user.split("<request>\n")[1].split("\n")[0])

        judge = _judge(from_function("fake:judge", generate))
        outputs = [
            {"request": f"q{number}", "baseline": f"OLD-{number}", "candidate": f"NEW-{number}"}
            for number in range(4)
        ]
        results = await asyncio.gather(*(_score_async(judge, output) for output in outputs))
        for number, result in enumerate(results):
            assert result.data["label"] == "candidate"
            assert [order["reason"] for order in result.data["orders"]] == [f"q{number}"] * 2

    asyncio.run(run())


def test_the_pass_rule_is_asked_once_for_each_label_when_the_judge_is_made() -> None:
    asked: list[str] = []

    def rule(label: PairwiseLabel) -> bool:
        asked.append(label)
        return label != "baseline"

    model, _requests = _scripted(_reply("B"), _reply("A"), _reply("A"), _reply("B"))
    judge = _judge(model, pass_label=rule)
    assert asked == ["candidate", "baseline", "tie"]
    assert _score(judge).passed
    assert not _score(judge).passed
    assert asked == ["candidate", "baseline", "tie"]


def test_the_pass_rule_gets_a_pairwise_label() -> None:
    def candidate_only(label: PairwiseLabel) -> bool:
        return label == "candidate"

    # A rule may also take a `str`, as the rule of a classifier does.
    def anything(label: str) -> bool:
        return label != "baseline"

    def misspelt(label: PairwiseLabel) -> bool:
        return label == "inconsistent"  # type: ignore[comparison-overlap]

    model, _requests = _scripted()
    for rule in (candidate_only, anything, misspelt):
        assert _judge(model, pass_label=rule).name == "preference"


def test_any_mapping_is_evidence() -> None:
    model, requests = _scripted(_reply("B"), _reply("A"))
    assert _score(_judge(model), MappingProxyType(EVIDENCE)).passed
    assert len(requests) == 2


def test_the_picker_makes_the_evidence_and_the_output_is_not_read() -> None:
    model, requests = _scripted(_reply("B"), _reply("A"))
    seen: list[tuple[str, Any]] = []

    def pick(case: EvalCase[Any, Any], output: Any) -> PairwiseEvidence:
        seen.append((case.id, output))
        return {
            "request": case.input["text"],
            "baseline": output["old"],
            "candidate": output["new"],
        }

    judge = _judge(model, evidence=pick)
    output = {"old": "OLD reply", "new": "NEW reply"}
    case = EvalCase("c9", {"text": "Can I get a refund?"})
    result = asyncio.run(_score_async(judge, output, case=case))
    assert result.data["label"] == "candidate"
    assert seen == [("c9", output)]
    user = requests[0].messages[1].content
    assert "<responseA>\nOLD reply\n</responseA>" in user
    assert "<request>\nCan I get a refund?\n</request>" in user


def test_a_picker_that_raises_is_a_failure_and_not_an_error() -> None:
    model, requests = _scripted()

    def broken(_case: EvalCase[Any, Any], _output: Any) -> Mapping[str, object]:
        raise ValueError("the picker broke")

    with pytest.raises(ValueError, match="the picker broke") as caught:
        _score(_judge(model, evidence=broken))
    assert error_class(caught.value) == "fail"
    assert not requests


# --- Calibration and an eval --------------------------------------------------------------------


def _by_content(request: ModelRequest) -> ModelReply:
    """A judge that prefers the response that starts with `GOOD`, and finds a tie otherwise."""
    user = request.messages[1].content
    usage = TokenUsage(input_tokens=1)
    label, reason = (
        ("A", "A is good.")
        if "<responseA>\nGOOD" in user
        else ("B", "B is good.")
        if "<responseB>\nGOOD" in user
        else ("tie", "Neither is good.")
    )
    return ModelReply(text="", model="fake-1", json={"reason": reason, "label": label}, usage=usage)


def _labeled(case_id: str, baseline: str, candidate: str, *, label: bool | str) -> LabeledOutput:
    output = {"request": "q", "baseline": baseline, "candidate": candidate}
    return LabeledOutput(EvalCase(case_id, None), output, label)


def test_calibrate_reads_the_evidence_as_the_output_and_the_label_as_the_human_label() -> None:
    judge = _judge(from_function("fake:judge", _by_content))
    labeled = [
        _labeled("new", "bad", "GOOD", label="candidate"),
        _labeled("old", "GOOD", "bad", label="baseline"),
        _labeled("same", "bad", "bad", label="tie"),
        _labeled("miss", "GOOD", "bad", label="tie"),
    ]
    report = asyncio.run(calibrate(judge, labeled))
    assert (report.n, report.errors) == (4, [])
    assert report.agreement == 0.75
    assert [(item.case_id, item.human, item.judge_label) for item in report.disagreements] == [
        ("miss", "tie", "baseline")
    ]
    assert report.disagreements[0].reason is not None
    assert report.judge is not None
    assert report.judge.template == "preference@1"
    assert report.judge.settings_hash == FIXTURE["settings"][0]["settingsHash"]
    # Two calls for each of the four outputs.
    assert report.usage.input_tokens == 8


def test_a_boolean_human_label_is_checked_against_the_pass_of_the_score() -> None:
    judge = _judge(from_function("fake:judge", _by_content))
    labeled = [
        _labeled("new", "bad", "GOOD", label=True),
        _labeled("same", "bad", "bad", label=False),
    ]
    report = asyncio.run(calibrate(judge, labeled))
    # A tie passes by default, so a human who failed it disagrees with the judge.
    assert [(item.case_id, item.human, item.judge_label) for item in report.disagreements] == [
        ("same", False, True)
    ]


def test_an_eval_runs_the_judge_without_generic_arguments_and_counts_both_calls() -> None:
    model, requests = _scripted(
        ModelReply(
            text="", model="m", json={"reason": "r", "label": "B"}, usage=TokenUsage(input_tokens=3)
        ),
        ModelReply(
            text="", model="m", json={"reason": "r", "label": "A"}, usage=TokenUsage(input_tokens=4)
        ),
    )

    def pair(case: EvalCase[Any, Any], output: Mapping[str, str]) -> PairwiseEvidence:
        return {
            "request": case.input["text"],
            "baseline": output["baseline"],
            "candidate": output["candidate"],
        }

    definition = EvalDefinition(
        name="reply-preference",
        dataset=Dataset(cases=[EvalCase("refund", {"text": "Can I get a refund?"})]),
        task=lambda ticket: {"baseline": "old reply", "candidate": "new reply"},
        scorers=[pairwise_judge(model=model, rubric=RUBRIC, evidence=pair)],
    )
    run = asyncio.run(run_eval(definition))
    (case_result,) = run.cases
    (score,) = case_result.trials[0].scores
    assert (case_result.outcome, score.name, score.version) == (
        "pass",
        "preference",
        "preference@1:reply",
    )
    assert (score.value, score.data["label"]) == (1, "candidate")
    assert run.summary.usage.input_tokens == 7
    assert len(requests) == 2
