"""Model-graded scorers and model clients for trialkit."""

from trialkit.core import Scorer

from ._calibrate import CalibrationError, CalibrationReport, Disagreement, LabeledOutput, calibrate
from ._judge import classifier_judge, rubric_judge, trajectory_judge
from ._model import ModelClient, ModelMessage, ModelReply, ModelRequest, from_function, openai_model
from ._templates import (
    JudgeTemplate,
    agent_task_completion_v1,
    agent_tool_appropriateness_v1,
    classifier_v1,
    classifier_v2,
    conversation_consistency_v1,
    conversation_role_adherence_v1,
    load_template,
    rag_answer_relevance_v1,
    rag_context_sufficiency_v1,
    rag_faithfulness_v1,
    rubric_v1,
    rubric_v2,
    trajectory_v1,
)

__all__ = [
    "CalibrationError",
    "CalibrationReport",
    "Disagreement",
    "JudgeTemplate",
    "LabeledOutput",
    "ModelClient",
    "ModelMessage",
    "ModelReply",
    "ModelRequest",
    "Scorer",
    "agent_task_completion_v1",
    "agent_tool_appropriateness_v1",
    "calibrate",
    "classifier_judge",
    "classifier_v1",
    "classifier_v2",
    "conversation_consistency_v1",
    "conversation_role_adherence_v1",
    "from_function",
    "load_template",
    "openai_model",
    "rag_answer_relevance_v1",
    "rag_context_sufficiency_v1",
    "rag_faithfulness_v1",
    "rubric_judge",
    "rubric_v1",
    "rubric_v2",
    "trajectory_judge",
    "trajectory_v1",
]
