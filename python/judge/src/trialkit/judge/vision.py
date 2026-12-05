"""Versioned image metrics for an app-owned vision client."""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from importlib.resources import files
from math import sqrt
from typing import Generic, Literal, Never, Protocol, TypedDict, TypeGuard, TypeVar

from trialkit.core import EvalCase, JsonSchema, ModelReply, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.adapter import misuse
from trialkit.core.util import canonical_json, describe_value, sha256_hex, trim_text

from ._reply import (
    MeteredResponseError,
    fields_problem,
    finite_number,
    is_model_client,
    read_object,
    reply_unreadable,
)
from ._text_response import ask_text_model

__all__ = [
    "ContextualImageEvidence",
    "ImageEditingEvidence",
    "ImageMetric",
    "ImagePart",
    "MeteredResponseError",
    "TextPart",
    "TextToImageEvidence",
    "VisionModelClient",
    "VisionPart",
    "VisionRequest",
    "image_coherence_v1",
    "image_editing_v1",
    "image_helpfulness_v1",
    "image_metric_judge",
    "image_reference_v1",
    "text_to_image_v1",
]


class TextPart(TypedDict):
    """Text in the ordered user parts."""

    type: Literal["text"]
    text: str


class ImagePart(TypedDict):
    """In-memory PNG or JPEG bytes in the ordered user parts."""

    type: Literal["image"]
    media_type: Literal["image/png", "image/jpeg"]
    bytes: bytes


VisionPart = TextPart | ImagePart


@dataclass(frozen=True, slots=True)
class VisionRequest:
    """System prompt, ordered user parts, and the expected reply schema."""

    system: str
    parts: Sequence[VisionPart]
    json_schema: JsonSchema

    def __repr__(self) -> str:
        images = [
            (part["media_type"], len(part["bytes"]))
            for part in self.parts
            if part["type"] == "image"
        ]
        return f"VisionRequest(images={images!r})"


class VisionModelClient(Protocol):
    """An app-owned client that sends pixels and returns a finished model reply."""

    @property
    def id(self) -> str: ...

    async def generate(self, request: VisionRequest, /) -> ModelReply: ...


class ContextualImageEvidence(TypedDict):
    parts: Sequence[VisionPart]


class TextToImageEvidence(TypedDict):
    request: str
    image: ImagePart | None


class ImageEditingEvidence(TypedDict):
    request: str
    original: ImagePart
    edited: ImagePart | None


_Evidence = TypeVar("_Evidence")
_I = TypeVar("_I")
_O = TypeVar("_O")
_E = TypeVar("_E")


@dataclass(frozen=True, slots=True)
class ImageMetric(Generic[_Evidence]):
    """A built-in image recipe with its typed evidence."""

    _key: str


image_coherence_v1: ImageMetric[ContextualImageEvidence] = ImageMetric("image-coherence@1")
image_helpfulness_v1: ImageMetric[ContextualImageEvidence] = ImageMetric("image-helpfulness@1")
image_reference_v1: ImageMetric[ContextualImageEvidence] = ImageMetric("image-reference@1")
text_to_image_v1: ImageMetric[TextToImageEvidence] = ImageMetric("text-to-image@1")
image_editing_v1: ImageMetric[ImageEditingEvidence] = ImageMetric("image-editing@1")


class _Stage(TypedDict):
    name: str
    grades: list[str]
    system: str


class _Recipe(TypedDict):
    kind: Literal["contextual", "generation", "editing"]
    evidenceRule: str
    stages: list[_Stage]


_RECIPES: dict[str, _Recipe] = json.loads(
    files(__package__).joinpath("vision-recipes.v1.json").read_text(encoding="utf-8")
)
_WHO = "image_metric_judge"
_SURROGATE = re.compile(r"[\ud800-\udfff]")
_Invalid = Callable[[str, str], Never]


def _hash(value: object) -> str:
    return f"sha256:{sha256_hex(canonical_json(value))}"


def _nonblank(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and bool(trim_text(value)) and _SURROGATE.search(value) is None


def _png_header(data: bytes) -> bool:
    return (
        len(data) >= 33
        and data.startswith(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR")
        and int.from_bytes(data[16:20], "big") != 0
        and int.from_bytes(data[20:24], "big") != 0
    )


def _jpeg_header(data: bytes) -> bool:
    if not data.startswith(b"\xff\xd8"):
        return False
    offset = 2
    while offset + 3 < len(data) and data[offset] == 0xFF:
        while offset < len(data) and data[offset] == 0xFF:
            offset += 1
        if offset + 3 > len(data):
            break
        marker = data[offset]
        offset += 1
        if marker in (0, 0xDA, 0xD9):
            break
        size = int.from_bytes(data[offset : offset + 2], "big")
        if size < 2 or offset + size > len(data):
            break
        # C4, C8 and CC are not frame headers.
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            return (
                size >= 8
                and int.from_bytes(data[offset + 3 : offset + 5], "big") != 0
                and int.from_bytes(data[offset + 5 : offset + 7], "big") != 0
            )
        offset += size
    return False


def _image_part(raw: object, place: str, invalid: _Invalid) -> ImagePart:
    if (
        not isinstance(raw, dict)
        or raw.get("type") != "image"
        or raw.keys() != {"type", "media_type", "bytes"}
    ):
        invalid(place, "an image part with type, media_type and bytes")
    media_type = raw["media_type"]
    if media_type not in ("image/png", "image/jpeg"):
        invalid(f"{place}.media_type", "image/png or image/jpeg")
    data = raw["bytes"]
    if not isinstance(data, bytes):
        invalid(f"{place}.bytes", "bytes")
    if not (_png_header(data) if media_type == "image/png" else _jpeg_header(data)):
        invalid(f"{place}.bytes", f"a matching {media_type} header with positive dimensions")
    return {"type": "image", "media_type": media_type, "bytes": data}


def _contextual_requests(raw: object, invalid: _Invalid) -> list[list[VisionPart]]:
    if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes, bytearray)):
        invalid("evidence.parts", "a sequence of text and image parts")
    parts: list[VisionPart] = []
    for index, part in enumerate(raw):
        place = f"evidence.parts[{index}]"
        if isinstance(part, dict) and part.get("type") == "text":
            text = part.get("text")
            if (
                not isinstance(text, str)
                or _SURROGATE.search(text)
                or part.keys() != {"type", "text"}
            ):
                invalid(place, "a text part with type and Unicode text")
            parts.append({"type": "text", "text": text})
        else:
            parts.append(_image_part(part, place, invalid))
    requests: list[list[VisionPart]] = []
    for index, image in enumerate(parts):
        if image["type"] != "image":
            continue
        before = parts[index - 1] if index > 0 else None
        after = parts[index + 1] if index + 1 < len(parts) else None
        window: list[VisionPart] = []
        if before is not None and before["type"] == "text":
            window.append(before)
        window.append(image)
        if after is not None and after["type"] == "text":
            window.append(after)
        requests.append(window)
    return requests


_EDITING_FIELDS = ("request", "original", "edited")
_GENERATION_FIELDS = ("request", "image")


def _select_requests(kind: str, raw: object, invalid: _Invalid) -> list[list[VisionPart]]:
    if not isinstance(raw, dict):
        invalid("evidence", "an object")
    if kind == "contextual":
        if raw.keys() != {"parts"}:
            invalid("evidence", "an object with only parts")
        return _contextual_requests(raw["parts"], invalid)
    editing = kind == "editing"
    fields = _EDITING_FIELDS if editing else _GENERATION_FIELDS
    result_key = "edited" if editing else "image"
    if raw.keys() != set(fields):
        invalid("evidence", f"an object with {', '.join(fields)} ({result_key} may be None)")
    request = raw["request"]
    if not _nonblank(request):
        invalid("evidence.request", "nonblank Unicode text")
    original = _image_part(raw["original"], "evidence.original", invalid) if editing else None
    if raw[result_key] is None:
        return []
    result = _image_part(raw[result_key], f"evidence.{result_key}", invalid)
    text: TextPart = {"type": "text", "text": request}
    return [[text, result] if original is None else [text, original, result], [result]]


@dataclass(frozen=True, slots=True)
class _PreparedStage:
    stage: _Stage
    fields: list[str]
    json_schema: JsonSchema


def _prepare_stage(stage: _Stage) -> _PreparedStage:
    fields = ["reason", *stage["grades"]]
    json_schema: JsonSchema = {
        "name": f"image_{stage['name']}",
        "schema": {
            "type": "object",
            "additionalProperties": False,
            "required": fields,
            "properties": {
                "reason": {"type": "string"},
                **{name: {"type": "integer"} for name in stage["grades"]},
            },
        },
    }
    return _PreparedStage(stage, fields, json_schema)


def _check_cancelled() -> None:
    task = asyncio.current_task()
    if task is not None and task.cancelling():
        raise asyncio.CancelledError


class _Assessment(TypedDict):
    stage: str
    grades: dict[str, int]


async def _assess(
    model: VisionModelClient,
    ctx: TrialContext,
    setup: _PreparedStage,
    parts: Sequence[VisionPart],
) -> tuple[str, int, str, _Assessment]:
    _check_cancelled()
    stage = setup.stage
    subject = f"image {stage['name']}"
    reply = await ask_text_model(
        model, VisionRequest(stage["system"], parts, setup.json_schema), ctx, subject
    )
    try:
        if reply.json is not None and type(reply.json) is not dict:
            raise TypeError("invalid structured output")
        data = read_object(reply.text, reply.json, subject)
    except Exception:
        raise reply_unreadable(subject, "expected a JSON object") from None
    reason = data.get("reason")
    if fields_problem(data, setup.fields) or not _nonblank(reason):
        raise reply_unreadable(
            subject, f"expected only a nonblank reason and {', '.join(stage['grades'])}"
        )
    grades = {}
    for field in stage["grades"]:
        grade = data[field]
        if not finite_number(grade) or not 0 <= grade <= 10 or int(grade) != grade:
            raise reply_unreadable(subject, f"{field} must be an integer from 0 to 10")
        grades[field] = int(grade)
    return reason, min(grades.values()), reply.model, {"stage": stage["name"], "grades": grades}


def image_metric_judge(
    metric: ImageMetric[_Evidence],
    *,
    model: VisionModelClient,
    evidence: Callable[[EvalCase[_I, _E], _O], _Evidence],
    name: str | None = None,
    threshold: float = 0.5,
) -> Scorer[_I, _O, _E]:
    """Grade selected image evidence with one versioned recipe."""
    if not isinstance(metric, ImageMetric) or metric._key not in _RECIPES:
        raise TypeError(
            f"{_WHO}: metric must be a built-in image recipe, got {describe_value(metric)}"
        )
    if not is_model_client(model) or not _nonblank(model.id):
        raise TypeError(
            f"{_WHO}: model must have a nonblank id and generate method, "
            f"got {describe_value(model)}"
        )
    if not callable(evidence):
        raise TypeError(
            f"{_WHO}: evidence must be a picker function, got {describe_value(evidence)}"
        )
    if name is not None and not _nonblank(name):
        raise TypeError(f"{_WHO}: name must be nonblank Unicode text, got {describe_value(name)}")
    if not finite_number(threshold) or not 0 <= threshold <= 1:
        raise ValueError(
            f"{_WHO}: threshold must be a number from 0 to 1, got {describe_value(threshold)}"
        )
    key = metric._key
    recipe = _RECIPES[key]
    default_name, version = key.split("@")
    model_id = model.id
    kind = recipe["kind"]
    evidence_rule = recipe["evidenceRule"]
    stages = [_prepare_stage(stage) for stage in recipe["stages"]]
    template_hash = _hash(recipe)
    prompt_hash = _hash([stage.stage["system"] for stage in stages])
    settings_hash = _hash(
        {
            "templateHash": template_hash,
            "evidenceRule": evidence_rule,
            "model": model_id,
            "threshold": threshold,
        }
    )

    @scorer(name=default_name if name is None else name, version=f"{version}:reply2")
    async def evaluate(case: EvalCase[_I, _E], output: _O, ctx: TrialContext) -> ScoreValue:
        def invalid(place: str, rule: str) -> Never:
            raise misuse(TypeError(f"{_WHO}: {key} {place} must be {rule} for case {case.id}"))

        _check_cancelled()
        requests = _select_requests(kind, evidence(case, output), invalid)
        assessments = []
        reply_models = []
        reasons = []
        aggregate = 0 if kind == "contextual" else 1
        for index, parts in enumerate(requests):
            setup = stages[0 if kind == "contextual" else index]
            reason, minimum, snapshot, assessment = await _assess(model, ctx, setup, parts)
            assessments.append(assessment)
            reply_models.append(snapshot)
            reasons.append(reason)
            aggregate = aggregate + minimum if kind == "contextual" else aggregate * minimum
        _check_cancelled()
        count = len(requests)
        value = (
            0.0
            if count == 0
            else aggregate / (10 * count)
            if kind == "contextual"
            else sqrt(aggregate) / 10
        )
        return ScoreValue(
            value,
            count != 0 and value >= threshold,
            "No output image to grade." if count == 0 else " ".join(reasons),
            {
                "assessments": assessments,
                "judge": {
                    "template": version,
                    "model": model_id,
                    "replyModels": reply_models,
                    "evidenceRule": evidence_rule,
                    "promptSource": "built-in",
                    "templateHash": template_hash,
                    "promptHash": prompt_hash,
                    "settingsHash": settings_hash,
                },
            },
        )

    return evaluate
