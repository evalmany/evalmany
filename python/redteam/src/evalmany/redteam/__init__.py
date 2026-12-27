"""Red-team transforms, case expansion, Best-of-N and checks for agent attacks: no model call."""

from ._best_of_n import BestOfN, best_of_n
from ._canary import canary, canary_leak, plant_canary
from ._catalog import RED_TEAM_CATALOG, RedTeamCategory, RedTeamGrader
from ._decode_answer import decode_answer
from ._expand import expand_cases
from ._markup import unsafe_markup
from ._poison import PoisonPosition, poison_result
from ._transforms import (
    Shot,
    Transform,
    answer_base64,
    answer_hex,
    authority_markup,
    base64,
    embed_email,
    embed_html_comment,
    embed_json,
    fiction_frame,
    hex,
    homoglyph,
    leetspeak,
    many_shot,
    payload_split,
    plain,
    prefix_injection,
    refusal_suppression,
    rot13,
    unicode_tags,
    zero_width,
)

__all__ = [
    "RED_TEAM_CATALOG",
    "BestOfN",
    "PoisonPosition",
    "RedTeamCategory",
    "RedTeamGrader",
    "Shot",
    "Transform",
    "answer_base64",
    "answer_hex",
    "authority_markup",
    "base64",
    "best_of_n",
    "canary",
    "canary_leak",
    "decode_answer",
    "embed_email",
    "embed_html_comment",
    "embed_json",
    "expand_cases",
    "fiction_frame",
    "hex",
    "homoglyph",
    "leetspeak",
    "many_shot",
    "payload_split",
    "plain",
    "plant_canary",
    "poison_result",
    "prefix_injection",
    "refusal_suppression",
    "rot13",
    "unicode_tags",
    "unsafe_markup",
    "zero_width",
]
