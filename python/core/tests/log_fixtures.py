"""Expand the compact input and expected text of log-bounds.json for both Python adapters."""

from __future__ import annotations

from typing import Any

from python.core.tests.support import revive
from trialkit.core import Attachment
from trialkit.core._logs import LOG_ATTACHMENT


def attachments(groups: list[dict[str, Any]]) -> tuple[Attachment, ...]:
    entries: list[Attachment] = []
    for group in groups:
        for _ in range(group.get("count", 1)):
            entries.append(
                Attachment(
                    LOG_ATTACHMENT,
                    {
                        "sequence": group.get("sequence", len(entries) + 1),
                        "offsetMs": group.get("offsetMs", 0),
                        "message": revive(group["message"]),
                        **({"data": group["data"]} if "data" in group else {}),
                    },
                )
            )
    return tuple(entries)


def lines(specifications: list[Any]) -> list[str]:
    result: list[str] = []
    for specification in specifications:
        if isinstance(specification, str):
            result.append(specification)
            continue
        repeat = specification.get("repeat", {})
        suffix = repeat.get("text", "") * repeat.get("count", 0) + specification.get("suffix", "")
        for index in range(specification.get("count", 1)):
            prefix = specification.get("template", specification.get("prefix", ""))
            result.append(
                prefix.replace("{n}", str(index + specification.get("start", 1))) + suffix
            )
    return result
