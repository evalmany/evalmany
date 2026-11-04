"""Model-graded scorers and model clients for trialkit."""

from trialkit.core import Scorer

from ._calibrate import CalibrationError, CalibrationReport, Disagreement, LabeledOutput, calibrate
from ._judge import classifier_judge, rubric_judge, trajectory_judge
from ._model import ModelClient, ModelMessage, ModelReply, ModelRequest, from_function, openai_model
from ._templates import (
    JudgeTemplate,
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
    "Disagreement",
    "JudgeTemplate",
    "LabeledOutput",
    "ModelClient",
    "ModelMessage",
    "ModelReply",
    "ModelRequest",
    "Scorer",
    "calibrate",
    "classifier_judge",
    "classifier_v1",
    "classifier_v2",
    "from_function",
    "load_template",
    "openai_model",
    "rubric_judge",
    "rubric_v1",
    "rubric_v2",
    "trajectory_judge",
    "trajectory_v1",
]
