"""Build real wheels offline and check their namespace modules and metadata."""

from __future__ import annotations

import email
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest
from packaging.requirements import Requirement

ROOT = Path(__file__).resolve().parents[3]


@pytest.mark.parametrize(
    ("distribution", "prefix", "modules"),
    [
        (
            "trialkit-scorers",
            "scorers",
            {
                "__init__.py",
                "_common.py",
                "_numeric_set.py",
                "_schema.py",
                "_text.py",
                "_tool_calls.py",
                "_tool_policy.py",
                "py.typed",
            },
        ),
        (
            "trialkit-judge",
            "judge",
            {
                "__init__.py",
                "_calibrate.py",
                "_conversation.py",
                "_frozen.py",
                "_judge.py",
                "_judge_options.py",
                "_model.py",
                "_templates.py",
                "_trajectory.py",
                "py.typed",
                "cases.v1.json",
                "generate.py",
                "_reply.py",
                "rubric.v1.json",
                "rubric.v2.json",
                "classifier.v1.json",
                "classifier.v2.json",
                "trajectory.v1.json",
                "rag-faithfulness.v1.json",
                "rag-answer-relevance.v1.json",
                "rag-context-sufficiency.v1.json",
                "agent-task-completion.v1.json",
                "agent-tool-appropriateness.v1.json",
                "agent-step-efficiency.v1.json",
                "agent-plan-quality.v1.json",
                "agent-plan-adherence.v1.json",
                "conversation-consistency.v1.json",
                "conversation-role-adherence.v1.json",
                "conversation-completeness.v1.json",
                "conversation-goal-accuracy.v1.json",
                "conversation-knowledge-retention.v1.json",
                "conversation-role-adherence-all.v1.json",
                "conversation-topic-adherence.v1.json",
                "conversation-turn-relevance.v1.json",
                "rag-context-relevance.v1.json",
                "rag-context-ranking.v1.json",
                "rag-reference-coverage.v1.json",
                "context-alignment.v1.json",
                "citation-grounding.v1.json",
                "summary-quality.v1.json",
                "instruction-following.v1.json",
            },
        ),
    ],
)
def test_wheel_contents_and_requirements(
    tmp_path: Path, distribution: str, prefix: str, modules: set[str]
) -> None:
    uv = shutil.which("uv")
    assert uv is not None, "uv is required to build the wheel"
    command = [
        uv,
        "build",
        "--package",
        distribution,
        "--wheel",
        "--out-dir",
        str(tmp_path),
        "--no-build-isolation",
        "--offline",
        "--python",
        sys.executable,
    ]
    subprocess.run(command, cwd=ROOT, check=True, capture_output=True, text=True, timeout=180)
    (wheel,) = tmp_path.glob("*.whl")
    with zipfile.ZipFile(wheel) as archive:
        names = archive.namelist()
        assert {name for name in names if not name.endswith("/") and ".dist-info/" not in name} == {
            f"trialkit/{prefix}/{module}" for module in modules
        }
        assert "trialkit/__init__.py" not in names
        (metadata_name,) = [name for name in names if name.endswith(".dist-info/METADATA")]
        metadata = email.message_from_bytes(archive.read(metadata_name))
        requirements = [Requirement(value) for value in metadata.get_all("Requires-Dist", [])]
        assert len(requirements) == 1
        assert requirements[0].name == "trialkit-core"
        assert {str(specifier) for specifier in requirements[0].specifier} == {">=0.1.0", "<0.2"}
        assert metadata["Requires-Python"] == ">=3.11"
        assert metadata["License-Expression"] == "MIT"
