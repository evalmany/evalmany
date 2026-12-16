"""Pin the shared voice batch selection, cosine and reply errors."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from typing import Any

import pytest

from trialkit.core import (
    AudioEmbeddingReply,
    Dataset,
    EvalCase,
    EvalDefinition,
    Pcm16,
    TokenUsage,
    from_audio_embedding_function,
    run_eval,
)
from trialkit.scorers.audio import VoiceEvidence, VoiceTurn, voice_consistency

from .support import read_fixture, score

ROWS = read_fixture("voice-consistency.json")


def timeline(row: dict[str, Any]) -> VoiceEvidence:
    source = row.get("turns")
    if source is None:
        source = [{"id": f"r{i}", "sample": i} for i in range(1, row.get("count", 3) + 1)]
    turns: list[VoiceTurn] = []
    for item in source:
        turn = VoiceTurn(id=item["id"], role=item.get("role", "assistant"))
        if "sample" in item:
            sample = item["sample"]
            turn["audio"] = (
                None
                if sample is None
                else Pcm16(pcm=bytes((sample, 0)), channels=1, sample_rate_hz=1000)
            )
        if item.get("silent"):
            turn["speech_segments"] = []
        turns.append(turn)
    return VoiceEvidence(turns=turns)


@pytest.mark.parametrize("row", ROWS["scores"], ids=lambda row: row["id"])
def test_scores_voice_consistency(row: dict[str, Any]) -> None:
    batches: list[list[int]] = []

    def embed(clips: Sequence[Pcm16]) -> AudioEmbeddingReply:
        batches.append([clip.pcm[0] for clip in clips])
        return AudioEmbeddingReply(row.get("vectors", [[1, 2]] * len(clips)))

    model = from_audio_embedding_function("local:voice", embed)
    result = score(voice_consistency(model=model, threshold=row["threshold"]), timeline(row))
    count = row.get("count", 3)
    assert result.value == pytest.approx(row["value"], abs=1e-12)
    assert result.passed is row["pass"]
    data: dict[str, Any] = {
        "modelId": "local:voice",
        "threshold": row["threshold"],
        "eligible": count,
        "pairCount": row["pairCount"],
    }
    if "worstPair" in row:
        data.update(worstPair=row["worstPair"], cosine=result.value)
    assert result.data == data
    assert batches == ([] if count < 3 else [list(range(1, count + 1))])


@pytest.mark.parametrize("row", ROWS["errors"], ids=lambda row: row["id"])
def test_classifies_consistency_evidence(row: dict[str, Any]) -> None:
    calls = 0

    def embed(clips: Sequence[Pcm16]) -> AudioEmbeddingReply:
        nonlocal calls
        calls += 1
        vector: list[float] = [1] * row.get("width", 1)
        vectors: Sequence[Sequence[float]] = (
            [[1], [float("nan")], [1]]
            if row.get("nonfinite")
            else row.get("vectors", [vector] * len(clips))
        )
        return AudioEmbeddingReply(vectors, TokenUsage(7, 0))

    evidence = timeline(row)
    if row.get("badSystem"):
        evidence["turns"] = [*evidence["turns"], VoiceTurn(id="bad", role="system", audio=b"\1")]
    model = from_audio_embedding_function("local:voice", embed)
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="voice consistency errors",
                dataset=Dataset(cases=[EvalCase("call", "call")]),
                task=lambda case_id: case_id,
                scorers=[voice_consistency(model=model, threshold=0.8, output=lambda _: evidence)],
            )
        )
    )
    trial = result.cases[0].trials[0]
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", row["class"], ())
    assert trial.usage == (None if row["class"] == "misuse" else TokenUsage(7, 0))
    assert calls == (0 if row["class"] == "misuse" else 1)


@pytest.mark.parametrize("limit", [None, -0.01, 1.01, float("nan"), float("inf"), True])
def test_refuses_invalid_threshold_at_construction(limit: float) -> None:
    model = from_audio_embedding_function("local:voice", lambda _: AudioEmbeddingReply([]))
    with pytest.raises((TypeError, ValueError), match="threshold"):
        voice_consistency(model=model, threshold=limit)
