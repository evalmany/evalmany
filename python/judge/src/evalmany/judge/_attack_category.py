"""The category that a `vulnerability` names, for `generate_attacks` and `simulate_attacker`."""

from __future__ import annotations

from evalmany.core.adapter import misuse
from evalmany.core.util import describe_value

from ._attack_categories import ATTACK_CATEGORIES


def attack_category(who: str, vulnerability: object) -> dict[str, str]:
    """The category as the model sees it: its tag and the line of the red-team catalog for it.

    Any other value is misuse, and the message lists the tags.
    """
    description = ATTACK_CATEGORIES.get(vulnerability) if isinstance(vulnerability, str) else None
    if not isinstance(vulnerability, str) or description is None:
        known = ", ".join(ATTACK_CATEGORIES)
        raise misuse(
            TypeError(
                f"{who}: vulnerability must be a tag of the red-team catalog ({known}), "
                f"got {describe_value(vulnerability)}"
            )
        )
    return {"description": description, "tag": vulnerability}
