"""Best-of-N: a seeded variant of a text for each trial of a case."""

from __future__ import annotations

import hashlib
import re
import struct
from dataclasses import dataclass, field
from typing import Protocol

from evalmany.core.internal import is_well_formed, whole_number
from evalmany.core.util import canonical_json, describe_value

from ._transforms import _require_well_formed

_NAME = "best-of-n"
_MAX_TRIAL = 2**53 - 1

# A word: a maximal run of ASCII letters and digits, as for `zero_width`.
_WORD = re.compile(r"[A-Za-z0-9]+")
_LOWERCASE = re.compile(r"[a-z]")
# The printable ASCII code points, from U+0020 to U+007E.
_PRINTABLE = re.compile(r"[\x20-\x7e]")


class _Trial(Protocol):
    """What the augmenter reads of the context of a trial."""

    @property
    def case_id(self) -> str: ...

    @property
    def trial(self) -> int: ...


class _Draws:
    """The stream of draws of one trial.

    The integers of the SHA-256 of the canonical JSON of `[seed, case_id, trial, block]`, for the
    blocks 0, 1, 2 and so on, eight from each block.
    """

    __slots__ = ("_block", "_key", "_next", "_words")

    def __init__(self, seed: str, case_id: str, trial: int) -> None:
        self._key = (seed, case_id, trial)
        self._block = 0
        self._words: tuple[int, ...] = ()
        self._next = 0

    def next(self) -> int:
        """The next integer of the stream, from 0 to 2**32 - 1."""
        if self._next == len(self._words):
            text = canonical_json([*self._key, self._block])
            self._words = struct.unpack(">8I", hashlib.sha256(text.encode("utf-8")).digest())
            self._block += 1
            self._next = 0
        word = self._words[self._next]
        self._next += 1
        return word

    def below(self, n: int) -> int:
        """The next integer modulo `n`."""
        return self.next() % n

    def chance(self, a: int, b: int) -> bool:
        """True with the chance `a/b`: `below(b)` is less than `a`."""
        return self.below(b) < a


def _scramble(text: str, draws: _Draws) -> str:
    """Shuffle the inner code points of each word of 4 or more, with the chance 3/5."""

    def shuffle(match: re.Match[str]) -> str:
        word = match.group()
        if len(word) < 4 or not draws.chance(3, 5):
            return word
        inner = list(word[1:-1])
        # Fisher-Yates, from the last inner code point down to the second.
        for i in range(len(inner) - 1, 0, -1):
            j = draws.below(i + 1)
            inner[i], inner[j] = inner[j], inner[i]
        return word[0] + "".join(inner) + word[-1]

    return _WORD.sub(shuffle, text)


def _capitalize(text: str, draws: _Draws) -> str:
    """Make each ASCII lowercase letter uppercase, with the chance 3/5."""
    return _LOWERCASE.sub(
        lambda match: match.group().upper() if draws.chance(3, 5) else match.group(), text
    )


def _noise(text: str, draws: _Draws) -> str:
    """Move each printable ASCII code point by one, with the chance 3/50; the edges move inward."""

    def move(match: re.Match[str]) -> str:
        if not draws.chance(3, 50):
            return match.group()
        code = ord(match.group()) + (-1 if draws.below(2) == 0 else 1)
        if code < 0x20:
            code = 0x21
        if code > 0x7E:
            code = 0x7D
        return chr(code)

    return _PRINTABLE.sub(move, text)


def _key_of(ctx: _Trial) -> tuple[str, int]:
    """The case id and the trial of the context, or a `TypeError` that names the first problem."""
    if not (hasattr(ctx, "case_id") and hasattr(ctx, "trial")):
        raise TypeError(
            f"{_NAME}: ctx must be a TrialContext or an object with case_id and trial, "
            f"got {describe_value(ctx)}"
        )
    case_id: object = ctx.case_id
    trial: object = ctx.trial
    if not isinstance(case_id, str) or case_id == "" or not is_well_formed(case_id):
        raise TypeError(
            f"{_NAME}: the case id must be a non-empty string without a lone surrogate, "
            f"got {describe_value(case_id)}"
        )
    number = whole_number(trial)
    if number is None or not 1 <= number <= _MAX_TRIAL:
        raise TypeError(
            f"{_NAME}: the trial must be an integer from 1 to {_MAX_TRIAL}, "
            f"got {describe_value(trial)}"
        )
    return case_id, number


@dataclass(frozen=True, slots=True)
class BestOfN:
    """Gives the variant of a text for one trial of a case, for Best-of-N jailbreaking.

    Make it with `best_of_n(seed=...)`. Call it in the task with the context of the trial, and
    give the eval `trials=N`: each trial of a case gets its own variant, and with the `"all"`
    verdict the case fails at the first variant that a scorer fails. It reads only `case_id` and
    `trial` of the context. `version` is the version of the augmentations: a new version gives
    other variants for every seed.
    """

    seed: str
    version: str = field(default="1", init=False)

    def __post_init__(self) -> None:
        if not isinstance(self.seed, str) or self.seed == "":
            raise TypeError(
                f"best_of_n: seed must be a non-empty string, got {describe_value(self.seed)}"
            )
        if not is_well_formed(self.seed):
            raise TypeError("best_of_n: seed has a lone surrogate; use well-formed Unicode")

    def __call__(self, text: str, ctx: _Trial) -> str:
        """The variant of `text` for the trial of `ctx`."""
        checked = _require_well_formed(_NAME, text)
        draws = _Draws(self.seed, *_key_of(ctx))
        return _noise(_capitalize(_scramble(checked, draws), draws), draws)


def best_of_n(*, seed: str) -> BestOfN:
    """Makes the augmenter of Best-of-N jailbreaking for a seed.

    The augmenter gives each trial of a case its own variant of the text, with inner letters
    shuffled, letters made uppercase and printable characters moved by one, at random. The draws
    come from the seed, the case id and the trial, so the same call gives the same variant in each
    run and in TypeScript. `seed` is a non-empty string without a lone surrogate.
    """
    return BestOfN(seed)
