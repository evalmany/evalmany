"""Model-graded scorers and model clients for trialkit."""

from trialkit.core import Scorer

from ._calibrate import (
    CalibrationError,
    CalibrationReport,
    CalibrationResult,
    Disagreement,
    JudgeIdentity,
    LabeledOutput,
    Stability,
    StabilityError,
    UnstableCase,
    calibrate,
)
from ._conversation import Conversation, ConversationTurn
from ._judge import classifier_judge, rubric_judge, trajectory_judge
from ._metric import metric_judge
from ._model import (
    JsonSchema,
    ModelClient,
    ModelMessage,
    ModelReply,
    ModelRequest,
    anthropic_model,
    from_function,
    openai_model,
)
from ._pairwise import PairwiseEvidence, PairwiseLabel, pairwise_judge
from ._projection import RetrievalTurn, ToolDecision, retrieval_turns, tool_decisions
from ._steps import ScoreBand, conversation_steps_judge, generate_steps, steps_judge
from ._templates import (
    JudgeTemplate,
    Metric,
    Tool,
    classifier_v1,
    classifier_v2,
    conversation_steps_v1,
    load_template,
    preference_v1,
    rubric_v1,
    rubric_v2,
    steps_v1,
    trajectory_v1,
)

__all__ = [
    "CalibrationError",
    "CalibrationReport",
    "CalibrationResult",
    "Conversation",
    "ConversationTurn",
    "Disagreement",
    "JsonSchema",
    "JudgeIdentity",
    "JudgeTemplate",
    "LabeledOutput",
    "Metric",
    "ModelClient",
    "ModelMessage",
    "ModelReply",
    "ModelRequest",
    "PairwiseEvidence",
    "PairwiseLabel",
    "RetrievalTurn",
    "ScoreBand",
    "Scorer",
    "Stability",
    "StabilityError",
    "Tool",
    "ToolDecision",
    "UnstableCase",
    "anthropic_model",
    "calibrate",
    "classifier_judge",
    "classifier_v1",
    "classifier_v2",
    "conversation_steps_judge",
    "conversation_steps_v1",
    "from_function",
    "generate_steps",
    "load_template",
    "metric_judge",
    "openai_model",
    "pairwise_judge",
    "preference_v1",
    "retrieval_turns",
    "rubric_judge",
    "rubric_v1",
    "rubric_v2",
    "steps_judge",
    "steps_v1",
    "tool_decisions",
    "trajectory_judge",
    "trajectory_v1",
]
