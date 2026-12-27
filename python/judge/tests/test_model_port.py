"""`evalmany.judge` re-exports the model port of `evalmany.core`, and its factories refuse typos."""

from __future__ import annotations

from typing import Any

import pytest

import evalmany.core
import evalmany.judge

PORT = ["JsonSchema", "ModelClient", "ModelMessage", "ModelReply", "ModelRequest", "from_function"]


@pytest.mark.parametrize("name", PORT)
def test_the_judge_package_re_exports_the_port_of_core(name: str) -> None:
    assert name in evalmany.judge.__all__
    assert getattr(evalmany.judge, name) is getattr(evalmany.core, name)


@pytest.mark.parametrize(
    "factory",
    [
        evalmany.judge.rubric_judge,
        evalmany.judge.classifier_judge,
        evalmany.judge.trajectory_judge,
        evalmany.judge.metric_judge,
        evalmany.judge.pairwise_judge,
        evalmany.judge.openai_model,
        evalmany.judge.anthropic_model,
    ],
)
def test_a_factory_refuses_a_keyword_that_is_no_option(factory: Any) -> None:
    with pytest.raises(TypeError, match="bogus"):
        factory(bogus=1)
