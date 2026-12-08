"""The scorer operation used by the differential runner."""

from __future__ import annotations

import base64
import inspect
import re
from typing import Any

from trialkit.core import EvalCase, TrialContext
from trialkit.core._errors import is_misuse
from trialkit.scorers import (
    audio,
    bleu,
    edit_distance,
    exact,
    includes,
    json_similarity,
    list_match,
    loop_check,
    membership,
    numeric,
    regex,
    rouge,
    schema,
    set_match,
    tool_calls,
    tool_policy,
)

FACTORIES = {
    "exact": exact,
    "includes": includes,
    "numeric": numeric,
    "regex": regex,
    "editDistance": edit_distance,
    "setMatch": set_match,
    "toolCalls": tool_calls,
    "toolPolicy": tool_policy,
    "schema": schema,
    "rouge": rouge,
    "bleu": bleu,
    "membership": membership,
    "listMatch": list_match,
    "jsonSimilarity": json_similarity,
    "loopCheck": loop_check,
    "audioClipping": audio.audio_clipping,
    "responseLatency": audio.response_latency,
    "agentResponsiveness": audio.agent_responsiveness,
    "voiceReliability": audio.voice_reliability,
    "audioGlitch": audio.audio_glitch,
    "audioIntegrity": audio.audio_integrity,
    "deadStream": audio.dead_stream,
    "audioDropout": audio.audio_dropout,
    "heldTone": audio.held_tone,
    "abruptCutoff": audio.abrupt_cutoff,
    "audioLoop": audio.audio_loop,
}

AUDIO_SCORERS = {name for name, scorer in FACTORIES.items() if scorer.__module__ == audio.__name__}


def snake(name: str) -> str:
    """The Python spelling of a wire name: `maxStagnant` is `max_stagnant`."""
    return re.sub(r"[A-Z]", lambda letter: f"_{letter.group().lower()}", name)


def python_audio(value: Any) -> Any:
    """The value with each `{ pcm, channels, sampleRateHz }` as a `Pcm16` and keys in snake case.

    The wire holds the samples as base64 text.
    """
    if isinstance(value, list):
        return [python_audio(item) for item in value]
    if not isinstance(value, dict):
        return value
    if "pcm" in value:
        return audio.Pcm16(
            pcm=base64.b64decode(value["pcm"]),
            channels=value["channels"],
            sample_rate_hz=value["sampleRateHz"],
        )
    return {snake(key): python_audio(item) for key, item in value.items()}


async def score_request(row: dict[str, Any]) -> dict[str, Any]:
    try:
        settings = {snake(key): value for key, value in row.get("options", {}).items()}
        if settings.get("order") == "inOrder":
            settings["order"] = "in_order"
        if row["scorer"] == "regex":
            flags = settings.pop("flags", "")
            mask = sum({"i": re.I, "m": re.M, "s": re.S}[flag] for flag in flags)
            settings["pattern"] = re.compile(settings["pattern"], mask)
        if row["scorer"] == "schema":
            settings["schema"] = lambda _: row.get("validatorResult")
        scorer = FACTORIES[row["scorer"]](**settings)
        case: EvalCase[Any, Any] = EvalCase("c", "q", row.get("expected"))
        context = TrialContext("c", 1, lambda *_: None)
        for span in row.get("spans", []):
            context.span(span)
        output = row.get("output")
        if row["scorer"] in AUDIO_SCORERS:
            output = python_audio(output)
        result = scorer.score(case, output, context)
        if inspect.isawaitable(result):
            result = await result
        return {
            "ok": {
                "value": result.value,
                "pass": result.passed,
                "reason": result.reason,
                "data": result.data,
            }
        }
    except Exception as error:
        # Only API spelling differs: the operation receives the language-neutral wire names.
        reason = str(error).replace('"in_order"', '"inOrder"')
        for name in (*row.get("options", {}), "argsMatch", "resultsMatch"):
            reason = reason.replace(snake(name), name)
        return {"error": {"kind": "misuse" if is_misuse(error) else "invalid", "reason": reason}}
