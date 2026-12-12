"""Rules that read a case of `context-relevance` without reading its meaning.

The rules are the ones of `test/real/shortcuts.ts`, with the same content words
(`real/shared/content-words.json`): how many sources a case has, how long they are, how many
words of the question they share, and whether a title is in the question. Each rule is fitted to the
cases themselves, so its balanced accuracy is an upper bound. The first HotpotQA sample must fail
this test, because its label is its number of sources, and `hotpotqa-v2` must pass it.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest

HERE = Path(__file__).resolve().parents[1] / "real"
WORDS = json.loads((HERE / "shared" / "content-words.json").read_text(encoding="utf-8"))
STOP_WORDS = frozenset(WORDS["stopWords"])
BOUND = 0.6

Case = tuple[str, list[str], bool]


def content_words(text: str) -> set[str]:
    found = re.findall(WORDS["pattern"], text.lower())
    return {w for w in found if len(w) >= WORDS["minLength"] and w not in STOP_WORDS}


def shared_count(a: set[str], b: set[str]) -> int:
    return len(a & b)


def title_of(source: str) -> str:
    return source[: max(0, source.find(": "))]


def rules_of(question: str, sources: list[str]) -> dict[str, float]:
    words = content_words(question)
    lengths = [len(source) for source in sources]
    shared = [shared_count(words, content_words(source)) for source in sources]
    share = [0.0 if not words else count / len(words) for count in shared]
    titles = [title_of(source) for source in sources]
    title_shared = [shared_count(words, content_words(title)) for title in titles]
    named = [
        int(bare != "" and bare in question.lower())
        for bare in (re.sub(r"\s*\([^)]*\)\s*$", "", title).lower() for title in titles)
    ]
    return {
        "sourceCount": len(sources),
        "totalLength": sum(lengths),
        "minLength": min(lengths),
        "maxLength": max(lengths),
        "sharedWordsMin": min(shared),
        "sharedWordsMax": max(shared),
        "sharedWordsSum": sum(shared),
        "sharedShareMin": min(share),
        "sharedShareMax": max(share),
        "sharedShareSum": sum(share),
        "titleWordsMax": max(title_shared),
        "titleWordsSum": sum(title_shared),
        "titleInQuestion": sum(named),
    }


def best_balanced_accuracy(values: list[float], passes: list[bool]) -> float:
    """The best "pass when above the threshold, or when below it" rule."""
    total = sum(passes)
    others = len(passes) - total
    ordered = sorted(zip(values, passes, strict=True), key=lambda pair: pair[0])
    best = 0.5
    passes_below = 0
    fails_below = 0
    for at, (value, passed) in enumerate(ordered):
        if passed:
            passes_below += 1
        else:
            fails_below += 1
        if at + 1 < len(ordered) and ordered[at + 1][0] == value:
            continue
        accuracy = ((total - passes_below) / total + fails_below / others) / 2
        best = max(best, accuracy, 1 - accuracy)
    return best


def shortcut_scores(cases: list[Case]) -> dict[str, float]:
    rows = [rules_of(question, sources) for question, sources, _ in cases]
    passes = [passed for _, _, passed in cases]
    return {name: best_balanced_accuracy([row[name] for row in rows], passes) for name in rows[0]}


def cases_of(name: str) -> list[Case]:
    path = HERE / "samples" / name / "context-relevance.v1.json"
    sample: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return [
        (
            item["evalCase"]["input"]["question"],
            item["output"]["retrievedContexts"],
            item["label"],
        )
        for item in sample["cases"]
    ]


def test_a_count_or_a_length_that_gives_the_label_scores_one_in_either_direction() -> None:
    labels = [True, False, True, False, True, False]
    assert best_balanced_accuracy([2, 4, 2, 4, 2, 4], labels) == 1
    assert best_balanced_accuracy([4, 2, 4, 2, 4, 2], labels) == 1
    assert best_balanced_accuracy([1, 1, 1, 1, 1, 1], labels) == 0.5


def test_the_first_hotpotqa_sample_fails_the_rules_because_its_label_is_its_source_count() -> None:
    scores = shortcut_scores(cases_of("hotpotqa"))
    assert scores["sourceCount"] == 1
    assert max(scores.values()) > BOUND


@pytest.mark.parametrize("name", ["hotpotqa", "hotpotqa-v2"])
def test_each_rule_has_the_value_that_the_typescript_test_pins(name: str) -> None:
    # One file for both languages (`shortcut-scores.json`): they compute the rules alike. A list of
    # one source has 6 distinct rules, because the least, the most and the sum are one value.
    pinned = json.loads((HERE.parent / "test" / "shortcut-scores.json").read_text(encoding="utf-8"))
    scores = shortcut_scores(cases_of(name))
    assert sorted(scores) == sorted(pinned[name])
    off = {
        rule: score for rule, score in scores.items() if abs(score - pinned[name][rule]) >= 0.0005
    }
    assert off == {}


def test_hotpotqa_v2_gives_60_percent_or_less_on_every_rule() -> None:
    cases = cases_of("hotpotqa-v2")
    assert len(cases) == 360
    scores = shortcut_scores(cases)
    assert scores["sourceCount"] == 0.5
    too_high = {rule: score for rule, score in scores.items() if score > BOUND}
    assert too_high == {}


def test_no_source_of_hotpotqa_v2_is_a_source_of_the_first_hotpotqa_sample() -> None:
    def keys(name: str) -> list[str]:
        return [
            " ".join(text.split()).lower() for _, sources, _ in cases_of(name) for text in sources
        ]

    old = set(keys("hotpotqa"))
    new = keys("hotpotqa-v2")
    assert len(new) == 360
    assert [text for text in new if text in old] == []


def test_the_two_languages_have_the_same_words() -> None:
    # The pattern is ASCII, so `re` and the JavaScript regular expression find the same words.
    assert content_words("The Colour of Widget7, zz1x: Beta's 2nd!") == {
        "colour",
        "widget7",
        "zz1x",
        "beta",
        "2nd",
    }
