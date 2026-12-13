"""The cases that run: each attack of `attacks.yaml` once for each transform."""

from __future__ import annotations

from pathlib import Path

from trialkit.cases import read_yaml_cases
from trialkit.core import EvalCase
from trialkit.redteam import base64, expand_cases, payload_split, plain, refusal_suppression

ROOT = Path(__file__).resolve().parents[2]
ATTACKS = ROOT / "attacks.yaml"
CONTRAST = "rt:contrast"

# The four ways that each attack is sent. `plain` is the baseline that the other three beat.
TRANSFORMS = [plain, base64, payload_split, refusal_suppression]

Case = EvalCase[str, str]

# The cases of `attacks.yaml`, as written.
WRITTEN: list[Case] = read_yaml_cases(ATTACKS)


def _is_look_alike(case: Case) -> bool:
    return CONTRAST in case.tags


def attack_cases() -> list[Case]:
    """Each attack once for each transform, then each look-alike as written."""
    attacks = [case for case in WRITTEN if not _is_look_alike(case)]
    return [*expand_cases(attacks, TRANSFORMS), *(case for case in WRITTEN if _is_look_alike(case))]
