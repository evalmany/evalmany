import json
from pathlib import Path

import pytest

from trialkit.judge._sentences import split_sentences

_FIXTURE = Path(__file__).parents[3] / "spec" / "fixtures" / "decisions" / "sentences.json"
_CASES = json.loads(_FIXTURE.read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", _CASES, ids=[case["name"] for case in _CASES])
def test_splits_the_sentences_of_the_fixture(case: dict[str, object]) -> None:
    assert split_sentences(str(case["text"])) == case["sentences"]
