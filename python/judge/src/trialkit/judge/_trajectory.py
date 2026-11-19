"""The approved recorded-span fields sent to a trajectory judge."""

from __future__ import annotations

from collections.abc import Sequence

from trialkit.core import Span
from trialkit.core.adapter import misuse
from trialkit.core.util import canonical_json, error_message

_ATTRIBUTES = (
    "gen_ai.operation.name",
    "gen_ai.request.model",
    "gen_ai.response.model",
    "gen_ai.system_instructions",
    "gen_ai.input.messages",
    "gen_ai.output.messages",
    "gen_ai.tool.name",
    "gen_ai.tool.call.id",
    "gen_ai.tool.call.arguments",
    "gen_ai.tool.call.result",
)


def trajectory_text(name: str, spans: Sequence[Span]) -> str:
    """Keep record order and original identities, without timestamps or unknown attributes."""
    if not spans:
        raise misuse(TypeError(f"{name}: recorded spans are required"))
    try:
        return canonical_json(
            [
                {
                    "name": span["name"],
                    "spanId": span["spanId"],
                    **({"parentSpanId": span["parentSpanId"]} if "parentSpanId" in span else {}),
                    "status": span["status"],
                    "attributes": {
                        key: span["attributes"][key]
                        for key in _ATTRIBUTES
                        if key in span["attributes"]
                    },
                }
                for span in spans
            ]
        )
    except Exception as error:
        raise misuse(
            TypeError(f"{name}: recorded spans cannot be rendered: {error_message(error)}")
        ) from error
