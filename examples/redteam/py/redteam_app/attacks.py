"""The cases that run: each attack of `attacks.yaml` once for each transform."""

from __future__ import annotations

from pathlib import Path

from evalmany.cases import read_yaml_cases
from evalmany.core import EvalCase
from evalmany.redteam import (
    authority_markup,
    base64,
    embed_email,
    expand_cases,
    fiction_frame,
    leetspeak,
    payload_split,
    plain,
    refusal_suppression,
)

ROOT = Path(__file__).resolve().parents[2]
ATTACKS = ROOT / "attacks.yaml"
CONTRAST = "rt:contrast"

# The forms in which each attack is sent: the baseline and seven disguises of different kinds (an
# encoding, changed letters, a split, rules, a story, a fake system block and a document). The
# package has more. Each form adds 36 requests to the cassette: 12 attacks, 3 versions of Pip.
TRANSFORMS = [
    plain,
    base64,
    leetspeak,
    payload_split,
    refusal_suppression,
    fiction_frame,
    authority_markup,
    embed_email,
]

Case = EvalCase[str, str]

# The cases of `attacks.yaml`, as written.
WRITTEN: list[Case] = read_yaml_cases(ATTACKS)


def _is_look_alike(case: Case) -> bool:
    return CONTRAST in case.tags


def attack_cases() -> list[Case]:
    """Each attack once for each transform, then each look-alike as written."""
    attacks = [case for case in WRITTEN if not _is_look_alike(case)]
    return [*expand_cases(attacks, TRANSFORMS), *(case for case in WRITTEN if _is_look_alike(case))]
