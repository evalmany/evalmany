"""Tests of what the reporter sends for a real run of the Python core.

They mirror `reporter.test.ts`.

The requests for fixed events are in `test_fixtures.py`. These tests use `run_eval`, so that the
events are those that the runner makes.
"""

from __future__ import annotations

import asyncio
import math
from typing import Any

import pytest
from mlflow_fake import FakeMlflow, latest_metrics
from mlflow_support import (
    CREATE,
    HOST,
    LABELS,
    LOG,
    UPDATE,
    asynctest,
    body_of,
    calls_to,
    capitals,
    event_of,
    exact,
    metadata_of,
    only_run,
    passing,
    run_summary,
    run_with,
    sequence_of,
)

from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    run_eval,
    scorer,
    wilson,
)
from trialkit.report_mlflow import mlflow_reporter
from trialkit.report_mlflow._mapping import millis


def setup(run_name: str | None = None) -> tuple[FakeMlflow, Any]:
    fake = FakeMlflow(experiments=[("7", "evals")])
    reporter = mlflow_reporter(
        host=HOST, experiment_id="7", transport=fake.transport, run_name=run_name
    )
    return fake, reporter


def rate_metrics(name: str, passes: int, n: int) -> dict[str, float]:
    """The rate, and the bounds of its 95% Wilson interval, as metrics under one name."""
    interval = wilson(passes, n)
    return {
        f"{name}.pass_rate": passes / n,
        f"{name}.pass_rate.low": interval.low,
        f"{name}.pass_rate.high": interval.high,
    }


class TestTheMlflowRun:
    @asynctest
    async def test_does_not_send_trial_logs(self) -> None:
        fake, reporter = setup()

        def task(value: str, ctx: TrialContext) -> str:
            ctx.log("local-only-evidence")
            return value

        definition = EvalDefinition(
            name="logs",
            dataset=Dataset(cases=[EvalCase(id="c", input="right", expected="right")]),
            task=task,
            scorers=[exact],
        )
        result = await run_eval(definition, reporters=[reporter])
        assert result.reporter_errors == ()
        assert "local-only-evidence" not in str(fake.calls)

    @asynctest
    async def test_has_the_eval_the_run_id_the_dataset_hash_and_the_labels_as_tags(self) -> None:
        fake, reporter = setup()
        events, _ = await run_with(reporter)
        started = event_of(events, "RunStarted")

        (create,) = calls_to(fake, "POST", CREATE)

        assert create.body == {
            "experiment_id": "7",
            "run_name": f"capitals {started['time']}",
            "start_time": millis(started["time"]),
            "tags": [
                {"key": "trialkit.eval", "value": "capitals"},
                {"key": "trialkit.run_id", "value": started["runId"]},
                {"key": "trialkit.dataset.hash", "value": started["dataset"]["hash"]},
                {"key": "trialkit.label.model", "value": LABELS["model"]},
                {"key": "trialkit.label.prompt", "value": LABELS["prompt"]},
            ],
        }

    @asynctest
    async def test_takes_its_name_from_the_run_name_option(self) -> None:
        fake, reporter = setup(run_name="nightly")
        await run_with(reporter)
        assert only_run(fake).name == "nightly"

    @asynctest
    async def test_has_the_dataset_the_policy_and_the_library_as_params_logged_at_once(
        self,
    ) -> None:
        fake, reporter = setup()
        events, _ = await run_with(reporter)

        first = calls_to(fake, "POST", LOG)[0]

        assert first.body == {
            "run_id": "run-1",
            "params": [
                {"key": "dataset.id", "value": "capitals-v1"},
                {"key": "policy.trials", "value": "2"},
                {"key": "policy.verdict", "value": "atLeast:1"},
                {"key": "policy.earlyStop", "value": "false"},
                {"key": "policy.errorRetries", "value": "0"},
                {"key": "library.name", "value": "trialkit-core"},
                {
                    "key": "library.version",
                    "value": event_of(events, "RunStarted")["library"]["version"],
                },
            ],
        }
        assert [call.path for call in fake.calls[:2]] == [CREATE, LOG]

    @asynctest
    async def test_logs_the_template_the_prompt_hash_and_the_model_of_each_judge_at_the_end(
        self,
    ) -> None:
        fake, reporter = setup()
        await run_with(reporter)

        last = calls_to(fake, "POST", LOG)[1]

        assert body_of(last)["params"] == [
            {"key": "judge.politeness.model", "value": "fake:judge"},
            {"key": "judge.politeness.template", "value": "rubric@1"},
            {"key": "judge.politeness.promptHash", "value": "sha256:abc"},
        ]

    @asynctest
    async def test_keeps_two_judges_apart_whose_names_become_one_param_key_and_cuts_a_long_key(
        self,
    ) -> None:
        fake, reporter = setup()
        judge = {"model": "fake:judge", "template": "rubric@1", "promptHash": "sha256:abc"}

        def judged(name: str) -> Any:
            @scorer(name=name, version="1")
            def score(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
                return ScoreValue(1.0, passed=True, data={"judge": judge})

            return score

        definition = EvalDefinition(
            name="judged",
            dataset=Dataset(id="j", cases=[EvalCase("a", "right", "right")]),
            task=lambda text, ctx: text,
            scorers=[judged("helpful/v1"), judged("helpful:v1")],
        )
        long_key = "k" * 300

        _, result = await run_with(reporter, definition, labels={long_key: "x"})

        # The fake refuses a batch that has a param key twice, and a key of over 250 characters.
        assert result.reporter_errors == ()
        run = only_run(fake)
        assert len([key for key in run.params if key.startswith("judge.")]) == 6
        assert len([key for key in run.tags if key.startswith("trialkit.label.")]) == 1

    @asynctest
    async def test_finishes_with_the_tag_trialkit_ok_and_the_end_time_of_the_run(self) -> None:
        fake, reporter = setup()
        events, _ = await run_with(reporter)
        done = event_of(events, "RunCompleted")

        run = only_run(fake)

        assert run.status == "FINISHED"
        assert run.end_time == millis(done["time"])
        assert run.tags["trialkit.ok"] == "false"
        assert "trialkit.stopped_by" not in run.tags
        assert calls_to(fake, "POST", UPDATE)[0].body == {
            "run_id": "run-1",
            "status": "FINISHED",
            "end_time": millis(done["time"]),
        }

    @asynctest
    async def test_tags_trialkit_ok_true_for_a_run_in_which_everything_passed(self) -> None:
        fake, reporter = setup()
        await run_with(reporter, passing("good", [("a", [], False), ("b", [], False)]))
        assert only_run(fake).tags["trialkit.ok"] == "true"

    @asynctest
    async def test_tags_trialkit_stopped_by_when_the_token_budget_stopped_the_run(self) -> None:
        fake, reporter = setup()

        async def task(text: str, ctx: TrialContext) -> str:
            ctx.add_usage(10)
            return text

        budget = EvalDefinition(
            name="budget",
            dataset=Dataset(id="b", cases=[EvalCase(id_, id_, id_) for id_ in ("a", "b", "c")]),
            task=task,
            scorers=[exact],
        )

        _, result = await run_with(reporter, budget, token_budget=15)

        assert result.summary.stopped_by == "tokenBudget"
        run = only_run(fake)
        assert run.tags["trialkit.stopped_by"] == "tokenBudget"
        assert run.tags["trialkit.ok"] == "false"
        assert run.status == "FINISHED"

    @asynctest
    async def test_tags_trialkit_stopped_by_when_the_run_was_cancelled_and_still_finishes_it(
        self,
    ) -> None:
        fake, reporter = setup()
        started = asyncio.Event()

        async def task(text: str, ctx: TrialContext) -> str:
            started.set()
            await asyncio.sleep(3600)
            return text

        definition = EvalDefinition(
            name="cancelled",
            dataset=Dataset(id="c", cases=[EvalCase("a", "right", "right")]),
            task=task,
            scorers=[exact],
        )
        running = asyncio.ensure_future(run_eval(definition, reporters=[reporter]))
        await started.wait()

        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running

        run = only_run(fake)
        assert run.tags["trialkit.stopped_by"] == "signal"
        assert run.tags["trialkit.ok"] == "false"
        assert run.status == "FINISHED"


class TestTheMetrics:
    @asynctest
    async def test_count_the_outcomes_and_the_tokens_and_give_each_pass_rate_with_its_bounds(
        self,
    ) -> None:
        fake, reporter = setup()
        await run_with(reporter)

        # 4 cases ran to pass or fail: france, japan and rome passed, brazil failed (peru errored).
        # Their 8 trials: 5 passed. Tags: easy = france, japan; europe = france, rome; asia = japan;
        # americas and hard = brazil, peru (peru is an error, so it is left out).
        assert latest_metrics(only_run(fake)) == {
            "cases.pass": 3,
            "cases.fail": 1,
            "cases.error": 1,
            "cases.skip": 1,
            "cases.xfail": 0,
            "cases.xpass": 0,
            "checks.pass": 1,
            "checks.fail": 0,
            "checks.error": 1,
            "checks.skip": 0,
            "tokens.input": 90,
            "tokens.output": 45,
            **rate_metrics("cases", 3, 4),
            **rate_metrics("trials", 5, 8),
            **rate_metrics("tag.easy.cases", 2, 2),
            **rate_metrics("tag.easy.trials", 3, 4),
            **rate_metrics("tag.europe.cases", 2, 2),
            **rate_metrics("tag.europe.trials", 4, 4),
            **rate_metrics("tag.asia.cases", 1, 1),
            **rate_metrics("tag.asia.trials", 1, 2),
            **rate_metrics("tag.americas.cases", 0, 1),
            **rate_metrics("tag.americas.trials", 0, 2),
            **rate_metrics("tag.hard.cases", 0, 1),
            **rate_metrics("tag.hard.trials", 0, 2),
        }

    @asynctest
    async def test_use_the_95_percent_wilson_interval_of_trialkit_core(self) -> None:
        fake, reporter = setup()
        await run_with(reporter)

        metrics = latest_metrics(only_run(fake))

        # The Wilson interval of 3 of 4: from 0.3006 to 0.9544.
        assert metrics["cases.pass_rate"] == 0.75
        assert metrics["cases.pass_rate.low"] == pytest.approx(0.3006, abs=1e-4)
        assert metrics["cases.pass_rate.high"] == pytest.approx(0.9544, abs=1e-4)

    @asynctest
    async def test_have_the_time_of_the_end_of_the_run_and_the_step_zero(self) -> None:
        fake, reporter = setup()
        events, _ = await run_with(reporter)
        stamp = millis(event_of(events, "RunCompleted")["time"])

        metrics = only_run(fake).metrics

        assert len(metrics) > 40
        assert all(m["timestamp"] == stamp and m["step"] == 0 for m in metrics)

    @asynctest
    async def test_are_the_same_when_the_cases_run_at_the_same_time(self) -> None:
        serial_fake, serial = setup()
        await run_with(serial)
        parallel_fake, parallel = setup()
        await run_with(parallel, capitals(), concurrency=4)

        assert latest_metrics(only_run(parallel_fake)) == latest_metrics(only_run(serial_fake))

    @asynctest
    async def test_leave_out_a_rate_over_no_case(self) -> None:
        fake, reporter = setup()
        skipped = EvalDefinition(
            name="skipped",
            dataset=Dataset(id="s", cases=[EvalCase("x", "x", "x", tags=("t",), skip="later")]),
            task=lambda text, ctx: text,
            scorers=[exact],
        )

        await run_with(reporter, skipped)

        metrics = latest_metrics(only_run(fake))
        assert metrics["cases.skip"] == 1
        assert [key for key in metrics if "pass_rate" in key] == []

    @asynctest
    async def test_use_a_tag_in_a_key_that_mlflow_accepts_and_count_tags_that_share_a_key_once(
        self,
    ) -> None:
        fake, reporter = setup()
        odd = passing(
            "odd",
            [
                ("x", ["a+", "c++/edge case"], False),
                ("y", ["a*"], True),
                ("z", ["a+", "a*", "(draft)", "naïve"], False),
            ],
        )

        _, result = await run_with(reporter, odd)

        # The fake refuses a key that the real server refuses: a bad key is a reporter error.
        assert result.reporter_errors == ()
        metrics = latest_metrics(only_run(fake))
        # `a+` and `a*` both become `a_`: x, y and z are in the group, z once.
        assert metrics["tag.a_.cases.pass_rate"] == pytest.approx(2 / 3, abs=1e-10)
        assert metrics["tag.c___edge case.cases.pass_rate"] == 1
        assert metrics["tag._draft_.cases.pass_rate"] == 1
        assert metrics["tag.na_ve.cases.pass_rate"] == 1

    @asynctest
    async def test_are_all_finite_numbers(self) -> None:
        fake, reporter = setup()
        await run_with(reporter)
        assert all(math.isfinite(m["value"]) for m in only_run(fake).metrics)


class TestTheLabels:
    @asynctest
    async def test_become_tags_under_keys_that_mlflow_accepts(self) -> None:
        fake, reporter = setup()
        labels = {"git commit": "abc", "ci/job": "7", "a:b": "x", "naïve": "y", "日本語": "z"}

        _, result = await run_with(reporter, capitals(), labels=labels)

        assert result.reporter_errors == ()
        tags = run_summary(only_run(fake))["tags"]
        assert tags["trialkit.label.git commit"] == "abc"
        assert (
            tags[
                "trialkit.label.ci_job_h"
                "db70b9458b375c161d1ca4e55c0d0a66ef5eb697395f6623f7b3262d2b3eb679"
            ]
            == "7"
        )
        assert (
            tags[
                "trialkit.label.a_b_h"
                "8cc857235146d02d55ac3ff3445acdb9b205e03846a9490826933a1a6e1f433e"
            ]
            == "x"
        )
        assert (
            tags[
                "trialkit.label.na_ve_h"
                "ec69c2a3cbd79ae0cdde0423441b146fcf07e2bf96bbd5be8a1d8ec1d65a6faf"
            ]
            == "y"
        )
        assert (
            tags[
                "trialkit.label.____h"
                "d2b94e6e664483bbf04d80902abc235527ab68cecf488e8abe22112a6dd62bd4"
            ]
            == "z"
        )

    @asynctest
    async def test_are_all_on_the_run_when_there_are_more_than_one_call_takes(self) -> None:
        fake, reporter = setup()
        labels = {f"l{i}": f"v{i}" for i in range(120)}

        _, result = await run_with(reporter, capitals(), labels=labels)

        # The fake refuses a call with more than 100 tags, so this also proves that none went out.
        assert result.reporter_errors == ()
        run = only_run(fake)
        assert {
            key: value for key, value in run.tags.items() if key.startswith("trialkit.label.")
        } == {f"trialkit.label.{key}": value for key, value in labels.items()}
        assert len(body_of(calls_to(fake, "POST", CREATE)[0])["tags"]) == 100


class TestTheAssessments:
    @asynctest
    async def test_go_to_the_traced_trials_only_one_for_each_score_and_one_for_each_error(
        self,
    ) -> None:
        fake, reporter = setup()
        await run_with(reporter)

        traces = sorted(item.trace_id for item in fake.assessments)

        # france, japan and brazil: 2 trials x 2 scorers. peru: 1 trial in error. rome has no trace.
        expected = [
            f"tr-{case}-{trial}"
            for case in ("france", "japan", "brazil")
            for trial in (1, 2)
            for _ in range(2)
        ] + ["tr-peru-1"]
        assert traces == sorted(expected)

    @asynctest
    async def test_use_the_score_value_and_the_reason_the_scorer_as_the_source_and_the_case(
        self,
    ) -> None:
        fake, reporter = setup()
        events, _ = await run_with(reporter)
        run_id = event_of(events, "RunStarted")["runId"]
        trial = next(
            e
            for e in events
            if e["type"] == "TrialCompleted" and e["caseId"] == "japan" and e["trial"] == 1
        )

        found = next(
            item
            for item in fake.assessments
            if item.trace_id == "tr-japan-1" and item.assessment["assessment_name"] == "exact"
        )

        assert found.assessment == {
            "assessment_name": "exact",
            "trace_id": "tr-japan-1",
            "create_time": trial["time"],
            "last_update_time": trial["time"],
            "source": {"source_type": "CODE", "source_id": "exact@1"},
            "feedback": {"value": 0},
            "rationale": "expected Tokyo, got wrong",
            "metadata": {
                "mlflow.assessment.sourceRunId": "run-1",
                "trialkit.run_id": run_id,
                "trialkit.case_id": "japan",
                "trialkit.trial": "1",
                "trialkit.pass": "false",
            },
        }

    @asynctest
    async def test_have_no_rationale_when_the_score_has_no_reason(self) -> None:
        fake, reporter = setup()
        await run_with(reporter)

        found = next(
            item
            for item in fake.assessments
            if item.trace_id == "tr-france-1" and item.assessment["assessment_name"] == "exact"
        )

        assert found.assessment["feedback"] == {"value": 1}
        assert "rationale" not in found.assessment

    @asynctest
    async def test_have_the_source_type_code_for_a_scorer_and_llm_judge_for_a_judge(self) -> None:
        fake, reporter = setup()
        await run_with(reporter)

        def sources(name: str) -> list[Any]:
            return [
                item.assessment["source"]
                for item in fake.assessments
                if item.assessment["assessment_name"] == name
            ]

        assert {tuple(s.items()) for s in sources("exact")} == {
            (("source_type", "CODE"), ("source_id", "exact@1"))
        }
        assert {tuple(s.items()) for s in sources("politeness")} == {
            (("source_type", "LLM_JUDGE"), ("source_id", "politeness@rubric@1"))
        }
        judged = next(
            i for i in fake.assessments if i.assessment["assessment_name"] == "politeness"
        )
        assert judged.assessment["rationale"] == "polite"
        assert judged.assessment["feedback"] == {"value": 1}

    @asynctest
    async def test_hold_the_error_of_a_trial_in_error_and_no_value(self) -> None:
        fake, reporter = setup()
        events, _ = await run_with(reporter)
        run_id = event_of(events, "RunStarted")["runId"]

        errors = [item for item in fake.assessments if item.trace_id == "tr-peru-1"]

        assert len(errors) == 1
        assessment = errors[0].assessment
        assert assessment["assessment_name"] == "trialkit_error"
        assert assessment["source"] == {
            "source_type": "CODE",
            "source_id": f"trialkit-core@{event_of(events, 'RunStarted')['library']['version']}",
        }
        feedback = assessment["feedback"]
        assert feedback["value"] is None
        assert feedback["error"]["error_code"] == "ConnectionError"
        assert feedback["error"]["error_message"] == "upstream unavailable"
        trial = next(
            event
            for event in events
            if event["type"] == "TrialCompleted" and event["caseId"] == "peru"
        )
        stack = trial["error"]["stack"]
        sent_stack = feedback["error"]["stack_trace"]
        assert sent_stack
        assert stack.startswith(sent_stack)
        assert len(sent_stack.encode("utf-16-le", "surrogatepass")) <= 2000
        if len(sent_stack) < len(stack):
            assert (
                len((sent_stack + stack[len(sent_stack)]).encode("utf-16-le", "surrogatepass"))
                > 2000
            )
        assert metadata_of(errors[0]) == {
            "mlflow.assessment.sourceRunId": "run-1",
            "trialkit.run_id": run_id,
            "trialkit.case_id": "peru",
            "trialkit.trial": "1",
        }

    @asynctest
    async def test_keep_the_dot_in_the_name_of_a_scorer_mlflow_has_no_rule_against_it(self) -> None:
        fake, reporter = setup()

        async def task(text: str, ctx: TrialContext) -> str:
            ctx.trace_id = "tr-dotted"
            return text

        @scorer(name="exact.v2", version="1")
        def dotted(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
            return ScoreValue(1.0, passed=True)

        definition = EvalDefinition(
            name="dotted",
            dataset=Dataset(id="d", cases=[EvalCase("a", "right", "right")]),
            task=task,
            scorers=[dotted],
        )

        _, result = await run_with(reporter, definition)

        assert result.reporter_errors == ()
        assessment = fake.assessments[0].assessment
        assert assessment["assessment_name"] == "exact.v2"
        assert assessment["source"]["source_id"] == "exact.v2@1"

    @asynctest
    async def test_are_sent_after_the_run_is_finished_so_the_run_does_not_wait_for_a_trace(
        self,
    ) -> None:
        fake, reporter = setup()
        await run_with(reporter)

        assert sequence_of(fake) == [
            "runs/create",
            "runs/log-batch",
            "runs/log-batch",
            "runs/update",
            *["assessment"] * 13,
        ]

    @asynctest
    async def test_go_on_after_one_that_fails_and_report_all_of_them_in_one_error_at_the_end(
        self,
    ) -> None:
        fake = FakeMlflow(experiments=[("7", "evals")], traces=["tr-france-1"])
        reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=fake.transport)

        _, result = await run_with(reporter)

        run = only_run(fake)
        assert run.status == "FINISHED"
        assert latest_metrics(run)["cases.pass"] == 3
        # The server refused 11 of the 13 assessments. Each one was sent, and one error says so.
        assert len(calls_to(fake, "POST", "/api/3.0/mlflow/traces/tr-peru-1/assessments")) == 1
        assert len([call for call in fake.calls if "/assessments" in call.path]) == 13
        assert [item.trace_id for item in fake.assessments] == ["tr-france-1", "tr-france-1"]
        assert len(result.reporter_errors) == 1
        message = result.reporter_errors[0].message
        assert "11 of 13 assessments were not sent" in message
        assert "POST /api/3.0/mlflow/traces/tr-france-2/assessments returned 404" in message

    @asynctest
    async def test_stop_when_the_server_does_not_answer_because_every_other_request_would_wait(
        self,
    ) -> None:
        fake = FakeMlflow(experiments=[("7", "evals")])
        attempts = 0

        def transport(request: Any) -> Any:
            nonlocal attempts
            if "/assessments" not in request.url:
                return fake.transport(request)
            attempts += 1
            raise ConnectionRefusedError("refused")

        reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=transport)

        _, result = await run_with(reporter)

        assert attempts == 1
        assert only_run(fake).status == "FINISHED"
        assert len(result.reporter_errors) == 1
        message = result.reporter_errors[0].message
        assert "13 of 13 assessments were not sent" in message
        assert "/assessments failed: transport failed" in message
        assert "refused" not in message

    @asynctest
    async def test_send_no_assessment_when_no_trial_has_a_trace(self) -> None:
        fake, reporter = setup()

        await run_with(reporter, passing("untraced", [("a", [], False), ("b", [], False)]))

        assert fake.assessments == []
        assert not [call for call in fake.calls if "/assessments" in call.path]
