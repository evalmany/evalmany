from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
from typing import Any

import pytest

from python.judge.tests.support import score_judge
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ModelReply,
    Scorer,
    TokenUsage,
    run_eval,
)
from trialkit.core.testing import trial_context
from trialkit.core.util import canonical_json, sha256_hex
from trialkit.judge import vision
from trialkit.judge.vision import (
    ImageMetric,
    ImagePart,
    VisionPart,
    VisionRequest,
    image_coherence_v1,
    image_editing_v1,
    image_helpfulness_v1,
    image_metric_judge,
    image_reference_v1,
    text_to_image_v1,
)

_SPEC = Path(__file__).resolve().parents[3] / "spec"
_FIXTURE = json.loads((_SPEC / "fixtures/image-metrics.json").read_text(encoding="utf-8"))
_RECIPES = json.loads(
    (_SPEC / "judge-templates/vision/recipes.v1.json").read_text(encoding="utf-8")
)
_METRICS: dict[str, ImageMetric[Any]] = {
    "image-coherence@1": image_coherence_v1,
    "image-helpfulness@1": image_helpfulness_v1,
    "image-reference@1": image_reference_v1,
    "image-editing@1": image_editing_v1,
    "text-to-image@1": text_to_image_v1,
}


def _hash(value: object) -> str:
    return f"sha256:{sha256_hex(canonical_json(value))}"


def _image(key: str) -> ImagePart:
    asset = _FIXTURE["images"][key]
    return {
        "type": "image",
        "media_type": asset["mediaType"],
        "bytes": base64.b64decode(asset["base64"]),
    }


def _part(item: str | dict[str, str]) -> VisionPart:
    return {"type": "text", "text": item} if isinstance(item, str) else _image(item["image"])


def _evidence(row: dict[str, Any]) -> Any:
    if "parts" in row:
        return {"parts": [_part(item) for item in row["parts"]]}
    if "original" in row:
        return {
            "request": row["request"],
            "original": _image(row["original"]),
            "edited": None if row["edited"] is None else _image(row["edited"]),
        }
    return {
        "request": row["request"],
        "image": None if row["image"] is None else _image(row["image"]),
    }


@pytest.mark.parametrize("row", _FIXTURE["cases"], ids=lambda row: row["id"])
def test_runs_recipe(row: dict[str, Any]) -> None:
    recipe = _RECIPES[row["metric"]]
    requests: list[VisionRequest] = []
    snapshots: list[str] = []

    class Model:
        id = "fake:vision"

        async def generate(self, request: VisionRequest) -> ModelReply:
            index = len(requests)
            requests.append(request)
            call = row["calls"][index]
            snapshot = f"vision-snapshot-{index}"
            snapshots.append(snapshot)
            reply = {"reason": f"assessed {call['stage']}", **call["grades"]}
            usage = TokenUsage(2, 1)
            if index % 2 == 0:
                return ModelReply("", snapshot, json=reply, usage=usage)
            return ModelReply(f"```json\n{json.dumps(reply)}\n```", snapshot, usage=usage)

    ctx = trial_context()
    threshold = row.get("threshold", 0.5)
    judge: Scorer[Any, Any, Any] = image_metric_judge(
        _METRICS[row["metric"]],
        model=Model(),
        threshold=threshold,
        evidence=lambda case, output: _evidence(row["evidence"]),
    )
    result = score_judge(judge, ctx=ctx)
    assert judge.version == "1:reply3"
    assert (result.value, result.passed) == (row["value"], row["pass"])
    assert len(requests) == len(row["calls"])
    for request, call in zip(requests, row["calls"], strict=True):
        stage = next(stage for stage in recipe["stages"] if stage["name"] == call["stage"])
        assert request.system == stage["system"]
        assert list(request.parts) == [_part(item) for item in call["parts"]]
        assert request.json_schema == {
            "name": f"image_{stage['name']}",
            "schema": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "reason": {"type": "string"},
                    **{name: {"type": "integer"} for name in stage["grades"]},
                },
                "required": ["reason", *stage["grades"]],
            },
        }
    template_hash = _hash(recipe)
    assert result.data == {
        "assessments": [
            {"stage": call["stage"], "grades": call["grades"]} for call in row["calls"]
        ],
        "judge": {
            "template": "1",
            "model": "fake:vision",
            "replyModels": snapshots,
            "evidenceRule": recipe["evidenceRule"],
            "promptSource": "built-in",
            "templateHash": template_hash,
            "promptHash": _hash([stage["system"] for stage in recipe["stages"]]),
            "settingsHash": _hash(
                {
                    "templateHash": template_hash,
                    "evidenceRule": recipe["evidenceRule"],
                    "model": "fake:vision",
                    "threshold": threshold,
                }
            ),
        },
    }
    assert ctx.usage == (TokenUsage(2 * len(requests), len(requests)) if requests else None)


@pytest.mark.parametrize("reply", _FIXTURE["invalidReplies"])
def test_rejects_invalid_grades_and_records_usage(reply: dict[str, Any]) -> None:
    class Model:
        id = "fake:vision"

        async def generate(self, request: VisionRequest) -> ModelReply:
            return ModelReply(
                reply.get("text", ""),
                "snapshot",
                usage=TokenUsage(2),
                json=reply.get("json"),
            )

    judge: Scorer[Any, Any, Any] = image_metric_judge(
        image_coherence_v1,
        model=Model(),
        evidence=lambda case, output: {"parts": [_image("red")]},
    )
    ctx = trial_context()
    with pytest.raises(InfrastructureError, match="reply unreadable"):
        score_judge(judge, ctx=ctx)
    assert ctx.usage == TokenUsage(2, 0)


def test_gives_every_request_its_own_reply_schema_and_accepts_only_the_recipe_fields() -> None:
    seen: list[str] = []

    class Widening:
        id = "fake:vision"

        def __init__(self, reply: dict[str, Any]) -> None:
            self.reply = reply

        async def generate(self, request: VisionRequest) -> ModelReply:
            seen.append(json.dumps(request.json_schema))
            request.json_schema["schema"]["required"].append("extra")
            request.json_schema["schema"]["properties"]["extra"] = {"type": "integer"}
            return ModelReply("", "snapshot", json=self.reply)

    def judge(model: Widening, images: list[str]) -> Scorer[Any, Any, Any]:
        return image_metric_judge(
            image_coherence_v1,
            model=model,
            evidence=lambda case, output: {"parts": [_image(key) for key in images]},
        )

    score_judge(judge(Widening({"reason": "ok", "grade": 9}), ["red", "blue"]))
    assert len(seen) == 2
    assert seen[1] == seen[0]
    widened = judge(Widening({"reason": "ok", "grade": 9, "extra": 1}), ["red"])
    with pytest.raises(InfrastructureError, match="reply unreadable"):
        score_judge(widened)


def test_provider_error_does_not_call_later_assessment() -> None:
    cause = TypeError("provider rejected the media")
    calls = 0

    class Model:
        id = "fake:vision"

        async def generate(self, request: VisionRequest) -> ModelReply:
            nonlocal calls
            calls += 1
            raise cause

    judge: Scorer[Any, str, Any] = image_metric_judge(
        text_to_image_v1,
        model=Model(),
        evidence=lambda case, output: {"request": "a square", "image": _image("red")},
    )
    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="image",
                dataset=Dataset(cases=[EvalCase(id="case", input="asset-key")]),
                task=lambda value: value,
                scorers=[judge],
            )
        )
    )
    assert run.cases[0].outcome == "error"
    assert calls == 1
    with pytest.raises(InfrastructureError, match="provider rejected the media") as caught:
        score_judge(judge)
    assert caught.value.__cause__ is cause


def test_validates_all_evidence_before_sending_an_image() -> None:
    class Model:
        id = "fake:vision"

        async def generate(self, request: VisionRequest) -> ModelReply:
            pytest.fail("must not send an image")

    judge: Scorer[Any, str, Any] = image_metric_judge(
        image_coherence_v1,
        model=Model(),
        evidence=lambda case, output: {
            "parts": [_image("red"), {**_image("blue"), "media_type": "image/jpeg"}],
        },
    )
    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="image",
                dataset=Dataset(cases=[EvalCase(id="case", input="asset-key")]),
                task=lambda value: value,
                scorers=[judge],
            )
        )
    )
    trial = run.cases[0].trials[0]
    assert trial.outcome == "error"
    assert trial.error_class == "misuse"
    assert not trial.scores


def test_client_owns_dimension_and_byte_limits() -> None:
    media = _image("red")
    data = media["bytes"]
    media["bytes"] = data[:16] + (100_000).to_bytes(4, "big") + data[20:] + bytes(4_000_000)
    expected = media["bytes"]
    calls = 0

    class Model:
        id = "fake:vision"

        async def generate(self, request: VisionRequest) -> ModelReply:
            nonlocal calls
            received = request.parts[-1]
            assert received["type"] == "image"
            assert received["bytes"] is expected
            media["bytes"] = b"changed"
            grades = (
                {"content": 10, "constraints": 10}
                if calls == 0
                else {"composition": 10, "artifacts": 10}
            )
            calls += 1
            return ModelReply("", "snapshot", json={"reason": "checked", **grades})

    judge: Scorer[Any, Any, Any] = image_metric_judge(
        text_to_image_v1,
        model=Model(),
        evidence=lambda case, output: {"request": "a square", "image": media},
    )
    result = score_judge(judge)
    assert (result.value, result.passed, calls) == (1, True, 2)


@pytest.mark.parametrize("invalid", [False, True])
def test_an_editing_quality_verdict_or_a_metered_reply_error(*, invalid: bool) -> None:
    calls = 0

    class Model:
        id = "fake:vision"

        async def generate(self, request: VisionRequest) -> ModelReply:
            nonlocal calls
            if calls == 0:
                reply: dict[str, object] = {
                    "reason": "The edit missed its target.",
                    "editFidelity": 2,
                    "preservation": 10,
                }
            elif invalid:
                reply = {"reason": "Incomplete."}
            else:
                reply = {"reason": "Clear image.", "composition": 5, "artifacts": 6}
            calls += 1
            return ModelReply("", "snapshot", json=reply, usage=TokenUsage(2))

    judge: Scorer[Any, str, Any] = image_metric_judge(
        image_editing_v1,
        model=Model(),
        evidence=lambda case, output: {
            "request": "Change red to blue.",
            "original": _image("red"),
            "edited": _image("blue"),
        },
    )
    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="image",
                dataset=Dataset(cases=[EvalCase(id="case", input="asset-key")]),
                task=lambda value: value,
                scorers=[judge],
            )
        )
    )
    trial = run.cases[0].trials[0]
    assert calls == 2
    assert trial.usage == TokenUsage(4, 0)
    if invalid:
        assert (trial.outcome, trial.error_class, trial.scores) == ("error", "infrastructure", ())
    else:
        assert trial.outcome == "fail"
        assert trial.scores[0].value == pytest.approx(0.316227766)
        assert not trial.scores[0].passed


def test_an_absent_edit_still_needs_a_valid_original() -> None:
    class Model:
        id = "fake:vision"

        async def generate(self, request: VisionRequest) -> ModelReply:
            pytest.fail("must not send an image")

    judge: Scorer[Any, Any, Any] = image_metric_judge(
        image_editing_v1,
        model=Model(),
        evidence=lambda case, output: {
            "request": "Change red to blue.",
            "original": {**_image("red"), "bytes": b""},
            "edited": None,
        },
    )
    with pytest.raises(TypeError, match=r"evidence\.original\.bytes"):
        score_judge(judge)


def test_does_not_execute_custom_lookup_in_a_structured_grade_reply() -> None:
    class BrokenReply(dict[str, object]):
        def __contains__(self, key: object, /) -> bool:
            raise RuntimeError("not a JSON property")

    class Model:
        id = "fake:vision"

        async def generate(self, request: VisionRequest) -> ModelReply:
            return ModelReply("", "snapshot", json=BrokenReply(reason="ok", grade=10))

    judge: Scorer[Any, Any, Any] = image_metric_judge(
        image_coherence_v1,
        model=Model(),
        evidence=lambda case, output: {"parts": [_image("red")]},
    )
    with pytest.raises(InfrastructureError, match="reply unreadable"):
        score_judge(judge)


def test_charges_an_application_refusal_once_and_stops_at_the_token_budget() -> None:
    cause = RuntimeError("provider refused the image")
    calls = 0

    class Model:
        id = "fake:vision"

        async def generate(self, request: VisionRequest) -> ModelReply:
            nonlocal calls
            calls += 1
            raise vision.MeteredResponseError(str(cause), TokenUsage(7, 3)) from cause

    judge: Scorer[Any, str, Any] = image_metric_judge(
        image_coherence_v1,
        model=Model(),
        evidence=lambda case, output: {"parts": [_image("red")]},
    )
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="image",
                dataset=Dataset(cases=[EvalCase(id=key, input=key) for key in ("first", "next")]),
                task=lambda key: key,
                scorers=[judge],
            ),
            token_budget=10,
        )
    )
    assert calls == 1
    assert [case.outcome for case in result.cases] == ["error", "skip"]
    trial = result.cases[0].trials[0]
    assert (trial.error_class, trial.scores) == ("infrastructure", ())
    assert result.summary.stopped_by == "tokenBudget"
    assert result.summary.usage == TokenUsage(7, 3)
    with pytest.raises(InfrastructureError, match="provider refused the image") as caught:
        score_judge(judge)
    rejection = caught.value.__cause__
    assert isinstance(rejection, vision.MeteredResponseError)
    assert rejection.__cause__ is cause


def test_vision_request_repr_reveals_only_media_metadata() -> None:
    marker = b"private image marker"
    request = VisionRequest(
        system="private system text",
        parts=[
            {"type": "text", "text": "private user text"},
            {"type": "image", "media_type": "image/png", "bytes": marker},
        ],
        json_schema={"name": "private schema name", "schema": {}},
    )
    rendered = repr(request)
    assert "private" not in rendered
    assert "image/png" in rendered
    assert str(len(marker)) in rendered
