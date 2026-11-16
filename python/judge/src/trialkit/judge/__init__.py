"""Model-graded scorers and model clients for trialkit."""

from trialkit.core import Scorer

from ._calibrate import (
    CalibrationError,
    CalibrationReport,
    CalibrationResult,
    Disagreement,
    JudgeIdentity,
    LabeledOutput,
    calibrate,
)
from ._conversation import Conversation, ConversationTurn
from ._judge import classifier_judge, rubric_judge, trajectory_judge
from ._metric import metric_judge
from ._model import ModelClient, ModelMessage, ModelReply, ModelRequest, from_function, openai_model
from ._projection import RetrievalTurn, ToolDecision, retrieval_turns, tool_decisions
from ._templates import (
    JudgeTemplate,
    Metric,
    Tool,
    classifier_v1,
    classifier_v2,
    load_template,
    rubric_v1,
    rubric_v2,
    trajectory_v1,
)

__all__ = [
    "CalibrationError",
    "CalibrationReport",
    "CalibrationResult",
    "Conversation",
    "ConversationTurn",
    "Disagreement",
    "JudgeIdentity",
    "JudgeTemplate",
    "LabeledOutput",
    "Metric",
    "ModelClient",
    "ModelMessage",
    "ModelReply",
    "ModelRequest",
    "RetrievalTurn",
    "Scorer",
    "Tool",
    "ToolDecision",
    "calibrate",
    "classifier_judge",
    "classifier_v1",
    "classifier_v2",
    "from_function",
    "load_template",
    "metric_judge",
    "openai_model",
    "retrieval_turns",
    "rubric_judge",
    "rubric_v1",
    "rubric_v2",
    "tool_decisions",
    "trajectory_judge",
    "trajectory_v1",
]
