"""Pin waits, interruption attribution and model timing with the TypeScript fixtures."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    Pcm16,
    Scorer,
    SpeechSegment,
    TokenUsage,
    TranscriptionClient,
    TranscriptionReply,
    from_transcription_function,
    run_eval,
)
from evalmany.scorers.audio import VoiceEvidence, VoiceTurn, turn_taking_naturalness

from .support import read_fixture, score

ROWS = read_fixture("turn-taking-naturalness.json")


def segments(spans: list[list[int]]) -> list[SpeechSegment]:
    return [SpeechSegment(start_ms=start, end_ms=end) for start, end in spans]


def timeline(row: dict[str, Any]) -> VoiceEvidence:
    source = row.get("turns")
    if source is None:
        source = []
        for index, wait in enumerate(row.get("waits", [])):
            start = index * 10_000
            source.extend(
                (
                    {"id": f"c{index + 1}", "role": "caller", "spans": [[start, start + 300]]},
                    {
                        "id": f"r{index + 1}",
                        "role": "assistant",
                        "spans": [[start + 300 + wait, start + 700 + wait]],
                    },
                )
            )
    turns: list[VoiceTurn] = []
    for item in source:
        turn = VoiceTurn(id=item["id"], role=item["role"])
        if "startMs" in item:
            turn["start_ms"] = item["startMs"]
        if "endMs" in item:
            turn["end_ms"] = item["endMs"]
        if "spans" in item:
            turn["speech_segments"] = segments(item["spans"])
        if "sample" in item:
            sample = item["sample"]
            turn["audio"] = (
                None
                if sample is None
                else Pcm16(pcm=bytes((sample,)) * 2000, channels=1, sample_rate_hz=1000)
            )
        turns.append(turn)
    return VoiceEvidence(turns=turns)


def model_for(
    outcomes: dict[str, list[list[int]] | None] | None, calls: list[int]
) -> TranscriptionClient | None:
    if outcomes is None:
        return None

    def transcribe(clip: Pcm16) -> TranscriptionReply:
        sample = clip.pcm[0]
        calls.append(sample)
        spans = outcomes[str(sample)]
        return TranscriptionReply(
            "private recognized words", None if spans is None else segments(spans), TokenUsage(7, 0)
        )

    return from_transcription_function("local:timing", transcribe)


@pytest.mark.parametrize("row", ROWS["scores"], ids=lambda row: row["id"])
def test_scores_turn_taking(row: dict[str, Any]) -> None:
    calls: list[int] = []
    threshold = row.get("threshold", 0.5)
    options = {"threshold": threshold} if "threshold" in row else {}
    scorer: Scorer[object, VoiceEvidence, object] = turn_taking_naturalness(
        model=model_for(row.get("model"), calls), **options
    )
    result = score(scorer, timeline(row))
    eligible, passed = row["eligible"], row["passed"]
    assert (result.value, result.passed) == (passed / eligible if eligible else 0, row["pass"])
    data = result.data
    assert data is not None
    assert (data["eligible"], data["passed"], data["threshold"]) == (eligible, passed, threshold)
    assert data["eventCount"] == len(row["events"])
    assert len(data["events"]) == len(row["events"])
    for got, want in zip(data["events"], row["events"], strict=True):
        assert {key: got[key] for key in want} == want
    if "components" in row:
        assert {key: data["componentEligible"][key] for key in row["components"]} == row[
            "components"
        ]
    if "timingSources" in row:
        assert data["timingSources"] == row["timingSources"]
    if "model" in row:
        assert data["modelId"] == "local:timing"
    assert "private recognized words" not in json.dumps(data)
    assert calls == row.get("calls", [])


@pytest.mark.parametrize("row", ROWS["errors"], ids=lambda row: row["id"])
def test_classifies_turn_taking_evidence(row: dict[str, Any]) -> None:
    calls: list[int] = []
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="turn-taking evidence",
                dataset=Dataset(cases=[EvalCase("call", "call")]),
                task=lambda case_id: case_id,
                scorers=[
                    turn_taking_naturalness(
                        model=model_for(row.get("model"), calls), output=lambda _: timeline(row)
                    )
                ],
            )
        )
    )
    trial = result.cases[0].trials[0]
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", row["class"], ())
    assert trial.usage == (None if row["class"] == "misuse" else TokenUsage(7, 0))
    assert calls == row["calls"]


def test_counts_omitted_flags_against_all_eligible_replies() -> None:
    cap = ROWS["eventCap"]
    result = score(
        turn_taking_naturalness(), timeline({"waits": [cap["delayMs"]] * cap["replies"]})
    )
    assert (result.value, result.passed) == (0, False)
    assert result.data is not None
    assert result.data["eligible"] == result.data["eventCount"] == cap["replies"]
    assert [event["id"] for event in result.data["events"]] == [
        f"r{i + 1}" for i in range(cap["maxEvents"])
    ]


@pytest.mark.parametrize("limit", [-0.01, 1.01, float("nan"), float("inf"), True])
def test_refuses_invalid_threshold_at_construction(limit: float) -> None:
    with pytest.raises((TypeError, ValueError), match="threshold"):
        turn_taking_naturalness(threshold=limit)
