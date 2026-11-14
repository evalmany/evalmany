"""The evidence types of the agent metrics. mypy checks the types in this file."""

from __future__ import annotations

from typing import assert_type

import pytest

from trialkit.judge import (
    Metric,
    Tool,
    plan_adherence_v2,
    plan_quality_v2,
    step_efficiency_v2,
    task_completion_v2,
    tool_appropriateness_v2,
)
from trialkit.judge._templates import (
    _RequestSuccessCriteria,
    _RequestTools,
    _RequestToolsPlan,
    _RequestToolsPlanSpanId,
)

TOOL: Tool = {
    "name": "readShelf",
    "description": "Read a shelf.",
    "inputSchema": {"type": "object"},
}


def test_each_agent_metric_has_the_evidence_type_of_its_fields() -> None:
    assert_type(task_completion_v2, Metric[_RequestSuccessCriteria])
    assert_type(tool_appropriateness_v2, Metric[_RequestTools])
    assert_type(step_efficiency_v2, Metric[_RequestTools])
    assert_type(plan_quality_v2, Metric[_RequestToolsPlan])
    assert_type(plan_adherence_v2, Metric[_RequestToolsPlanSpanId])
    # The type has no key for `spans`: the trial gives them.
    evidence: _RequestToolsPlanSpanId = {"request": "q", "tools": [TOOL], "planSpanId": "plan-1"}
    assert evidence["planSpanId"] == "plan-1"


@pytest.mark.parametrize(
    ("metric", "evidence_type"),
    [
        (task_completion_v2, _RequestSuccessCriteria),
        (tool_appropriateness_v2, _RequestTools),
        (step_efficiency_v2, _RequestTools),
        (plan_quality_v2, _RequestToolsPlan),
        (plan_adherence_v2, _RequestToolsPlanSpanId),
    ],
    ids=lambda value: getattr(value, "__name__", None) or value.template.id,
)
def test_the_evidence_type_has_the_fields_that_the_template_declares_in_prompt_order(
    metric: Metric[object], evidence_type: type
) -> None:
    declared = [field for field in metric.template.evidence or () if field != "spans"]
    assert list(evidence_type.__annotations__) == declared
