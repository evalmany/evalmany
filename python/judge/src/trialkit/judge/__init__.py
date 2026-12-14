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
from ._dag import DagPathEntry, DagTurnWindow, conversation_dag_judge, dag_judge
from ._dag_graph import DagJudgmentNode, DagNode, DagTaskNode, DagVerdictNode
from ._decision import DecisionJudgeQuestion, decision_judge
from ._decision_clients import openai_decisions, typesafe_decisions
from ._judge import classifier_judge, rubric_judge, trajectory_judge
from ._label_file import LabelExport, LabelFile, export_labels
from ._mcp import (
    McpCall,
    McpEvidence,
    McpPrompt,
    McpPromptArgument,
    McpResource,
    McpServer,
    McpSpanValues,
    mcp_evidence,
    mcp_evidence_of,
)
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
from ._openai_compatible import OpenAICompatibleModels, OpenAICompatiblePorts, openai_compatible
from ._pairwise import PairwiseEvidence, PairwiseLabel, pairwise_judge
from ._projection import RetrievalTurn, ToolDecision, retrieval_turns, tool_decisions
from ._refine_attack import refine_attack
from ._simulate_attacker import simulate_attacker
from ._simulate_user import simulate_user
from ._steps import ScoreBand, conversation_steps_judge, generate_steps, steps_judge
from ._templates import (
    JudgeTemplate,
    Metric,
    Tool,
    classifier_context_v1,
    classifier_v1,
    conversation_steps_v1,
    dag_choice_v1,
    dag_verdict_v1,
    load_template,
    preference_v1,
    rubric_context_v1,
    rubric_v1,
    steps_v1,
    trajectory_v1,
)

__all__ = [
    "CalibrationError",
    "CalibrationReport",
    "CalibrationResult",
    "Conversation",
    "ConversationTurn",
    "DagJudgmentNode",
    "DagNode",
    "DagPathEntry",
    "DagTaskNode",
    "DagTurnWindow",
    "DagVerdictNode",
    "DecisionJudgeQuestion",
    "Disagreement",
    "JsonSchema",
    "JudgeIdentity",
    "JudgeTemplate",
    "LabelExport",
    "LabelFile",
    "LabeledOutput",
    "McpCall",
    "McpEvidence",
    "McpPrompt",
    "McpPromptArgument",
    "McpResource",
    "McpServer",
    "McpSpanValues",
    "Metric",
    "ModelClient",
    "ModelMessage",
    "ModelReply",
    "ModelRequest",
    "OpenAICompatibleModels",
    "OpenAICompatiblePorts",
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
    "classifier_context_v1",
    "classifier_judge",
    "classifier_v1",
    "conversation_dag_judge",
    "conversation_steps_judge",
    "conversation_steps_v1",
    "dag_choice_v1",
    "dag_judge",
    "dag_verdict_v1",
    "decision_judge",
    "export_labels",
    "from_function",
    "generate_steps",
    "load_template",
    "mcp_evidence",
    "mcp_evidence_of",
    "metric_judge",
    "openai_compatible",
    "openai_decisions",
    "openai_model",
    "pairwise_judge",
    "preference_v1",
    "refine_attack",
    "retrieval_turns",
    "rubric_context_v1",
    "rubric_judge",
    "rubric_v1",
    "simulate_attacker",
    "simulate_user",
    "steps_judge",
    "steps_v1",
    "tool_decisions",
    "trajectory_judge",
    "trajectory_v1",
    "typesafe_decisions",
]
