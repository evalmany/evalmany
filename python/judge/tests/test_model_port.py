"""`trialkit.judge` re-exports the model port of `trialkit.core`, and its factories refuse typos."""

from __future__ import annotations

from typing import Any

import pytest

import trialkit.core
import trialkit.judge

PORT = ["JsonSchema", "ModelClient", "ModelMessage", "ModelReply", "ModelRequest", "from_function"]


@pytest.mark.parametrize("name", PORT)
def test_the_judge_package_re_exports_the_port_of_core(name: str) -> None:
    assert name in trialkit.judge.__all__
    assert getattr(trialkit.judge, name) is getattr(trialkit.core, name)


@pytest.mark.parametrize(
    "factory",
    [
        trialkit.judge.rubric_judge,
        trialkit.judge.classifier_judge,
        trialkit.judge.trajectory_judge,
        trialkit.judge.metric_judge,
        trialkit.judge.pairwise_judge,
        trialkit.judge.openai_model,
        trialkit.judge.anthropic_model,
    ],
)
def test_a_factory_refuses_a_keyword_that_is_no_option(factory: Any) -> None:
    with pytest.raises(TypeError, match="bogus"):
        factory(bogus=1)
