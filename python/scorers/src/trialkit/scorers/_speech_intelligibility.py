"""Measure recognition with word error rate against an intended transcript."""

from __future__ import annotations

import re
from collections.abc import Callable
from string import ascii_lowercase, ascii_uppercase, punctuation
from typing import TypeVar

from trialkit.core import (
    EvalCase,
    InfrastructureError,
    Pcm16,
    Scorer,
    ScoreValue,
    TranscriptionClient,
    TranscriptionReply,
    TrialContext,
    scorer,
)
from trialkit.core.adapter import misuse
from trialkit.core.internal import call_in_thread, js_number
from trialkit.core.util import describe_value

from ._audio_common import (
    call_audio_model,
    check_audio_model,
    check_audio_options,
    check_audio_picker,
    transcription_text,
)
from ._audio_pcm import ByteBudget, digitally_silent
from ._common import UNSET, expected_from, pick
from ._text import MAX_EDIT_WORK, levenshtein

_O = TypeVar("_O")
_E = TypeVar("_E")
_WHO = "speech_intelligibility"
_SPACE = re.compile(r"[ \t\n\r\f\v]+")
_WORDS = str.maketrans(ascii_uppercase, ascii_lowercase, punctuation.replace("'", ""))
_MAX_TEXT_UNITS = 65_536


def _words(value: object, invalid: Callable[[str], Exception]) -> list[str]:
    if not isinstance(value, str):
        raise invalid("text must be a string")
    units = len(value)
    if units > _MAX_TEXT_UNITS or units + sum(ord(c) > 0xFFFF for c in value) > _MAX_TEXT_UNITS:
        raise invalid("text exceeds 65,536 UTF-16 code units")
    return [word for word in _SPACE.split(value.translate(_WORDS)) if word]


def _reference_words(name: str, value: object) -> list[str]:
    tokens = _words(value, lambda detail: ValueError(f"{name}: expected {detail}"))
    if not tokens:
        raise ValueError(f"{name}: expected transcript must contain a word")
    return tokens


def _edit_count(wanted: list[str], heard: list[str], subject: str) -> int:
    if len(wanted) * len(heard) > MAX_EDIT_WORK:
        raise InfrastructureError(
            f"{subject} reply unreadable: the word pair exceeds {MAX_EDIT_WORK} edit cells"
        )
    return levenshtein(wanted, heard)


def speech_intelligibility(
    *,
    model: TranscriptionClient,
    output: Callable[[_O], Pcm16 | bytes | memoryview | None] | None = None,
    expected: Callable[[_E], str | None] | None = None,
    max_wer: float = 0.2,
    name: str = "speech-intelligibility",
) -> Scorer[object, _O, _E]:
    """Measure recognition with word error rate against an intended transcript."""
    check_audio_options(_WHO, output, name)
    check_audio_picker(_WHO, "expected", expected)
    model_id = check_audio_model(model, _WHO, "transcribe")
    if isinstance(max_wer, bool) or not isinstance(max_wer, int | float) or not 0 <= max_wer < 1:
        raise misuse(
            ValueError(
                f"{_WHO}: max_wer must be from 0 to less than 1, got {describe_value(max_wer)}"
            )
        )
    reference = expected_from(
        name, UNSET if expected is None else expected, lambda value: _reference_words(name, value)
    )

    def evidence(case: EvalCase[object, _E], raw: _O) -> tuple[list[str], Pcm16 | None]:
        wanted = reference(case)
        selected = pick(raw, output)
        clip = ByteBudget().decode(selected) if selected is not None else None
        return wanted, clip if clip is not None and not digitally_silent(clip) else None

    @scorer(name=name, version=f"1:maxWer={js_number(max_wer)}")
    async def evaluate(case: EvalCase[object, _E], raw: _O, ctx: TrialContext) -> ScoreValue:
        wanted, clip = await call_in_thread(lambda: evidence(case, raw))
        edits, recognized_words = len(wanted), 0
        if clip is not None:
            reply = await call_audio_model(
                model_id, ctx, lambda: model.transcribe(clip), TranscriptionReply
            )
            heard = _words(
                transcription_text(reply, model_id),
                lambda detail: InfrastructureError(f"{model_id} reply unreadable: {detail}"),
            )
            recognized_words = len(heard)
            edits = await call_in_thread(lambda: _edit_count(wanted, heard, model_id))
        wer = edits / len(wanted)
        return ScoreValue(
            max(0, 1 - wer),
            wer <= max_wer,
            f"{edits} edits across {len(wanted)} reference words",
            {
                "modelId": model_id,
                "maxWer": max_wer,
                "referenceWords": len(wanted),
                "recognizedWords": recognized_words,
                "edits": edits,
                "wer": wer,
            },
        )

    return evaluate
