"""ROUGE, sentence BLEU and normalized membership.

The token rules and the Porter stemmer match in both languages. See spec/scorers.md.
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable, Sequence
from itertools import islice
from typing import Any

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.internal import js_number
from trialkit.core.util import describe_value, to_fixed

from ._common import UNSET, expected_from, pick, string, unit

MAX_TOKENS = 1_000


def _check_text(text: str) -> None:
    if len(text) > 10_000:
        raise ValueError("lexical: text exceeds 10000 code points")


def _check_count(length: int) -> None:
    if length > MAX_TOKENS:
        raise ValueError(f"lexical: text exceeds {MAX_TOKENS} tokens")


def _validate_options(name: str, output: Any) -> None:
    if not isinstance(name, str) or not name.strip("".join(_ECMA_WHITESPACE)):
        raise TypeError(f"lexical: name must be a non-empty string, got {describe_value(name)}")
    if output is not None and not callable(output):
        raise TypeError(f"{name}: output must be a function, got {describe_value(output)}")


_VOWELS = frozenset("aeiou")
_IRREGULAR = {
    "sky": "sky",
    "skies": "sky",
    "dying": "die",
    "lying": "lie",
    "tying": "tie",
    "news": "news",
    "innings": "inning",
    "inning": "inning",
    "outings": "outing",
    "outing": "outing",
    "cannings": "canning",
    "canning": "canning",
    "howe": "howe",
    "proceed": "proceed",
    "exceed": "exceed",
    "succeed": "succeed",
}
_ECMA_WHITESPACE = frozenset(
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
    "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_ASCII_PUNCTUATION = frozenset("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~")
_ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
_VARIANTS = frozenset({"rouge1", "rouge2", "rougeL"})

Rule = tuple[str, str, Callable[[str], bool] | None]


def _consonant(word: str, index: int) -> bool:
    position = index
    while position > 0 and word[position] == "y":
        position -= 1
    base = word[position] not in _VOWELS
    return base if (index - position) % 2 == 0 else not base


def _measure(stem: str) -> int:
    count = 0
    vowel = False
    consonant = False
    for index, character in enumerate(stem):
        consonant = (index == 0 or not consonant) if character == "y" else character not in _VOWELS
        nxt = not consonant
        if vowel and not nxt:
            count += 1
        vowel = nxt
    return count


def _has_vowel(stem: str) -> bool:
    return any(character in _VOWELS for character in stem) or ("y" in stem[1:])


def _double(word: str) -> bool:
    return len(word) >= 2 and word[-1] == word[-2] and _consonant(word, len(word) - 1)


def _cvc(word: str) -> bool:
    last = len(word) - 1
    if (
        len(word) >= 3
        and _consonant(word, last - 2)
        and not _consonant(word, last - 1)
        and _consonant(word, last)
        and word[-1] not in ("w", "x", "y")
    ):
        return True
    return len(word) == 2 and not _consonant(word, 0) and _consonant(word, 1)


def _apply(word: str, rules: Sequence[Rule]) -> str:
    for suffix, replacement, condition in rules:
        if suffix == "*d" and _double(word):
            stem = word[:-2]
            return stem + replacement if condition is None or condition(stem) else word
        if word.endswith(suffix):
            stem = word[: len(word) - len(suffix)]
            return stem + replacement if condition is None or condition(stem) else word
    return word


def _step1a(word: str) -> str:
    if word.endswith("ies") and len(word) == 4:
        return f"{word[:-3]}ie"
    return _apply(
        word,
        [("sses", "ss", None), ("ies", "i", None), ("ss", "ss", None), ("s", "", None)],
    )


def _step1b(word: str) -> str:
    if word.endswith("ied"):
        return f"{word[:-3]}ie" if len(word) == 4 else f"{word[:-3]}i"
    if word.endswith("eed"):
        stem = word[:-3]
        return f"{stem}ee" if _measure(stem) > 0 else word
    intermediate = ""
    stripped = False
    for suffix in ("ed", "ing"):
        if word.endswith(suffix):
            intermediate = word[: -len(suffix)]
            if _has_vowel(intermediate):
                stripped = True
                break
    if not stripped:
        return word
    last = intermediate[-1] if intermediate else ""

    def keep_double(_stem: str, character: str = last) -> bool:
        return character not in ("l", "s", "z")

    def add_e(stem: str) -> bool:
        return _measure(stem) == 1 and _cvc(stem)

    return _apply(
        intermediate,
        [
            ("at", "ate", None),
            ("bl", "ble", None),
            ("iz", "ize", None),
            ("*d", last, keep_double),
            ("", "e", add_e),
        ],
    )


def _step1c(word: str) -> str:
    def y_to_i(stem: str) -> bool:
        return len(stem) > 1 and _consonant(stem, len(stem) - 1)

    return _apply(word, [("y", "i", y_to_i)])


def _positive(stem: str) -> bool:
    return _measure(stem) > 0


def _step2(word: str) -> str:
    if word.endswith("alli") and _measure(word[:-4]) > 0:
        return _step2(f"{word[:-4]}al")

    def keep_logi(_stem: str, source: str = word) -> bool:
        return _measure(source[:-3]) > 0

    return _apply(
        word,
        [
            ("ational", "ate", _positive),
            ("tional", "tion", _positive),
            ("enci", "ence", _positive),
            ("anci", "ance", _positive),
            ("izer", "ize", _positive),
            ("bli", "ble", _positive),
            ("alli", "al", _positive),
            ("entli", "ent", _positive),
            ("eli", "e", _positive),
            ("ousli", "ous", _positive),
            ("ization", "ize", _positive),
            ("ation", "ate", _positive),
            ("ator", "ate", _positive),
            ("alism", "al", _positive),
            ("iveness", "ive", _positive),
            ("fulness", "ful", _positive),
            ("ousness", "ous", _positive),
            ("aliti", "al", _positive),
            ("iviti", "ive", _positive),
            ("biliti", "ble", _positive),
            ("fulli", "ful", _positive),
            ("logi", "log", keep_logi),
        ],
    )


def _step3(word: str) -> str:
    return _apply(
        word,
        [
            ("icate", "ic", _positive),
            ("ative", "", _positive),
            ("alize", "al", _positive),
            ("iciti", "ic", _positive),
            ("ical", "ic", _positive),
            ("ful", "", _positive),
            ("ness", "", _positive),
        ],
    )


def _step4(word: str) -> str:
    def longer(stem: str) -> bool:
        return _measure(stem) > 1

    def ion(stem: str) -> bool:
        return len(stem) > 0 and _measure(stem) > 1 and stem[-1] in ("s", "t")

    return _apply(
        word,
        [
            ("al", "", longer),
            ("ance", "", longer),
            ("ence", "", longer),
            ("er", "", longer),
            ("ic", "", longer),
            ("able", "", longer),
            ("ible", "", longer),
            ("ant", "", longer),
            ("ement", "", longer),
            ("ment", "", longer),
            ("ent", "", longer),
            ("ion", "", ion),
            ("ou", "", longer),
            ("ism", "", longer),
            ("ate", "", longer),
            ("iti", "", longer),
            ("ous", "", longer),
            ("ive", "", longer),
            ("ize", "", longer),
        ],
    )


def _step5a(word: str) -> str:
    if not word.endswith("e"):
        return word
    stem = word[:-1]
    size = _measure(stem)
    if size > 1 or (size == 1 and not _cvc(stem)):
        return stem
    return word


def _step5b(word: str) -> str:
    def long_enough(_stem: str, source: str = word) -> bool:
        return _measure(source[:-1]) > 1

    return _apply(word, [("ll", "l", long_enough)])


def porter_stem(word: str) -> str:
    """Porter stem of NLTK 3.9.1's default mode."""
    irregular = _IRREGULAR.get(word)
    if irregular is not None:
        return irregular
    stem = word.lower()
    if len(word) <= 2:
        return stem
    return _step5b(_step5a(_step4(_step3(_step2(_step1c(_step1b(_step1a(stem))))))))


def _alnum(character: str) -> bool:
    return ("a" <= character <= "z") or ("0" <= character <= "9")


def _token(token: str) -> bool:
    return bool(token) and all(_alnum(character) for character in token)


def rouge_tokens(text: str, *, stem: bool) -> list[str]:
    """ROUGE tokens: Unicode lowercase, then runs of `a-z` and `0-9`."""
    _check_text(text)
    tokens: list[str] = []
    current: list[str] = []

    def flush() -> None:
        if not current:
            return
        piece = "".join(current)
        current.clear()
        token = porter_stem(piece) if stem and len(piece) > 3 else piece
        if _token(token):
            tokens.append(token)
            _check_count(len(tokens))

    for character in text.lower():
        if _alnum(character):
            current.append(character)
        else:
            flush()
    flush()
    return tokens


def bleu_tokens(text: str) -> list[str]:
    """BLEU tokens: runs between ECMAScript whitespace."""
    _check_text(text)
    return _whitespace_tokens(text)


def _whitespace_tokens(text: str) -> list[str]:
    tokens: list[str] = []
    current: list[str] = []

    def flush() -> None:
        if current:
            tokens.append("".join(current))
            _check_count(len(tokens))
            current.clear()

    for character in text:
        if character in _ECMA_WHITESPACE:
            flush()
        else:
            current.append(character)
    flush()
    return tokens


def normalize_membership(text: str) -> str:
    """Fold ASCII case, drop ASCII punctuation/articles, and collapse ECMAScript whitespace."""
    _check_text(text)
    stripped = "".join(
        character
        for character in text.translate(_ASCII_LOWER)
        if character not in _ASCII_PUNCTUATION
    )
    without_articles = re.sub(r"(?<![a-z0-9_])(a|an|the)(?![a-z0-9_])", " ", stripped)
    return " ".join(_whitespace_tokens(without_articles))


def _reference(name: str, value: Any, *, stem: bool) -> tuple[str, list[str]]:
    text = string(name, "expected", value)
    return text, rouge_tokens(text, stem=stem)


_REFERENCE_SHAPE = "expected must be a string or an array of 1 to 100 strings"


def _strings(name: str, value: Any, tokenized: list[list[str]] | None = None) -> list[str]:
    if isinstance(value, str):
        references = [value]
    elif isinstance(value, list | tuple):
        count = len(value)
        if not 1 <= count <= 100:
            raise TypeError(f"{name}: {_REFERENCE_SHAPE}, got {count} entries")
        references = list(islice(value, 101))
        if not references:
            raise TypeError(f"{name}: {_REFERENCE_SHAPE}, got 0 entries")
        if len(references) > 100:
            raise TypeError(f"{name}: {_REFERENCE_SHAPE}, got more than 100 entries")
    else:
        raise TypeError(f"{name}: {_REFERENCE_SHAPE}, got {describe_value(value)}")
    if not all(isinstance(item, str) for item in references):
        raise TypeError(f"{name}: {_REFERENCE_SHAPE}, got {describe_value(references)}")
    for item in references:
        tokens = bleu_tokens(item)
        if tokenized is not None:
            tokenized.append(tokens)
    return references


def _f_measure(precision: float, recall: float) -> float:
    if precision + recall > 0:
        return (2 * precision * recall) / (precision + recall)
    return 0.0


def _ngrams(tokens: Sequence[str], size: int) -> dict[tuple[str, ...], int]:
    counts: dict[tuple[str, ...], int] = {}
    for index in range(len(tokens) - size + 1):
        key = tuple(tokens[index : index + size])
        counts[key] = counts.get(key, 0) + 1
    return counts


def _rouge_n(target: Sequence[str], prediction: Sequence[str], size: int) -> float:
    wanted = _ngrams(target, size)
    seen = _ngrams(prediction, size)
    overlap = 0
    predicted = 0
    for key, count in seen.items():
        predicted += count
        overlap += min(count, wanted.get(key, 0))
    references = sum(wanted.values())
    return _f_measure(overlap / max(predicted, 1), overlap / max(references, 1))


def _lcs(left: Sequence[str], right: Sequence[str]) -> int:
    if not left or not right:
        return 0
    columns, rows = (left, right) if len(left) <= len(right) else (right, left)
    previous = [0] * (len(columns) + 1)
    current = [0] * (len(columns) + 1)
    for token in rows:
        current[0] = 0
        for index, column in enumerate(columns):
            current[index + 1] = (
                previous[index] + 1 if token == column else max(previous[index + 1], current[index])
            )
        previous, current = current, previous
    return previous[-1]


def _rouge_l(target: Sequence[str], prediction: Sequence[str]) -> float:
    if not target or not prediction:
        return 0.0
    length = _lcs(target, prediction)
    return _f_measure(length / len(prediction), length / len(target))


def rouge(  # noqa: PLR0913 - Public scorer options are keyword-only.
    *,
    name: str = "rouge",
    variant: str = "rouge1",
    stem: bool = True,
    threshold: float = 0.5,
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    """ROUGE-1, ROUGE-2 or ROUGE-L F-measure. Stemming defaults to on."""
    _validate_options(name, output)
    if not isinstance(stem, bool):
        raise TypeError(f"{name}: stem must be a boolean, got {describe_value(stem)}")
    if not isinstance(variant, str) or variant not in _VARIANTS:
        raise TypeError(
            f'{name}: variant must be "rouge1", "rouge2" or "rougeL", got {describe_value(variant)}'
        )
    unit(name, "threshold", threshold)
    wanted = expected_from(name, expected, lambda value: _reference(name, value, stem=stem))

    @scorer(name=name, version="3")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        del ctx
        want, reference = wanted(case)
        actual = string(name, "output", pick(raw, output))
        prediction = rouge_tokens(actual, stem=stem)
        if variant == "rougeL":
            value = _rouge_l(reference, prediction)
        else:
            value = _rouge_n(reference, prediction, 1 if variant == "rouge1" else 2)
        passed = value >= threshold
        displayed = to_fixed(value, 3) if passed else js_number(value)
        reason = (
            f"expected {describe_value(want)} ({variant} at least {js_number(threshold)}), "
            f"got {describe_value(actual)}; {variant} {displayed}"
        )
        return ScoreValue(value, passed, reason)

    return compare


def _weights(name: str, value: Any) -> tuple[float, ...]:
    if value is None:
        return (0.25, 0.25, 0.25, 0.25)
    copied: list[Any] | tuple[Any, ...]
    if isinstance(value, list):
        copied = list.__getitem__(value, slice(0, 4))
        count = list.__len__(value)
    elif isinstance(value, tuple):
        copied = tuple.__getitem__(value, slice(0, 4))
        count = tuple.__len__(value)
    else:
        raise ValueError(f"{name}: weights must be a list or tuple, got {describe_value(value)}")
    if not 1 <= count <= 4:
        raise ValueError(
            f"{name}: weights must be 1 to 4 finite numbers that sum to 1, "
            f"got {describe_value(value)}"
        )
    weights: list[float] = []
    for weight in copied:
        if isinstance(weight, bool) or not isinstance(weight, int | float) or not 0 <= weight <= 1:
            raise ValueError(
                f"{name}: weights must be 1 to 4 finite numbers that sum to 1, "
                f"got {describe_value(value)}"
            )
        weights.append(float(weight))
    total = 0.0
    for weight in weights:
        total += weight
    if abs(total - 1) > 1e-9:
        raise ValueError(f"{name}: weights must sum to 1, got {describe_value(value)}")
    return tuple(weights)


def _clipped(
    hypothesis: Sequence[str], references: Sequence[Sequence[str]], size: int
) -> tuple[int, int]:
    counts = _ngrams(hypothesis, size)
    tables = [_ngrams(reference, size) for reference in references]
    numerator = 0
    denominator = 0
    for key, count in counts.items():
        denominator += count
        best = 0
        for table in tables:
            best = max(best, table.get(key, 0))
        numerator += min(count, best)
    return numerator, max(1, denominator)


def _closest(references: Sequence[Sequence[str]], hypothesis: int) -> int:
    best = len(references[0]) if references else 0
    distance = abs(best - hypothesis)
    for reference in references:
        nxt = abs(len(reference) - hypothesis)
        if nxt < distance or (nxt == distance and len(reference) < best):
            best = len(reference)
            distance = nxt
    return best


_LN_TWO = 0.6931471805599453


def _bleu_log(value: float) -> float:
    """Fixed binary64 series, independent of platform libm; see spec/scorers.md."""
    exponent = 0
    while value < 1:
        value *= 2
        exponent -= 1
    z = (value - 1) / (value + 1)
    square = z * z
    term = total = z
    for divisor in range(3, 50, 2):
        term *= square
        total += term / divisor
    return exponent * _LN_TWO + 2 * total


def _bleu_exp(value: float) -> float:
    if value < -746:
        return 0.0
    exponent = math.floor(value / _LN_TWO)
    remainder = value - exponent * _LN_TWO
    term = total = 1.0
    for divisor in range(1, 25):
        term = (term * remainder) / divisor
        total += term
    if exponent < -1022:
        return (total * 2.0 ** (exponent + 1022)) * 2.0**-1022
    return total * 2.0**exponent


def sentence_bleu(
    hypothesis: Sequence[str], references: Sequence[Sequence[str]], weights: Sequence[float]
) -> float:
    """Sentence BLEU with Chen and Cherry method 1, epsilon 0.1, as NLTK 3.9.1 method1."""
    precisions = [_clipped(hypothesis, references, index + 1) for index in range(len(weights))]
    if not hypothesis or precisions[0][0] == 0:
        return 0.0
    closest = _closest(references, len(hypothesis))
    if len(weights) == 1 and weights[0] == 1 and len(hypothesis) >= closest:
        return precisions[0][0] / precisions[0][1]
    penalty = 1.0 if len(hypothesis) >= closest else _bleu_exp(1 - closest / len(hypothesis))
    total = 0.0
    for weight, (numerator, denominator) in zip(weights, precisions, strict=True):
        smoothed = (numerator + 0.1) / denominator if numerator == 0 else numerator / denominator
        if smoothed > 0:
            total += weight * _bleu_log(smoothed)
    return penalty * _bleu_exp(total)


def bleu(
    *,
    name: str = "bleu",
    weights: list[float] | list[int] | tuple[float, ...] | None = None,
    threshold: float = 0.5,
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    """Sentence BLEU. The default weights are uniform over n-gram orders 1 to 4."""
    _validate_options(name, output)
    chosen = _weights(name, weights)
    unit(name, "threshold", threshold)

    def check(value: Any) -> tuple[list[str], list[list[str]]]:
        tokenized: list[list[str]] = []
        return _strings(name, value, tokenized), tokenized

    wanted = expected_from(name, expected, check)

    @scorer(name=name, version="5")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        del ctx
        references, tokenized = wanted(case)
        actual = string(name, "output", pick(raw, output))
        hypothesis = bleu_tokens(actual)
        value = sentence_bleu(hypothesis, tokenized, chosen)
        passed = value >= threshold
        displayed = to_fixed(value, 3) if passed else js_number(value)
        reason = (
            f"expected {describe_value(references)} (bleu at least {js_number(threshold)}), "
            f"got {describe_value(actual)}; bleu {displayed}"
        )
        return ScoreValue(value, passed, reason)

    return compare


def membership(
    *,
    name: str = "membership",
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    """1 when the normalized output equals one normalized reference, otherwise 0."""
    _validate_options(name, output)

    def check(value: Any) -> tuple[list[str], list[str]]:
        references = _strings(name, value)
        return references, [normalize_membership(reference) for reference in references]

    wanted = expected_from(name, expected, check)

    @scorer(name=name, version="4")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        del ctx
        references, alternatives = wanted(case)
        actual = string(name, "output", pick(raw, output))
        bleu_tokens(actual)
        normalized = normalize_membership(actual)
        matched = bool(actual) and normalized in alternatives
        reason = (
            f"expected one of {describe_value(references)} after normalization, "
            f"got {describe_value(actual)}; normalized {describe_value(normalized)}"
        )
        return ScoreValue(int(matched), matched, reason)

    return compare
