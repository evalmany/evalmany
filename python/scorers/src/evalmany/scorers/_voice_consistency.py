"""Compare a call's assistant clips with the app's voice embedding model."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from math import sqrt
from typing import TypeVar

from evalmany.core import (
    AudioEmbeddingClient,
    AudioEmbeddingReply,
    EvalCase,
    InfrastructureError,
    Pcm16,
    Scorer,
    ScoreValue,
    TrialContext,
    scorer,
)
from evalmany.core.adapter import misuse
from evalmany.core.internal import call_in_thread, js_number, read_embedding_vectors

from ._audio_common import (
    call_audio_model,
    check_audio_model,
    check_audio_options,
    check_audio_threshold,
)
from ._audio_pcm import digitally_silent
from ._common import meets_similarity_threshold, pick
from ._voice_evidence import VoiceEvidence, read_voice_evidence

_O = TypeVar("_O")
_WHO = "voice_consistency"
_MAX_CLIPS = 64


def _speech_clips(value: object) -> tuple[list[Pcm16], list[str]]:
    clips: list[Pcm16] = []
    ids: list[str] = []
    for turn in read_voice_evidence(value).turns:
        clip = turn.audio
        if turn.role != "assistant" or clip is None or turn.speech == [] or digitally_silent(clip):
            continue
        if len(clips) == _MAX_CLIPS:
            raise misuse(ValueError(f"{_WHO}: use at most {_MAX_CLIPS} assistant speech clips"))
        clips.append(clip)
        ids.append(turn.id)
    return clips, ids


def _snapshot_vectors(reply: AudioEmbeddingReply, count: int, id_: str) -> list[list[float]]:
    try:
        vectors = read_embedding_vectors(reply.vectors, count, copy=True)
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        raise InfrastructureError(f"{id_} reply unreadable: cannot read vectors") from error
    if isinstance(vectors, str):
        raise InfrastructureError(f"{id_} reply unreadable: {vectors}")
    return vectors


def _scale_vector(vector: list[float], id_: str) -> float:
    scale = max(map(abs, vector))
    if scale == 0:
        raise InfrastructureError(f"{id_} reply unreadable: cannot score a zero vector")
    squared = 0.0
    for index, coordinate in enumerate(vector):
        scaled = coordinate / scale
        vector[index] = scaled
        squared += scaled * scaled
    return squared


def _dot(left: list[float], right: list[float]) -> float:
    total = 0.0
    for a, b in zip(left, right, strict=True):
        total += a * b
    return total


def _worst_pair(vectors: list[list[float]], id_: str) -> tuple[int, int, float]:
    norms = [_scale_vector(vector, id_) for vector in vectors]
    left, right, worst = 0, 1, float("inf")
    for i, a in enumerate(vectors):
        for j in range(i + 1, len(vectors)):
            cosine = min(1.0, max(0.0, _dot(a, vectors[j]) / sqrt(norms[i] * norms[j])))
            if cosine < worst:
                left, right, worst = i, j, cosine
    return left, right, worst


def voice_consistency(
    *,
    model: AudioEmbeddingClient,
    threshold: float,
    output: Callable[[_O], VoiceEvidence | None] | None = None,
    name: str = "voice-consistency",
) -> Scorer[object, _O, object]:
    """Compare assistant speech clips in the app's voice embedding space."""
    check_audio_options(_WHO, output, name)
    model_id = check_audio_model(model, _WHO, "embed")
    check_audio_threshold(_WHO, threshold)

    @scorer(name=name, version=f"1:threshold={js_number(threshold)}")
    async def evaluate(_case: EvalCase[object, object], raw: _O, ctx: TrialContext) -> ScoreValue:
        clips, ids = await call_in_thread(lambda: _speech_clips(pick(raw, output)))
        eligible = len(clips)
        data = {"modelId": model_id, "threshold": threshold, "eligible": eligible}
        if eligible < 3:
            return ScoreValue(
                value=0,
                passed=False,
                reason="requires three assistant speech clips",
                data={**data, "pairCount": 0},
            )
        reply = await call_audio_model(
            model_id, ctx, lambda: model.embed(clips), AudioEmbeddingReply
        )
        left, right, cosine = await call_in_thread(
            lambda: _worst_pair(_snapshot_vectors(reply, eligible, model_id), model_id)
        )
        return ScoreValue(
            cosine,
            meets_similarity_threshold(cosine, threshold, allowance=1e-12),
            data={
                **data,
                "pairCount": eligible * (eligible - 1) // 2,
                "worstPair": [ids[left], ids[right]],
                "cosine": cosine,
            },
        )

    return evaluate
