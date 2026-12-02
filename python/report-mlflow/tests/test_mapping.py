"""Tests of the mapping from events to MLflow tags, params, metrics and assessments.

They mirror `mapping.test.ts`. The files in `spec/fixtures/mlflow` pin the same mapping across the
two languages; these tests name each rule.
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

from trialkit.core import RunCompleted, RunStarted, ScoreEvent, TrialCompleted
from trialkit.core.internal import utf16_order
from trialkit.report_mlflow import _mapping as mapping_module
from trialkit.report_mlflow._mapping import (
    RateTally,
    _cut,
    _short_hash,
    assessments_of,
    completion_tags,
    judge_of,
    judge_params,
    key_segment,
    millis,
    run_metrics,
    run_params,
    run_tags,
    safe_key,
    utf16_length,
)

BASE: dict[str, Any] = {"schemaVersion": 1, "runId": "run-a", "time": "2026-01-01T00:00:00.000Z"}


def started(**overrides: Any) -> RunStarted:
    event = {
        **BASE,
        "type": "RunStarted",
        "evalName": "demo",
        "dataset": {"id": "d1", "hash": f"sha256:{'0' * 64}", "size": 2},
        "library": {"name": "trialkit-core", "version": "1.2.3"},
        "policy": {"trials": 1, "verdict": "all", "earlyStop": True, "errorRetries": 0},
        "labels": {},
        **overrides,
    }
    return cast("RunStarted", event)


def completed(**summary: Any) -> RunCompleted:
    event = {
        **BASE,
        "type": "RunCompleted",
        "summary": {
            "cases": {"pass": 0, "fail": 0, "error": 0, "skip": 0, "xfail": 0, "xpass": 0},
            "checks": {"pass": 0, "fail": 0, "error": 0, "skip": 0},
            "ok": True,
            "durationMs": 1,
            "usage": {"inputTokens": 0, "outputTokens": 0},
            **summary,
        },
    }
    return cast("RunCompleted", event)


def trial(**overrides: Any) -> TrialCompleted:
    event = {
        **BASE,
        "type": "TrialCompleted",
        "caseId": "c",
        "trial": 1,
        "outcome": "pass",
        "scores": [],
        "durationMs": 1,
        **overrides,
    }
    return cast("TrialCompleted", event)


def score(**overrides: Any) -> ScoreEvent:
    return cast("ScoreEvent", {"name": "s", "version": "1", "value": 1, "pass": True, **overrides})


def metrics_of(tally: RateTally, event: RunCompleted | None = None) -> dict[str, Any]:
    return {m["key"]: m["value"] for m in run_metrics(tally, event or completed())}


# U+1D49C, a letter outside the basic plane: two UTF-16 code units.
ASTRAL = "\U0001d49c"


def test_config_hash_and_extended_usage_are_exported() -> None:
    tags = run_tags(started(config={"prompt": "private"}, configHash="sha256:abc"))
    assert {"key": "trialkit.config_hash", "value": "sha256:abc"} in tags
    values = metrics_of(
        RateTally(),
        completed(
            usage={
                "inputTokens": 100,
                "outputTokens": 10,
                "cachedInputTokens": 20,
                "reasoningTokens": 3,
                "cost": 0.25,
            }
        ),
    )
    assert {key: values[key] for key in ("tokens.cached", "tokens.reasoning", "cost")} == {
        "tokens.cached": 20,
        "tokens.reasoning": 3,
        "cost": 0.25,
    }


class TestSafeKey:
    @pytest.mark.parametrize(
        ("text", "key"),
        [
            ("plain", "plain"),
            ("with space", "with space"),
            ("dots.and-dashes_and_underscores", "dots.and-dashes_and_underscores"),
            ("café", "café"),
            ("日本語 123", "日本語 123"),
            ("a/b", "a_b"),
            ("a:b", "a_b"),
            ("c++", "c__"),
            ("(draft) 100%", "_draft_ 100_"),
            ("emoji 🎉", "emoji _"),
            # A combining mark is no letter: MLflow's `\w` does not match it either.
            ("e\u0301", "e_"),
            # An astral letter is a letter, and an astral emoji is one character: one `_`.
            (f"{ASTRAL}b", f"{ASTRAL}b"),
            ("", ""),
        ],
    )
    def test_turns_a_name_into_a_key_that_mlflow_accepts(self, text: str, key: str) -> None:
        assert safe_key(text) == key

    def test_replaces_a_lone_surrogate(self) -> None:
        assert safe_key("a\ud800b") == "a_b"


class TestUtf16:
    """The length, the hash and the order of a key are those of JavaScript: UTF-16 code units."""

    def test_counts_an_astral_character_as_two_units(self) -> None:
        assert utf16_length("abc") == 3
        assert utf16_length(f"a{ASTRAL}") == 3

    def test_cuts_without_splitting_a_pair_of_surrogates(self) -> None:
        assert _cut("abc", 2) == "ab"
        assert _cut("abc", 3) == "abc"
        assert _cut("abc", 0) == ""
        assert _cut(f"a{ASTRAL}b", 2) == "a"
        assert _cut(f"a{ASTRAL}b", 3) == f"a{ASTRAL}"
        assert _cut(f"a{ASTRAL}b", 4) == f"a{ASTRAL}b"

    @pytest.mark.parametrize(
        ("text", "digits"),
        [
            # The digits that the TypeScript implementation gives (see `odd-names.json`).
            ("a:b", "08bd8540"),
            ("helpful:v1", "6bb5e138"),
            ("emoji 🎊", "7f4589d1"),
            ("", "811c9dc5"),
        ],
    )
    def test_hashes_the_utf16_units_like_javascript(self, text: str, digits: str) -> None:
        assert _short_hash(text) == digits

    def test_orders_by_code_unit_not_by_code_point(self) -> None:
        # U+FF5E is above the surrogates D800-DFFF in UTF-16, but below U+1D49C as a code point.
        names = ["\uff5e", ASTRAL, "a"]
        assert sorted(names) == ["a", "\uff5e", ASTRAL]
        assert sorted(names, key=utf16_order) == ["a", ASTRAL, "\uff5e"]

    def test_hashes_a_lone_surrogate_without_failing(self) -> None:
        assert len(_short_hash("a\ud800")) == 8


class TestKeySegment:
    def test_keeps_a_name_that_is_safe_and_new(self) -> None:
        taken: set[str] = set()
        assert key_segment("model", 100, taken) == "model"
        assert taken == {"model"}

    def test_gives_a_second_name_with_the_same_safe_key_a_hash_of_its_own_name(self) -> None:
        taken: set[str] = set()
        assert key_segment("a/b", 100, taken) == "a_b"
        assert key_segment("a:b", 100, taken) == "a_b_08bd8540"
        assert len(taken) == 2

    def test_shortens_a_name_that_is_too_long_to_the_room_with_its_hash(self) -> None:
        segment = key_segment("k" * 300, 40, set())
        assert segment == f"{'k' * 31}_{_short_hash('k' * 300)}"
        assert utf16_length(segment) == 40

    def test_counts_the_room_in_utf16_units(self) -> None:
        segment = key_segment(ASTRAL * 30, 25, set())
        # 25 units: 9 for the hash, 16 for 8 letters of 2 units each.
        assert segment == f"{ASTRAL * 8}_{_short_hash(ASTRAL * 30)}"
        assert utf16_length(segment) == 25

    def test_numbers_the_segment_when_two_hashes_clash(self) -> None:
        name = "a:b"
        hash_ = _short_hash(name)
        taken = {"a_b", f"a_b_{hash_}"}
        assert key_segment(name, 100, taken) == f"a_b_{hash_}_2"

    def test_gives_the_same_key_for_the_same_names_in_every_run(self) -> None:
        def keys() -> list[str]:
            taken: set[str] = set()
            return [key_segment(name, 100, taken) for name in ("a/b", "a:b", "a|b")]

        assert keys() == keys()
        assert len(set(keys())) == 3


class TestMillis:
    def test_reads_an_rfc_3339_time_with_milliseconds(self) -> None:
        assert millis("2026-01-01T00:00:00.250Z") == 1767225600250

    def test_reads_a_time_without_a_fraction_and_with_a_lower_case_z(self) -> None:
        assert millis("2026-01-01T00:00:05Z") == 1767225605000
        assert millis("2026-01-01t00:00:05z") == 1767225605000

    @pytest.mark.parametrize(
        ("text", "ms"),
        [
            ("2026-01-01T02:00:00.000+02:00", 1767225600000),
            ("2025-12-31T19:00:00.000-05:00", 1767225600000),
            ("2026-01-01T05:30:00Z", 1767225600000 + 19_800_000),
            ("2026-01-01T00:00:00.1234567Z", 1767225600123),
            ("2026-01-01T00:00:00.5Z", 1767225600500),
            ("2024-02-29T23:59:59.999Z", 1709251199999),
            ("1969-12-31T23:59:59.000Z", -1000),
        ],
    )
    def test_reads_an_offset_and_a_fraction_of_any_length(self, text: str, ms: int) -> None:
        assert millis(text) == ms

    @pytest.mark.parametrize(
        "text",
        [
            "not a time",
            "",
            "2026-01-01",
            "2026-01-01T00:00:00",
            "2026-02-30T00:00:00Z",
            "2026-01-01T24:00:00Z",
            "2026-01-01T00:60:00Z",
            "2026-01-01T00:00:00+25:00",
        ],
    )
    def test_gives_the_current_time_for_text_that_is_no_time(
        self, text: str, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            mapping_module, "time", SimpleNamespace(time_ns=lambda: 1_767_225_600_123_456_789)
        )
        assert millis(text) == 1_767_225_600_123


class TestRunTagsAndParams:
    def test_turns_each_label_into_a_tag_and_refuses_no_label_key(self) -> None:
        tags = run_tags(started(labels={"model": "m", "ci/job": "7"}))

        assert tags[3:] == [
            {"key": "trialkit.label.model", "value": "m"},
            {
                "key": (
                    "trialkit.label.ci_job_h"
                    "db70b9458b375c161d1ca4e55c0d0a66ef5eb697395f6623f7b3262d2b3eb679"
                ),
                "value": "7",
            },
        ]

    def test_has_the_eval_the_run_id_and_the_dataset_hash_first(self) -> None:
        assert run_tags(started()) == [
            {"key": "trialkit.eval", "value": "demo"},
            {"key": "trialkit.run_id", "value": "run-a"},
            {"key": "trialkit.dataset.hash", "value": f"sha256:{'0' * 64}"},
        ]

    def test_keeps_two_labels_apart_when_their_keys_become_the_same_tag(self) -> None:
        labels = {"a/b": "1", "a:b": "2"}

        tags = run_tags(started(labels=labels))[3:]

        assert tags[0] == {
            "key": (
                "trialkit.label.a_b_h"
                "f5effa31772a3689cb116700c569f4b72d765290968f099016a899ab6c1e4ee3"
            ),
            "value": "1",
        }
        assert tags[1] == {
            "key": (
                "trialkit.label.a_b_h"
                "8cc857235146d02d55ac3ff3445acdb9b205e03846a9490826933a1a6e1f433e"
            ),
            "value": "2",
        }
        assert run_tags(started(labels=labels))[3:] == tags

    def test_shortens_the_key_of_a_label_with_a_long_name_and_keeps_two_long_names_apart(
        self,
    ) -> None:
        labels = {f"{'k' * 300}1": "x", f"{'k' * 300}2": "y"}

        keys = [tag["key"] for tag in run_tags(started(labels=labels))[3:]]

        assert len(set(keys)) == 2
        assert all(utf16_length(key) <= 250 for key in keys)

    @pytest.mark.parametrize(
        ("verdict", "text"),
        [("all", "all"), ("majority", "majority"), ({"atLeast": 3}, "atLeast:3")],
    )
    def test_writes_the_verdict_as_text(self, verdict: Any, text: str) -> None:
        policy = {"trials": 5, "verdict": verdict, "earlyStop": False, "errorRetries": 2}

        params = {p["key"]: p["value"] for p in run_params(started(policy=policy))}

        assert params["policy.verdict"] == text
        assert params["policy.trials"] == "5"
        assert params["policy.earlyStop"] == "false"
        assert params["policy.errorRetries"] == "2"

    def test_writes_a_flag_as_true_or_false_like_javascript_and_not_as_python(self) -> None:
        policy = {"trials": 1, "verdict": "all", "earlyStop": True, "errorRetries": 0}
        params = {p["key"]: p["value"] for p in run_params(started(policy=policy))}
        assert params["policy.earlyStop"] == "true"
        assert {t["key"]: t["value"] for t in completion_tags(completed(ok=True))} == {
            "trialkit.ok": "true"
        }

    def test_has_the_dataset_and_the_library(self) -> None:
        params = {p["key"]: p["value"] for p in run_params(started())}
        assert params["dataset.id"] == "d1"
        assert params["library.name"] == "trialkit-core"
        assert params["library.version"] == "1.2.3"

    def test_sets_stopped_by_only_for_a_run_that_stopped_early(self) -> None:
        assert completion_tags(completed(ok=False)) == [{"key": "trialkit.ok", "value": "false"}]
        assert completion_tags(completed(ok=False, stoppedBy="tokenBudget")) == [
            {"key": "trialkit.ok", "value": "false"},
            {"key": "trialkit.stopped_by", "value": "tokenBudget"},
        ]


class TestJudge:
    def test_reads_the_template_the_prompt_hash_and_the_model_and_leaves_the_reply_model(
        self,
    ) -> None:
        data = {"judge": {"model": "m", "replyModel": "r", "template": "t@1", "promptHash": "h"}}

        assert judge_of(score(data=data)) == {"model": "m", "template": "t@1", "promptHash": "h"}

    def test_keeps_the_fields_that_are_text_and_leaves_the_others(self) -> None:
        data = {"judge": {"model": "m", "template": 7, "promptHash": None}}

        assert judge_of(score(data=data)) == {"model": "m"}

    def test_finds_a_judge_without_fields_in_an_object(self) -> None:
        # Such a score is from a judge: its param list is empty.
        assert judge_of(score(data={"judge": {}})) == {}

    @pytest.mark.parametrize(
        "data",
        [None, "judge", {"judge": True}, {"judge": []}, {"judge": "gpt"}, {"other": {}}, [], 3],
    )
    def test_finds_no_judge_in_other_data(self, data: Any) -> None:
        assert judge_of(score(data=data)) is None

    def test_finds_no_judge_in_a_score_without_data(self) -> None:
        assert judge_of(score()) is None

    def test_names_each_param_after_the_scorer_and_makes_its_name_safe_for_mlflow(self) -> None:
        params = judge_params({"tone/v2": {"model": "m", "template": "t@1"}})

        assert params == [
            {
                "key": (
                    "judge.tone_v2_h"
                    "445de51665ae4079b82e3a3b6c00d049924a0d2b8f4ea1bf5f6ee1221554f25a.model"
                ),
                "value": "m",
            },
            {
                "key": (
                    "judge.tone_v2_h"
                    "445de51665ae4079b82e3a3b6c00d049924a0d2b8f4ea1bf5f6ee1221554f25a.template"
                ),
                "value": "t@1",
            },
        ]

    def test_keeps_two_scorers_apart_when_their_names_become_the_same_key(self) -> None:
        judges = {"helpful/v1": {"model": "m"}, "helpful:v1": {"model": "n"}}

        params = judge_params(judges)

        assert params[0] == {
            "key": (
                "judge.helpful_v1_h"
                "3a95f1e455b005ea4b6436520079b4b29526a48832d91f3d2a7ba1c7b326cacb.model"
            ),
            "value": "m",
        }
        assert params[1] == {
            "key": (
                "judge.helpful_v1_h"
                "e32ccc7903b4ff4c29ada89629d8ef7aee18b0ff797b2732a137059f2aa8c156.model"
            ),
            "value": "n",
        }
        assert judge_params(judges) == params

    def test_a_judge_without_fields_does_not_change_another_judge_key(self) -> None:
        params = judge_params({"a/b": {}, "a:b": {"model": "m"}})
        assert params == [
            {
                "key": (
                    "judge.a_b_h"
                    "8cc857235146d02d55ac3ff3445acdb9b205e03846a9490826933a1a6e1f433e.model"
                ),
                "value": "m",
            }
        ]
        assert params == judge_params({"a:b": {"model": "m"}})

    def test_shortens_the_key_of_a_scorer_with_a_long_name_and_keeps_two_long_names_apart(
        self,
    ) -> None:
        judges = {
            f"{'a' * 300}1": {"model": "m", "promptHash": "h"},
            f"{'a' * 300}2": {"model": "n", "promptHash": "i"},
        }

        keys = [param["key"] for param in judge_params(judges)]

        assert len(keys) == 4
        assert len(set(keys)) == 4
        assert all(utf16_length(key) <= 250 for key in keys)


class TestRunMetrics:
    def test_leaves_the_tokens_out_when_the_writer_of_the_events_left_them_out(self) -> None:
        # The event schema leaves `usage` optional. This is an event from another implementation.
        event = completed()
        del event["summary"]["usage"]

        keys = list(metrics_of(RateTally(), event))

        assert "cases.pass" in keys
        assert not any(key.startswith("tokens.") for key in keys)

    def test_keeps_a_token_count_that_is_there_and_leaves_the_one_that_is_not(self) -> None:
        metrics = metrics_of(RateTally(), completed(usage={"inputTokens": 5}))

        assert metrics["tokens.input"] == 5
        assert "tokens.output" not in metrics

    def test_counts_the_outcomes_and_the_tokens_in_the_order_of_the_summary(self) -> None:
        event = completed(
            cases={"pass": 3, "fail": 1, "error": 0, "skip": 0, "xfail": 0, "xpass": 0},
            checks={"pass": 1, "fail": 0, "error": 0, "skip": 0},
            usage={"inputTokens": 7, "outputTokens": 9},
        )

        keys = [m["key"] for m in run_metrics(RateTally(), event)]

        assert keys == [
            *(f"cases.{o}" for o in ("pass", "fail", "error", "skip", "xfail", "xpass")),
            *(f"checks.{o}" for o in ("pass", "fail", "error", "skip")),
            "tokens.input",
            "tokens.output",
        ]
        assert metrics_of(RateTally(), event)["tokens.output"] == 9

    def test_uses_the_time_of_the_end_of_the_run_and_the_step_zero(self) -> None:
        tally = RateTally()
        tally.add("pass", 1, 0)
        metrics = run_metrics(tally, completed())

        assert {(m["timestamp"], m["step"]) for m in metrics} == {(1767225600000, 0)}

    def test_counts_a_case_that_ended_in_xfail_or_xpass_in_no_rate(self) -> None:
        tally = RateTally()
        for outcome in ("pass", "xfail", "xpass", "skip", "error"):
            tally.add(outcome, 1, 0, ("t",))
        metrics = metrics_of(tally)

        assert metrics["cases.pass_rate"] == 1
        assert metrics["trials.pass_rate"] == 1
        assert metrics["tag.t.cases.pass_rate"] == 1

    def test_has_a_rate_with_its_95_percent_wilson_bounds(self) -> None:
        tally = RateTally()
        for _ in range(3):
            tally.add("pass", 1, 0)
        tally.add("fail", 0, 1)
        metrics = metrics_of(tally)

        assert metrics["cases.pass_rate"] == 0.75
        # The Wilson interval of 3 of 4: from 0.3006 to 0.9544.
        assert metrics["cases.pass_rate.low"] == pytest.approx(0.3006, abs=1e-4)
        assert metrics["cases.pass_rate.high"] == pytest.approx(0.9544, abs=1e-4)

    def test_leaves_out_a_rate_over_no_case(self) -> None:
        tally = RateTally()
        tally.add("skip", 0, 0, ("t",))
        metrics = metrics_of(tally)

        assert not [key for key in metrics if "pass_rate" in key]

    def test_counts_tags_that_share_a_key_once_and_uses_a_key_that_mlflow_accepts(self) -> None:
        tally = RateTally()
        tally.add("pass", 1, 0, ("a+", "c++/edge case"))
        tally.add("fail", 0, 1, ("a*",))
        tally.add("pass", 1, 0, ("a+", "a*", "(draft)", "naïve"))
        metrics = metrics_of(tally)

        # `a+` and `a*` both become `a_`: the three cases are in the group, the third once.
        assert metrics["tag.a_.cases.pass_rate"] == pytest.approx(2 / 3, abs=1e-10)
        assert metrics["tag.c___edge case.cases.pass_rate"] == 1
        assert metrics["tag._draft_.cases.pass_rate"] == 1
        assert metrics["tag.naïve.cases.pass_rate"] == 1

    def test_orders_the_tags_by_their_keys_in_utf16_units_as_javascript_does(self) -> None:
        # U+FF21 is a letter in the BMP, above the surrogates. U+1D49C is a letter outside the BMP:
        # its first UTF-16 unit is D835. By code point U+FF21 comes first, by UTF-16 unit U+1D49C
        # does.
        tally = RateTally()
        for key in ("\uff21", ASTRAL, "a"):
            tally.add("pass", 1, 0, (key,))
        keys = [m["key"] for m in run_metrics(tally, completed())]

        tags = [
            key.split(".")[1]
            for key in keys
            if key.startswith("tag.") and key.endswith("cases.pass_rate")
        ]
        assert tags == ["a", ASTRAL, "\uff21"]

    def test_shortens_the_metric_names_of_a_long_case_tag_and_keeps_two_long_tags_apart(
        self,
    ) -> None:
        tally = RateTally()
        for suffix in ("1", "2"):
            tally.add("pass", 1, 0, (f"{'t' * 300}{suffix}",))
        keys = [m["key"] for m in run_metrics(tally, completed())]

        assert len([key for key in keys if key.startswith("tag.")]) == 12
        assert len(set(keys)) == len(keys)
        assert all(utf16_length(key) <= 250 for key in keys)

    def test_stores_one_counter_for_repeated_spellings_of_a_sanitized_tag(self) -> None:
        tally = RateTally()
        for _ in range(16):
            tally.add("pass", 2, 1, ("a+", "a*"))
        assert list(tally.groups) == ["a_"]
        group = tally.groups["a_"]
        assert (group.case_passes, group.case_n, group.trial_passes, group.trial_n) == (
            16,
            16,
            32,
            48,
        )

    @pytest.mark.parametrize("reverse", [False, True])
    def test_reserves_skipped_tag_keys_in_both_completion_orders(self, *, reverse: bool) -> None:
        path = Path(__file__).resolve().parents[3] / "spec/fixtures/mlflow-rate-groups.json"
        fixture = json.loads(path.read_text("utf-8"))
        rows = [
            ("skip", 0, 0, (fixture["skippedTag"],)),
            ("pass", 1, 0, (fixture["passingTag"],)),
        ]
        tally = RateTally()
        for row in reversed(rows) if reverse else rows:
            tally.add(*row)
        prefix = f"tag.{fixture['emittedSegment']}."
        grouped = {key: value for key, value in metrics_of(tally).items() if key.startswith("tag.")}
        assert list(grouped) == [
            f"{prefix}{kind}.pass_rate{part}"
            for kind in ("cases", "trials")
            for part in ("", ".low", ".high")
        ]
        assert [value for key, value in grouped.items() if key.endswith(".pass_rate")] == [
            fixture["caseRate"],
            fixture["trialRate"],
        ]

    def test_leaves_out_a_value_that_is_no_finite_number(self) -> None:
        metrics = metrics_of(
            RateTally(), completed(usage={"inputTokens": float("inf"), "outputTokens": 1})
        )

        assert "tokens.input" not in metrics
        assert metrics["tokens.output"] == 1


class TestAssessmentsOf:
    RUN = ("m1", "trialkit-core@1.2.3")

    def test_cuts_a_stack_trace_at_1000_characters_as_mlflow_does(self) -> None:
        error = {"name": "Error", "message": "boom", "stack": "Error: boom\n" + "at x\n" * 1000}

        (assessment,) = assessments_of(trial(outcome="error", error=error), "tr-1", *self.RUN)

        feedback = assessment.body["assessment"]["feedback"]
        assert feedback == {
            "value": None,
            "error": {
                "error_code": "Error",
                "error_message": "boom",
                "stack_trace": error["stack"][:1000],
            },
        }
        assert len(feedback["error"]["stack_trace"]) == 1000

    def test_cuts_the_stack_in_utf16_units_and_never_inside_a_pair(self) -> None:
        # 999 units, then an astral character (2 units): it does not fit, so the cut is before it.
        error = {"name": "Error", "message": "boom", "stack": "x" * 999 + ASTRAL + "y" * 10}

        (assessment,) = assessments_of(trial(outcome="error", error=error), "tr-1", *self.RUN)

        assert assessment.body["assessment"]["feedback"]["error"]["stack_trace"] == "x" * 999

    def test_leaves_the_stack_out_when_the_error_has_none(self) -> None:
        error = {"name": "TimeoutError", "message": "trial timed out after 5 ms"}

        (assessment,) = assessments_of(trial(outcome="error", error=error), "tr-1", *self.RUN)

        assert assessment.body["assessment"]["feedback"] == {
            "value": None,
            "error": {"error_code": "TimeoutError", "error_message": "trial timed out after 5 ms"},
        }

    def test_still_reports_a_trial_in_error_when_another_writer_left_its_error_out(self) -> None:
        (assessment,) = assessments_of(trial(outcome="error"), "tr-1", *self.RUN)

        assert assessment.body["assessment"]["feedback"] == {
            "value": None,
            "error": {"error_code": "Error", "error_message": "the trial ended in error"},
        }

    def test_names_the_library_as_the_source_of_the_error_and_has_no_pass_flag(self) -> None:
        (assessment,) = assessments_of(trial(outcome="error"), "tr-1", *self.RUN)

        body = assessment.body["assessment"]
        assert body["assessment_name"] == "trialkit_error"
        assert body["source"] == {"source_type": "CODE", "source_id": "trialkit-core@1.2.3"}
        assert body["metadata"] == {
            "mlflow.assessment.sourceRunId": "m1",
            "trialkit.run_id": "run-a",
            "trialkit.case_id": "c",
            "trialkit.trial": "1",
        }

    def test_makes_none_for_a_trial_that_has_no_score(self) -> None:
        assert assessments_of(trial(outcome="pass", scores=[]), "tr-1", *self.RUN) == []

    def test_keeps_the_trace_id_of_the_trial_for_the_path_of_the_request(self) -> None:
        (assessment,) = assessments_of(trial(scores=[score()]), "tr/with slash", *self.RUN)

        assert assessment.trace_id == "tr/with slash"
        assert assessment.body["assessment"]["trace_id"] == "tr/with slash"

    def test_has_a_rationale_only_when_the_score_has_a_reason_also_an_empty_one(self) -> None:
        scores = [score(name="a"), score(name="b", reason=""), score(name="c", reason="why")]

        made = assessments_of(trial(scores=scores), "tr-1", *self.RUN)

        assert ["rationale" in item.body["assessment"] for item in made] == [False, True, True]
        assert [item.body["assessment"].get("rationale") for item in made] == [None, "", "why"]

    def test_writes_the_pass_flag_as_true_or_false_like_javascript(self) -> None:
        scores = [score(name="a", **{"pass": True}), score(name="b", **{"pass": False})]

        made = assessments_of(trial(scores=scores), "tr-1", *self.RUN)

        flags = [item.body["assessment"]["metadata"]["trialkit.pass"] for item in made]
        assert flags == ["true", "false"]

    def test_has_the_source_type_code_for_a_scorer_and_llm_judge_for_a_judge(self) -> None:
        scores = [score(name="a"), score(name="b", data={"judge": {}})]

        made = assessments_of(trial(scores=scores), "tr-1", *self.RUN)

        sources = [item.body["assessment"]["source"] for item in made]
        assert sources == [
            {"source_type": "CODE", "source_id": "a@1"},
            {"source_type": "LLM_JUDGE", "source_id": "b@1"},
        ]


def test_label_and_judge_keys_stay_stable_when_observations_reverse_or_a_sibling_is_absent() -> (
    None
):
    fixture = Path(__file__).resolve().parents[3] / "spec/fixtures/mlflow-dimension-keys.json"
    rows = json.loads(fixture.read_text("utf-8"))
    for observed in [rows, list(reversed(rows)), *[[row] for row in rows]]:
        tags = run_tags(started(labels={row["name"]: row["name"] for row in observed}))
        params = judge_params({row["name"]: {"model": row["name"]} for row in observed})
        for row in observed:
            assert next(tag["key"] for tag in tags if tag["value"] == row["name"]) == (
                f"trialkit.label.{row['label']}"
            )
            assert next(param["key"] for param in params if param["value"] == row["name"]) == (
                f"judge.{row['judge']}.model"
            )
