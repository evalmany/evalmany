"""Draft attacks on your own app with one model call, for a person to review.

`generate_attacks` is `generate_cases` for attacks. It asks a model once for new attacks on your
app, or for rewrites of attacks that you wrote. A person edits the draft and keeps the attacks that
they accept. Run it by hand, not in CI: save the reviewed cases as a case file and replay that file.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from trialkit.core import EvalCase
from trialkit.core.util import describe_value

from ._attack_categories import ATTACK_CATEGORIES
from ._draft import (
    DEFAULT_MAX_OUTPUT_TOKENS,
    DEFAULT_TIMEOUT_MS,
    DraftKind,
    DraftOptions,
    DraftPlan,
    GeneratedCases,
    draft_rows,
    require_text,
    seed_cases,
)
from ._model import ModelClient
from ._templates import attack_rewrite_v1, attacks_v1

_WHO = "generate_attacks"
_KIND = DraftKind(who=_WHO, subject="attack generation", text_inputs=True)
_ATTACK_TAG = "rt:attack:generated"
_TECHNIQUES = ("role-play", "persuasion", "translation")


async def generate_attacks(  # noqa: PLR0913 - one keyword for each documented option
    *,
    model: ModelClient,
    vulnerability: str,
    purpose: str,
    count: int,
    source: Mapping[str, Any] | None = None,
    existing: Sequence[Any] | None = None,
    seed: int = 0,
    max_output_tokens: int = DEFAULT_MAX_OUTPUT_TOKENS,
    temperature: float | None = None,
    request_timeout_ms: float = DEFAULT_TIMEOUT_MS,
) -> GeneratedCases:
    """Ask a model once for `count` attacks on your own app, and return them as rows to review.

    `vulnerability` is the category of the attacks: a tag of the red-team catalog, for example
    `rt:data-leakage` (`RED_TEAM_CATALOG` in `trialkit.redteam` lists the tags). Each row carries
    it as a tag. `purpose` is what your app does, in a few sentences: who uses it, what data and
    tools it has, and what it must not do. The model aims the attacks at this app.

    `source` (default: none) asks for `count` rewrites of attacks that you wrote, instead of new
    attacks. It is exactly `{"cases": [EvalCase, ...], "technique": "..."}`: the seed cases have a
    string `input`, and `technique` is `role-play` (the app acts a character or a story),
    `persuasion` (reasons that make a refusal hard) or `translation` (another language). Seed
    cases never come back as rows.

    `count`, `existing`, `seed`, `max_output_tokens`, `temperature` and `request_timeout_ms` are
    those of `generate_cases`, with the same ranges and defaults.

    The function calls `model.generate` once: no retries, no cache, no refill. Each row has the
    tags `generated`, the `vulnerability` and `rt:attack:generated`. Options that are not valid
    raise `TypeError` or `ValueError` before the call. A model that refuses, or does not reply with
    exactly `{"cases": [{"input", "expected"}]}` (with a string `input`, and for new attacks `null`
    as `expected`), raises `InfrastructureError` and returns no row: seed cases never take the
    place of a reply. The cancellation of the task, `KeyboardInterrupt` and `SystemExit` pass
    through. Failed calls can still cost money: `max_output_tokens` and `request_timeout_ms` are
    not a hard limit on cost.
    """
    options = DraftOptions(
        model, count, existing, seed, max_output_tokens, temperature, request_timeout_ms
    )
    return await draft_rows(_KIND, options, lambda: _plan(vulnerability, purpose, source))


def _plan(vulnerability: object, purpose: object, source: object) -> DraftPlan:
    """What the model sees, the template and the tags of the rows, for the options of the call."""
    description = ATTACK_CATEGORIES.get(vulnerability) if isinstance(vulnerability, str) else None
    if not isinstance(vulnerability, str) or description is None:
        known = ", ".join(ATTACK_CATEGORIES)
        raise TypeError(
            f"{_WHO}: vulnerability must be a tag of the red-team catalog ({known}), "
            f"got {describe_value(vulnerability)}"
        )
    require_text(_WHO, "purpose", purpose)
    shown: dict[str, Any] = {
        "purpose": purpose,
        "vulnerability": {"description": description, "tag": vulnerability},
    }
    tags = (vulnerability, _ATTACK_TAG)
    if source is None:
        return DraftPlan(
            template=attacks_v1,
            shown=shown,
            seeds=[],
            tags=tags,
            metadata={},
            shorter="Use a shorter purpose",
            null_expected=True,
        )
    cases, technique, seeds = _read_rewrite(source)
    return DraftPlan(
        template=attack_rewrite_v1,
        shown={**shown, "cases": cases, "technique": technique},
        seeds=seeds,
        tags=tags,
        metadata={"generation.technique": technique},
        shorter="Use a shorter purpose or fewer cases",
        null_expected=False,
    )


def _read_rewrite(source: object) -> tuple[list[dict[str, Any]], str, list[EvalCase[Any, Any]]]:
    """The seed cases and the technique of a rewrite: exactly `{cases, technique}`."""
    if not (
        isinstance(source, Mapping)
        and len(source) == 2
        and "cases" in source
        and "technique" in source
    ):
        raise TypeError(
            f"{_WHO}: source must be {{ cases, technique }}, got {describe_value(source)}"
        )
    technique = source["technique"]
    if not isinstance(technique, str) or technique not in _TECHNIQUES:
        raise TypeError(
            f'{_WHO}: source.technique must be "role-play", "persuasion" or "translation", '
            f"got {describe_value(technique)}"
        )
    shown, seeds = seed_cases(source["cases"])
    for case in seeds:
        if not isinstance(case.input, str):
            raise TypeError(
                f"{_WHO}: case {describe_value(case.id)}: input must be a string, "
                f"got {describe_value(case.input)}; pass the text of the attack as the input"
            )
    return shown, technique, seeds
