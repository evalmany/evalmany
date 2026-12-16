"""Pin word error and the speech evidence boundary shared with TypeScript."""

from __future__ import annotations

import asyncio
import json
from dataclasses import asdict
from typing import Any, cast

import pytest

from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    Pcm16,
    TokenUsage,
    TranscriptionReply,
    from_transcription_function,
    run_eval,
)
from trialkit.scorers.audio import speech_intelligibility

from .support import read_fixture, score

ROWS = read_fixture("voice-intelligibility.json")


def recording(kind: str | None = None) -> Pcm16 | bytes | None:
    if kind == "none":
        return None
    if kind == "bad":
        return b"\0"
    return Pcm16(pcm=bytes((int(kind != "zero"), 0)), channels=1, sample_rate_hz=1000)


@pytest.mark.parametrize("row", ROWS["scores"], ids=lambda row: row["id"])
def test_measures_word_error(row: dict[str, Any]) -> None:
    calls: list[Pcm16] = []

    def transcribe(clip: Pcm16) -> TranscriptionReply:
        calls.append(clip)
        return TranscriptionReply(text=row["text"])

    model = from_transcription_function("local:asr", transcribe)
    options = {"max_wer": row["maxWer"]} if "maxWer" in row else {}
    result = score(
        speech_intelligibility(model=model, **options),
        recording(row.get("audio")),
        row["reference"],
    )
    assert (result.value, result.passed, result.data) == (
        row["value"],
        row["pass"],
        {
            "modelId": model.id,
            "maxWer": row.get("maxWer", 0.2),
            "referenceWords": row["referenceWords"],
            "recognizedWords": row["recognizedWords"],
            "edits": row["edits"],
            "wer": row["wer"],
        },
    )
    assert [bytes(clip.pcm) for clip in calls] == ([] if "audio" in row else [b"\1\0"])


@pytest.mark.parametrize("row", ROWS["errors"], ids=lambda row: row["id"])
def test_classifies_missing_or_invalid_evidence(row: dict[str, Any]) -> None:
    calls = 0

    def transcribe(_clip: Pcm16) -> TranscriptionReply:
        nonlocal calls
        calls += 1
        text = row["text"] * row.get("textRepeat", 1)
        return TranscriptionReply(text=cast(str, text), usage=TokenUsage(input_tokens=7))

    expected = row["reference"] * row.get("referenceRepeat", 1) if "reference" in row else None
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="word error",
                dataset=Dataset(cases=[EvalCase("reply", "clip", expected=expected)]),
                task=lambda clip_id: clip_id,
                scorers=[
                    speech_intelligibility(
                        model=from_transcription_function("local:asr", transcribe),
                        output=lambda _: recording(row.get("audio")),
                    )
                ],
            )
        )
    )
    trial = result.cases[0].trials[0]
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", row["class"], ())
    assert trial.usage == (None if row["class"] == "misuse" else TokenUsage(7, 0))
    assert calls == (0 if row["class"] == "misuse" else 1)


@pytest.mark.parametrize("limit", [-0.01, 1, float("nan"), float("inf"), True])
def test_refuses_invalid_max_wer_at_construction(limit: float) -> None:
    model = from_transcription_function("local:asr", lambda _: TranscriptionReply("yes"))
    with pytest.raises((TypeError, ValueError), match="max_wer"):
        speech_intelligibility(model=model, max_wer=limit)


@pytest.mark.parametrize("option", ROWS["asyncPickers"])
def test_refuses_a_declared_async_picker_before_a_trial(option: str) -> None:
    model = from_transcription_function("local:asr", lambda _: TranscriptionReply("yes"))

    async def lookup() -> str:
        return "lookup"

    with pytest.raises(
        TypeError, match=f"{option} must be a plain function, not an async function"
    ):
        speech_intelligibility(model=model, **cast(Any, {option: lookup}))


def test_selects_private_clips_and_references_by_id() -> None:
    model = from_transcription_function(
        "local:asr", lambda _: TranscriptionReply("private recognized", usage=TokenUsage(7))
    )
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="private clip",
                dataset=Dataset(cases=[EvalCase("reply", "clip", expected={"id": "script"})]),
                task=lambda clip_id: {"id": clip_id},
                scorers=[
                    speech_intelligibility(
                        model=model,
                        output=lambda output: recording() if output["id"] == "clip" else None,
                        expected=lambda value: (
                            "private intended" if value["id"] == "script" else None
                        ),
                    )
                ],
            )
        )
    )
    trial = result.cases[0].trials[0]
    assert (trial.outcome, trial.usage) == ("fail", TokenUsage(7, 0))
    data = trial.scores[0].data
    assert data is not None
    assert (data["edits"], data["wer"]) == (1, 0.5)
    saved = json.dumps(asdict(trial), default=str)
    assert "private intended" not in saved
    assert "private recognized" not in saved
