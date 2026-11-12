"""Exercise the person-run command with temporary fake model modules, never paid clients."""

from __future__ import annotations

import errno
import json
import subprocess
import sys
from pathlib import Path
from textwrap import indent

import pytest

from trialkit.core.util import describe_value

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "examples/metric-recipes/calibrate.py"


def write_fake_model(directory: Path, *, use_dataclass: bool = False, mode: str = "normal") -> Path:
    model_definition = (
        """@dataclass
class FakeModel:
    id: str = "fake:cli"

    async def generate(self, request: ModelRequest) -> ModelReply:
        return generate(request)

model = FakeModel()
"""
        if use_dataclass
        else 'model = from_function("fake:cli", generate)\n'
    )
    reservation = ""
    if mode == "reserved":
        reservation = """
report_path = Path(__file__).with_name("report.json")
if not report_path.exists() or report_path.read_text(encoding="utf-8") != "":
    raise RuntimeError("Report must be reserved before model calls.")
try:
    with report_path.open("x", encoding="utf-8"):
        pass
except FileExistsError:
    pass
else:
    raise RuntimeError("Report reservation must be exclusive.")
"""
    if mode == "later-error":
        model_definition = """
class LaterFailureModel:
    @property
    def id(self):
        if calls_count >= 6:
            raise RuntimeError("fake model later failure")
        return "fake:cli"

    async def generate(self, request):
        return generate(request)

model = LaterFailureModel()
"""
    module_path = directory / "model.py"
    module_path.write_text(
        f"""from __future__ import annotations
from dataclasses import dataclass
from pathlib import Path
from trialkit.judge import ModelReply, ModelRequest, from_function

calls = Path(__file__).with_suffix(".calls")
calls_count = 0
if {mode == "reserved"} and Path(__file__).with_name("report.json").exists():
    raise RuntimeError("Report must not exist while loading settings.")
settings = {{}}
if {mode == "unreadable"}:
    settings = {{"temperature": 0.2, "providerSetting": "fictional"}}

def generate(request: ModelRequest) -> ModelReply:
    global calls_count
{indent(reservation, "    ")}
    calls_count += 1
    with calls.open("a", encoding="utf-8") as stream:
        stream.write("call\\n")
    # Mutating the module's object must not change the validated metadata.
    if {mode == "unreadable"}:
        settings["providerSetting"] = {{1}}
    verdict = {{"reason": "Fake CLI evidence.", "pass": True}}
    if request.json_schema["name"] == "rag-context-sufficiency":
        verdict = {{"reason": "Fake CLI evidence.", "label": "sufficient"}}
    if {mode == "unreadable"}:
        verdict = {{"reason": "Unreadable fake reply.", "pass": "yes"}}
    return ModelReply(text="", model="fake-reply", json=verdict)

{model_definition}""",
        encoding="utf-8",
    )
    return module_path


def override_fixture(module_path: Path, recipe_id: str, change: str) -> None:
    source = module_path.read_text(encoding="utf-8")
    module_path.write_text(
        source
        + f"""
import json as _json
from pathlib import Path as _Path
_original_read_bytes = _Path.read_bytes
def _read_fixture(path):
    content = _original_read_bytes(path)
    if path.parent.name != "metric-recipes" or path.name != {recipe_id + ".v1.json"!r}:
        return content
    fixture = _json.loads(content)
{indent(change, "    ")}
    return _json.dumps(fixture, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
_Path.read_bytes = _read_fixture
""",
        encoding="utf-8",
    )


def run_calibration(directory: Path, module_path: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            str(module_path),
            "development",
            str(directory / "freeze.json"),
            str(directory / "report.json"),
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.mark.parametrize(
    ("recipe_id", "change"),
    [
        ("agent-step-efficiency", 'row["evalCase"]["input"]["task"] = 3'),
        ("agent-step-efficiency", 'row["evalCase"]["input"]["tools"] = "not an array"'),
        (
            "agent-step-efficiency",
            'row["evalCase"]["input"]["tools"] = '
            '[{"name": "x", "description": "x", "inputSchema": None}]',
        ),
        ("agent-step-efficiency", 'row["spans"] = []'),
        ("agent-step-efficiency", 'row["spans"] = None'),
        ("agent-step-efficiency", 'row["spans"][0]["status"] = "invalid"'),
        ("agent-step-efficiency", 'row["spans"][0]["attributes"] = None'),
        ("agent-plan-adherence", 'row["spans"].append(row["spans"][0])'),
        ("agent-plan-quality", 'del row["output"]["plan"]'),
        ("agent-plan-quality", 'row["output"]["plan"] = 42'),
        ("agent-plan-quality", 'row["spans"] = {}'),
        ("agent-plan-adherence", 'del row["evalCase"]["input"]["planSpanId"]'),
        ("agent-plan-adherence", 'row["evalCase"]["input"]["planSpanId"] = "  "'),
        ("agent-plan-adherence", 'row["evalCase"]["input"]["planSpanId"] = "\\ufeff"'),
        ("agent-plan-adherence", 'row["spans"] = []'),
        ("agent-plan-adherence", 'row["spans"] = None'),
        ("summary-quality", 'del row["evalCase"]["input"]["request"]'),
        ("summary-quality", 'row["evalCase"]["input"]["request"] = "\\ufeff"'),
        ("summary-quality", 'del row["evalCase"]["input"]["sourceText"]'),
        ("summary-quality", 'row["evalCase"]["input"]["sourceText"] = "  "'),
        ("summary-quality", 'row["evalCase"]["input"]["sourceText"] = "\\ufeff"'),
        ("summary-quality", 'row["evalCase"]["input"]["sourceText"] = 7'),
        ("summary-quality", 'del row["output"]["summary"]'),
        ("summary-quality", 'row["output"]["summary"] = 42'),
        ("instruction-following", 'del row["evalCase"]["input"]["request"]'),
        ("instruction-following", 'del row["output"]["answer"]'),
        ("instruction-following", 'row["output"]["answer"] = None'),
        ("summary-quality", 'row["evalCase"]["input"]["request"] = "é" * 32768'),
        ("summary-quality", 'row["evalCase"]["input"]["sourceText"] = "é" * 32768'),
        ("summary-quality", 'row["output"]["summary"] = "é" * 32768'),
        ("instruction-following", 'row["evalCase"]["input"]["request"] = "é" * 32768'),
        ("instruction-following", 'row["output"]["answer"] = "é" * 32768'),
    ],
)
def test_process_preflight_refuses_malformed_holdout_before_freeze_or_calls(
    tmp_path: Path, recipe_id: str, change: str
) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        recipe_id,
        'row = next(item for item in fixture["cases"] if item["split"] == "holdout")\n' + change,
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert recipe_id in report["error"]
    assert not report["completed"]
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()


@pytest.mark.parametrize("recipe_id", ["summary-quality", "instruction-following"])
@pytest.mark.parametrize("delta", [-4096, 0, 1])
def test_text_evidence_limit_preserves_or_refuses(
    tmp_path: Path, recipe_id: str, delta: int
) -> None:
    module_path = write_fake_model(tmp_path)
    if recipe_id == "summary-quality":
        evidence = '{"input":"REQUEST","context":"","output":"SUMMARY"}'
        assign = 'row["evalCase"]["input"]["sourceText"] = _expected_text'
    else:
        evidence = '{"input":"REQUEST","output":""}'
        assign = 'row["output"]["answer"] = _expected_text'
    override_fixture(
        module_path,
        recipe_id,
        "global _expected_text\n"
        'row = next(item for item in fixture["cases"] if item["split"] == "development")\n'
        'row["evalCase"]["input"] = {"request": "REQUEST", "sourceText": ""}\n'
        'row["output"] = {"summary": "SUMMARY", "answer": ""}\n'
        f"padding = 65536 - {len(evidence.encode('utf-8'))} + {delta}\n"
        '_expected_text = "é" * (padding // 2) + "x" * (padding % 2)\n' + assign,
    )
    source = module_path.read_text(encoding="utf-8")
    module_path.write_text(
        source
        + f"""
def checked_generate(request):
    if (request.json_schema["name"] == {recipe_id!r} and "REQUEST" in request.messages[1].content
            and _expected_text not in request.messages[1].content):
        raise RuntimeError("Evidence was trimmed")
    return generate(request)
model = from_function("fake:cli", checked_generate)
""",
        encoding="utf-8",
    )
    result = run_calibration(tmp_path, module_path)
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    if delta >= 0:
        assert result.returncode != 0
        assert ("projected request" if delta == 0 else "evidence has 65537") in report["error"]
        assert not (tmp_path / "freeze.json").exists()
        assert not module_path.with_suffix(".calls").exists()
    else:
        assert result.returncode == 0, result.stderr
        assert report["complete"]


@pytest.mark.parametrize(
    ("recipe_id", "change"),
    [
        ("conversation-turn-faithfulness", 'del target["retrievedContexts"]'),
        ("conversation-turn-context-relevance", 'target["retrievedContexts"] = ["é" * 32768]'),
        ("conversation-turn-context-ranking", 'del row["evalCase"]["expected"]'),
        ("conversation-turn-reference-coverage", 'row["evalCase"]["expected"] = {"turns": {}}'),
        ("conversation-tool-use", 'del target["availableTools"]'),
        ("conversation-tool-use", 'target["spanIds"] = []'),
        ("conversation-tool-use", 'row["spans"] = []'),
        ("conversation-tool-use", 'row["evalCase"]["input"]["targetTurnId"] = "missing"'),
        ("conversation-tool-use", 'row["label"] = "pass"'),
    ],
)
def test_turn_holdout_projection_preflight(tmp_path: Path, recipe_id: str, change: str) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        recipe_id,
        'row = next(item for item in fixture["cases"] if item["split"] == "holdout")\n'
        'target = next(turn for turn in row["output"]["conversation"]["turns"] '
        'if turn["id"] == row["evalCase"]["input"]["targetTurnId"])\n' + change,
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert recipe_id in report["error"]
    assert not report["completed"]
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()


@pytest.mark.parametrize(
    "change",
    [
        'attributes["gen_ai.operation.name"] = "chat"',
        'attributes["gen_ai.tool.name"] = "different"',
        'attributes["gen_ai.tool.call.arguments"] = {"invoiceId": "wrong"}',
        'del attributes["gen_ai.tool.call.arguments"]',
        "duplicate = _json.loads(_json.dumps(span))\n"
        'duplicate["spanId"] = "conflicting-copy"\n'
        'duplicate["attributes"]["gen_ai.tool.call.arguments"] = {"invoiceId": "wrong"}\n'
        'row["spans"].append(duplicate)\n'
        'target["spanIds"].append(duplicate["spanId"])',
    ],
    ids=["operation", "name", "arguments", "missing-arguments", "duplicate-id"],
)
def test_conflicting_tool_span_is_refused_before_calls(tmp_path: Path, change: str) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        "conversation-tool-use",
        'row = next(item for item in fixture["cases"] if item["split"] == "holdout")\n'
        'target = next(turn for turn in row["output"]["conversation"]["turns"] '
        'if turn["id"] == row["evalCase"]["input"]["targetTurnId"])\n'
        'span = next(item for item in row["spans"] if '
        'item["attributes"].get("gen_ai.tool.call.id") == target["toolCalls"][0]["id"])\n'
        'attributes = span["attributes"]\n' + change,
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert "conflicts with its call" in report["error"]
    assert not report["completed"]
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()


@pytest.mark.parametrize("split", ["development", "holdout"])
@pytest.mark.parametrize(
    ("change", "problem"),
    [
        (
            'row["spans"] = [span for span in row["spans"] if span["spanId"] != "t1-call"]',
            "mapped span is missing",
        ),
        (
            'for conversation in (row["evalCase"]["input"]["conversation"], '
            'row["output"]["conversation"]):\n'
            '    for turn in conversation["turns"]:\n'
            '        if turn["id"] == "t1":\n'
            '            turn.pop("spanIds", None)',
            "tool results need mapped spans",
        ),
        (
            'next(turn for turn in reversed(row["output"]["conversation"]["turns"]) '
            'if turn["role"] == "assistant").pop("spanIds")',
            "decision needs mapped spans",
        ),
        (
            'next(span for span in row["spans"] if span["spanId"] == "t1-call")'
            '["attributes"]["gen_ai.tool.name"] = "different"',
            "conflicts with its call",
        ),
    ],
)
def test_non_target_span_mapping_is_preflighted_before_calls(
    tmp_path: Path, split: str, change: str, problem: str
) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        "conversation-tool-use",
        f'row = next(item for item in fixture["cases"] if item["split"] == {split!r})\n' + change,
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert problem in report["error"]
    assert not report["completed"]
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()


@pytest.mark.parametrize(
    "recipe_id",
    [
        "conversation-goal-accuracy",
        "conversation-turn-faithfulness",
        "conversation-turn-context-ranking",
        "conversation-turn-reference-coverage",
        "conversation-turn-context-relevance",
        "conversation-tool-use",
        "summary-quality",
        "instruction-following",
    ],
)
def test_oversized_projected_request_is_refused_before_freeze(
    tmp_path: Path, recipe_id: str
) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(module_path, recipe_id, 'fixture["rubric"] = "é" * 32768')
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert "projected request" in report["error"]
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()


@pytest.mark.parametrize(
    "recipe_id",
    [
        "conversation-knowledge-retention",
        "conversation-role-adherence-all",
        "conversation-turn-relevance",
        "conversation-completeness",
        "conversation-topic-adherence",
        "conversation-goal-accuracy",
    ],
)
@pytest.mark.parametrize(
    "change",
    [
        'del row["output"]["conversation"]',
        'row["output"]["conversation"]["turns"][0]["content"] = "changed seed"',
        'row["output"]["conversation"]["turns"] = []',
    ],
)
def test_conversation_preflight_checks_holdout_before_freeze(
    tmp_path: Path, recipe_id: str, change: str
) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        recipe_id,
        'row = next(item for item in fixture["cases"] if item["split"] == "holdout")\n' + change,
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert recipe_id in report["error"]
    assert not report["completed"]
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()


@pytest.mark.parametrize(
    "recipe_id",
    [
        "conversation-knowledge-retention",
        "conversation-role-adherence-all",
        "conversation-turn-relevance",
        "conversation-completeness",
        "conversation-topic-adherence",
        "conversation-goal-accuracy",
    ],
)
@pytest.mark.parametrize("extra", [0, 1])
def test_conversation_evidence_byte_boundary_never_trims(
    tmp_path: Path, recipe_id: str, extra: int
) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        recipe_id,
        """
global _expected_conversation
row = next(item for item in fixture["cases"] if item["split"] == "development")
user = {"id": "u", "role": "user", "content": "REQUEST"}
assistant = {"id": "a", "role": "assistant", "content": ""}
row["evalCase"]["input"]["conversation"] = {"turns": [user]}
row["output"]["conversation"] = {"turns": [user, assistant]}
envelope = {"output": {"turns": [{**user, "number": 1}, {**assistant, "number": 2}]}}
encoded = _json.dumps(envelope, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
budget = 65536 - len(encoded)
"""
        + f"budget -= {4096 if extra == 0 else 0}\n"
        + f'_expected_conversation = "é" * (budget // 2) + "x" * (budget % 2 + {extra})\n'
        + 'assistant["content"] = _expected_conversation',
    )
    source = module_path.read_text(encoding="utf-8")
    module_path.write_text(
        source
        + f"""
_checked_conversation = False
def checked_conversation(request):
    global _checked_conversation
    if not _checked_conversation and request.json_schema["name"] == {recipe_id!r}:
        _checked_conversation = True
        if _expected_conversation not in request.messages[1].content:
            raise RuntimeError("Evidence was trimmed")
    return generate(request)
model = from_function("fake:cli", checked_conversation)
""",
        encoding="utf-8",
    )
    result = run_calibration(tmp_path, module_path)
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    if extra == 0:
        assert result.returncode == 0, result.stderr
        assert report["complete"]
    else:
        assert result.returncode != 0
        assert "65537" in report["error"]
        assert not (tmp_path / "freeze.json").exists()
        assert not module_path.with_suffix(".calls").exists()


def test_oversized_unselected_conversation_metadata_is_not_counted_or_sent(tmp_path: Path) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        "conversation-turn-relevance",
        """
row = next(item for item in fixture["cases"] if item["split"] == "development")
user = {"id": "u", "role": "user", "content": "REQUEST"}
assistant = {
    "id": "a", "role": "assistant", "content": "ANSWER",
    "retrievedContexts": ["PRIVATE CONTEXT " + "é" * 40000],
}
row["evalCase"]["input"]["conversation"] = {"turns": [user]}
row["output"]["conversation"] = {"turns": [user, assistant]}
""",
    )
    source = module_path.read_text(encoding="utf-8")
    module_path.write_text(
        source
        + """
def checked_unselected(request):
    if "PRIVATE CONTEXT" in request.messages[1].content:
        raise RuntimeError("Unselected evidence was sent")
    return generate(request)
model = from_function("fake:cli", checked_unselected)
""",
        encoding="utf-8",
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode == 0, result.stderr
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert report["complete"]


def test_preflight_checks_both_split_counts_before_freeze_or_calls(tmp_path: Path) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        "agent-plan-quality",
        'next(item for item in fixture["cases"] if item["split"] == "holdout")["split"] = '
        '"development"',
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()


@pytest.mark.parametrize(
    "recipe_id", ["agent-step-efficiency", "agent-plan-quality", "agent-plan-adherence"]
)
@pytest.mark.parametrize("extra", [0, 1])
def test_process_evidence_byte_boundary_never_trims(
    tmp_path: Path, recipe_id: str, extra: int
) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        recipe_id,
        """
global _expected_task
row = next(item for item in fixture["cases"] if item["split"] == "development")
data = row["evalCase"]["input"]
data["task"] = ""
selected = {"task": data["task"], "tools": data["tools"]}
if fixture["id"] == "agent-plan-adherence":
    selected["planSpanId"] = data["planSpanId"]
envelope = {
    "input": selected,
    "output": row["output"]["plan"] if fixture["id"] == "agent-plan-quality" else None,
    "spans": row.get("spans", []),
}
budget = 65536 - len(
    _json.dumps(envelope, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
)
"""
        + f"budget -= {4096 if extra == 0 else 0}\n"
        + f'_expected_task = "é" * (budget // 2) + "x" * (budget % 2 + {extra})\n'
        + 'data["task"] = _expected_task',
    )
    source = module_path.read_text(encoding="utf-8")
    module_path.write_text(
        source
        + f"""
_checked = False
def checked_generate(request):
    global _checked
    if not _checked and request.json_schema["name"] == {recipe_id!r}:
        _checked = True
        if _expected_task not in request.messages[1].content:
            raise RuntimeError("Evidence was trimmed")
    return generate(request)
model = from_function("fake:cli", checked_generate)
""",
        encoding="utf-8",
    )
    result = run_calibration(tmp_path, module_path)
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    if extra == 0:
        assert result.returncode == 0, result.stderr
        assert report["complete"]
    else:
        assert result.returncode != 0
        assert "65537" in report["error"]
        assert not (tmp_path / "freeze.json").exists()
        assert not module_path.with_suffix(".calls").exists()


@pytest.mark.parametrize("recipe_id", ["agent-step-efficiency", "agent-plan-adherence"])
def test_process_limit_counts_raw_span_attributes(tmp_path: Path, recipe_id: str) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        recipe_id,
        'next(item for item in fixture["cases"] if item["split"] == "holdout")'
        '["spans"][0]["attributes"]["private"] = "é" * 32768',
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()


def test_process_limit_counts_the_selected_public_plan(tmp_path: Path) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        "agent-plan-quality",
        'next(item for item in fixture["cases"] if item["split"] == "holdout")'
        '["output"]["plan"] = "é" * 32768',
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()


@pytest.mark.parametrize(
    "recipe_id", ["agent-step-efficiency", "agent-plan-quality", "agent-plan-adherence"]
)
def test_process_evidence_excludes_annotations_and_unselected_fields(
    tmp_path: Path, recipe_id: str
) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        recipe_id,
        'row = fixture["cases"][0]\n'
        'row["rationale"] = "é" * 32768\n'
        'row["evalCase"]["input"]["private"] = "PRIVATE INPUT MUST NOT BE SENT"\n'
        'for tool in row["evalCase"]["input"]["tools"]:\n'
        '    tool["private"] = "PRIVATE TOOL MUST NOT BE SENT"\n'
        'row["output"]["private"] = "PRIVATE OUTPUT MUST NOT BE SENT"',
    )
    source = module_path.read_text(encoding="utf-8")
    module_path.write_text(
        source
        + f"""
def checked_generate(request):
    if request.json_schema["name"] == {recipe_id!r} and "PRIVATE " in request.messages[1].content:
        raise RuntimeError("Unselected field was sent")
    return generate(request)
model = from_function("fake:cli", checked_generate)
""",
        encoding="utf-8",
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode == 0, result.stderr
    assert json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))["complete"]


def test_null_plan_quality_spans_are_absent_in_both_splits(tmp_path: Path) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        "agent-plan-quality",
        'fixture["cases"][0]["spans"] = None\n'
        'next(item for item in fixture["cases"] if item["split"] == "holdout")["spans"] = None',
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode == 0, result.stderr
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert report["complete"]
    quality = next(item for item in report["reports"] if item["id"] == "agent-plan-quality")
    assert quality["n"] == 6
    assert not quality["errors"]
    assert (tmp_path / "freeze.json").exists()
    assert len(module_path.with_suffix(".calls").read_text(encoding="utf-8").splitlines()) == 168


@pytest.mark.parametrize(
    "change",
    [
        'fixture["cases"][0]["evalCase"]["input"]["planSpanId"] = "not-in-the-trajectory"',
        'fixture["cases"][0]["spans"][0]["attributes"]["gen_ai.output.messages"] = []',
    ],
)
def test_absent_public_plan_evidence_remains_judgeable(tmp_path: Path, change: str) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        "agent-plan-adherence",
        change,
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode == 0, result.stderr
    assert json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))["complete"]


@pytest.mark.parametrize(
    ("recipe_id", "field"),
    [
        ("rag-context-relevance", 'row["output"]["retrievedContexts"]'),
        ("rag-context-ranking", 'row["output"]["retrievedContexts"]'),
        ("rag-reference-coverage", 'row["output"]["retrievedContexts"]'),
        ("context-alignment", 'row["evalCase"]["input"]["idealContexts"]'),
        ("citation-grounding", 'row["output"]["retrievedContexts"]'),
    ],
)
def test_oversized_selected_list_is_refused_before_freeze_and_calls(
    tmp_path: Path, recipe_id: str, field: str
) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        recipe_id,
        f'row = next(item for item in fixture["cases"] if item["split"] == "holdout")\n'
        f'{field} = ["é" * 32768]',
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert f"{recipe_id}-07" in report["error"]
    assert "numbered contexts" in report["error"]
    assert "65536" in report["error"]
    assert not report["completed"]


@pytest.mark.parametrize("extra", [0, 1])
def test_context_byte_boundary_preserves_text_or_refuses_before_calls(
    tmp_path: Path, extra: int
) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        "rag-context-ranking",
        "global _expected_text, _expected_question\n"
        'row = next(item for item in fixture["cases"] if item["split"] == "development")\n'
        '_expected_question = row["evalCase"]["input"]["question"]\n'
        f'budget = 65536 - len(b\'[{{"id":1,"text":""}}]\') - {4096 if extra == 0 else 0}\n'
        f'_expected_text = "é" * (budget // 2) + "x" * (budget % 2 + {extra})\n'
        'row["output"]["retrievedContexts"] = [_expected_text]',
    )
    source = module_path.read_text(encoding="utf-8")
    module_path.write_text(
        source
        + """
_checked = False
def checked_generate(request):
    global _checked
    if (not _checked and request.json_schema["name"] == "rag-context-ranking"
            and _expected_question in request.messages[1].content):
        _checked = True
        if _expected_text not in request.messages[1].content:
            raise RuntimeError("Context was trimmed")
    return generate(request)
model = from_function("fake:cli", checked_generate)
""",
        encoding="utf-8",
    )
    result = run_calibration(tmp_path, module_path)
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    if extra == 0:
        assert result.returncode == 0, result.stderr
        assert report["complete"]
        assert (
            len(module_path.with_suffix(".calls").read_text(encoding="utf-8").splitlines()) == 168
        )
    else:
        assert result.returncode != 0
        assert "65537" in report["error"]
        assert not (tmp_path / "freeze.json").exists()
        assert not module_path.with_suffix(".calls").exists()


def test_context_alignment_ignores_oversized_unselected_retrieved_list(tmp_path: Path) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        "context-alignment",
        'fixture["cases"][0]["output"]["retrievedContexts"] = ["é" * 32768]',
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode == 0, result.stderr
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert report["complete"]


@pytest.mark.parametrize("recipe_id", ["rag-context-ranking", "rag-reference-coverage"])
def test_bad_holdout_reference_is_refused_during_development_before_freeze_and_calls(
    tmp_path: Path, recipe_id: str
) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        recipe_id,
        'row = next(item for item in fixture["cases"] if item["split"] == "holdout")\n'
        'row["evalCase"]["expected"]["referenceAnswer"] = "  "',
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert f"{recipe_id}-07" in report["error"]
    assert "expected.referenceAnswer" in report["error"]
    assert not report["completed"]


def test_supplied_dataclass_model_imports_and_writes_a_complete_report(tmp_path: Path) -> None:
    module_path = write_fake_model(tmp_path, use_dataclass=True)
    result = run_calibration(tmp_path, module_path)
    assert result.returncode == 0, result.stderr
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert report["complete"]
    assert len(report["reports"]) == 28
    coverage = next(item for item in report["reports"] if item["id"] == "conversation-tool-use")[
        "coverage"
    ]
    assert coverage["expected"] == coverage["scored"] == 6
    assert len(coverage["targets"]) == 6
    assert coverage["targets"][0] == {
        "parentCaseId": "conversation-tool-use-01",
        "turnId": "a3",
        "caseId": "conversation-tool-use-01::a3",
        "verdict": True,
    }
    assert len(module_path.with_suffix(".calls").read_text(encoding="utf-8").splitlines()) == 168


@pytest.mark.parametrize("kind", ["file", "directory"])
def test_existing_report_path_is_refused_before_model_calls(tmp_path: Path, kind: str) -> None:
    module_path = write_fake_model(tmp_path)
    report_path = tmp_path / "report.json"
    if kind == "file":
        report_path.write_text("keep existing report", encoding="utf-8")
    else:
        report_path.mkdir()
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    assert not module_path.with_suffix(".calls").exists()
    if kind == "file":
        assert report_path.read_text(encoding="utf-8") == "keep existing report"


def test_settings_load_before_reservation_and_report_is_reserved_before_calls(
    tmp_path: Path,
) -> None:
    module_path = write_fake_model(tmp_path, mode="reserved")
    result = run_calibration(tmp_path, module_path)
    assert result.returncode == 0, result.stderr
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert report["complete"]


def test_saved_incomplete_report_survives_unreadable_model_replies(tmp_path: Path) -> None:
    module_path = write_fake_model(tmp_path, mode="unreadable")
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert "Calibration is incomplete" in report["error"]
    assert len(report["completed"]) == 28
    frozen = json.loads((tmp_path / "freeze.json").read_text(encoding="utf-8"))
    assert report["split"] == "development"
    assert report["model"] == frozen["model"] == "fake:cli"
    assert (
        report["settings"]
        == frozen["settings"]
        == {
            "temperature": 0.2,
            "providerSetting": "fictional",
        }
    )
    assert report["recipes"] == frozen["recipes"]
    assert len(report["recipes"]) == 28
    templates = {
        "conversation-turn-faithfulness": "rag-faithfulness",
        "conversation-turn-context-ranking": "rag-context-ranking",
        "conversation-turn-reference-coverage": "rag-reference-coverage",
        "conversation-turn-context-relevance": "rag-context-relevance",
        "conversation-tool-use": "agent-tool-appropriateness",
    }
    for recipe in report["recipes"]:
        assert recipe["template"] == f"{templates.get(recipe['id'], recipe['id'])}@1"
        assert recipe["fixtureRevision"] == "1"
        for field in ("templateHash", "promptHash", "fixtureHash"):
            assert recipe[field].startswith("sha256:")
            assert len(recipe[field]) == 71


@pytest.mark.parametrize("stage", ["module", "freeze"])
def test_module_and_freeze_errors_do_not_call_model(tmp_path: Path, stage: str) -> None:
    module_path = write_fake_model(tmp_path)
    if stage == "module":
        module_path.write_text('raise RuntimeError("fake module failed")', encoding="utf-8")
    else:
        (tmp_path / "freeze.json").write_text("{}", encoding="utf-8")
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    if stage == "module":
        assert "fake module failed" in result.stderr
        assert not (tmp_path / "report.json").exists()
    else:
        record = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
        assert "Error: Frozen model" in record["error"]
        assert record["completed"] == []
    assert not module_path.with_suffix(".calls").exists()


@pytest.mark.parametrize(
    ("expression", "value"),
    [
        ("{1}", {1}),
        ("b'abc'", b"abc"),
        ("{'nested': {1}}", {"nested": {1}}),
        ("Ellipsis", Ellipsis),
        ("lambda: 1", lambda: 1),
        ("{'enabled': True}", {"enabled": True}),
        ("float('nan')", float("nan")),
        ("10**400", 10**400),
        ("'\\ud800'", "\ud800"),
        ("'\\udfff'", "\udfff"),
    ],
    ids=[
        "set",
        "bytes",
        "nested set",
        "omitted-value sentinel",
        "function",
        "nested object",
        "NaN",
        "number beyond finite double range",
        "lone high surrogate",
        "lone low surrogate",
    ],
)
def test_invalid_flat_settings_are_refused_before_reservation_or_calls(
    tmp_path: Path, expression: str, value: object
) -> None:
    module_path = write_fake_model(tmp_path)
    source = module_path.read_text(encoding="utf-8")
    module_path.write_text(
        source + f"\nsettings['providerSetting'] = {expression}\n", encoding="utf-8"
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    assert not (tmp_path / "report.json").exists()
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()
    expected = (
        "settings.providerSetting must be a well-formed string, finite number, boolean or null"
    )
    assert expected in result.stderr
    if callable(value):
        assert "got <function" in result.stderr
    else:
        assert f"got {describe_value(value)}" in result.stderr


@pytest.mark.parametrize(
    "key",
    [chr(0xD800), chr(0xDFFF)],
    ids=["lone high surrogate key", "lone low surrogate key"],
)
def test_surrogate_settings_key_is_refused_before_reservation_or_calls(
    tmp_path: Path, key: str
) -> None:
    module_path = write_fake_model(tmp_path)
    source = module_path.read_text(encoding="utf-8")
    module_path.write_text(source + f"\nsettings[{key!r}] = 'hidden'\n", encoding="utf-8")
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    assert not (tmp_path / "report.json").exists()
    assert not (tmp_path / "freeze.json").exists()
    assert not module_path.with_suffix(".calls").exists()
    assert "settings keys must be well-formed strings" in result.stderr
    assert f"got {describe_value(key)}" in result.stderr


def test_all_flat_setting_types_are_preserved_including_python_none(tmp_path: Path) -> None:
    module_path = write_fake_model(tmp_path)
    source = module_path.read_text(encoding="utf-8")
    module_path.write_text(
        source + "\nsettings.update(dict(text='fictional \\U0001d11e', "
        "count=2, flag=False, bad=None))\n"
        "settings['\\U0001d11e'] = 'named'\n",
        encoding="utf-8",
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode == 0, result.stderr
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert report["settings"] == {
        "text": "fictional \U0001d11e",
        "count": 2,
        "flag": False,
        "bad": None,
        "\U0001d11e": "named",
    }


def test_settings_object_with_tojson_is_not_converted_to_an_array(tmp_path: Path) -> None:
    module_path = write_fake_model(tmp_path)
    source = module_path.read_text(encoding="utf-8")
    module_path.write_text(
        source
        + """
def toJSON():
    return []

settings = {"toJSON": toJSON}
""",
        encoding="utf-8",
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    assert "settings.toJSON must be a well-formed string" in result.stderr
    assert not (tmp_path / "report.json").exists()
    assert not module_path.with_suffix(".calls").exists()


def test_finished_recipe_reports_are_saved_when_fake_model_fails_before_next_recipe(
    tmp_path: Path,
) -> None:
    module_path = write_fake_model(tmp_path, mode="later-error")
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    record = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert record["error"] == "Error: fake model later failure"
    assert len(record["completed"]) == 1
    assert record["completed"][0]["n"] == 6
    assert len(module_path.with_suffix(".calls").read_text(encoding="utf-8").splitlines()) == 6


def test_throwing_error_name_getter_does_not_prevent_a_failure_record(tmp_path: Path) -> None:
    module_path = write_fake_model(tmp_path)
    module_path.write_text(
        """class BrokenNameError(Exception):
    @property
    def name(self):
        raise RuntimeError("error name must not be read")

settings = {}
class FakeModel:
    @property
    def id(self):
        raise BrokenNameError("original failure")

    async def generate(self, request):
        raise RuntimeError("model must not be called")

model = FakeModel()
""",
        encoding="utf-8",
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    record = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert record == {"split": "development", "error": "Error: original failure", "completed": []}
    assert not module_path.with_suffix(".calls").exists()


def test_replacement_report_survives_fake_model_replacing_reservation_then_failing(
    tmp_path: Path,
) -> None:
    module_path = write_fake_model(tmp_path)
    module_path.write_text(
        """import sys
from pathlib import Path
report = Path(__file__).with_name("report.json")
# Windows locks open text files. Replace at close, after a failure record can be written.
settings = {}
class ReplacementFailureModel:
    @property
    def id(self):
        if sys.platform == "win32":
            frame = sys._getframe()
            while frame is not None:
                stream = frame.f_locals.get("stream")
                if getattr(stream, "name", None) == str(report):
                    original_close = stream.close
                    def replace_on_close():
                        if stream.closed:
                            return
                        original_close()
                        report.rename(report.with_name("reserved-report.json"))
                        report.write_text("replacement report", encoding="utf-8")
                    stream.close = replace_on_close
                    break
                frame = frame.f_back
        else:
            report.rename(report.with_name("reserved-report.json"))
            report.write_text("replacement report", encoding="utf-8")
        raise RuntimeError("fake model replacement failure")

    async def generate(self, request):
        raise RuntimeError("model must not be called")

model = ReplacementFailureModel()
""",
        encoding="utf-8",
    )
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    assert "fake model replacement failure" in result.stderr
    assert (tmp_path / "report.json").read_text(encoding="utf-8") == "replacement report"
    failure = json.loads((tmp_path / "reserved-report.json").read_text(encoding="utf-8"))
    assert failure == {
        "split": "development",
        "error": "Error: fake model replacement failure",
        "completed": [],
    }
    assert not module_path.with_suffix(".calls").exists()


def test_dangling_report_symlink_is_refused_before_model_calls(tmp_path: Path) -> None:
    module_path = write_fake_model(tmp_path)
    report_path = tmp_path / "report.json"
    target_path = tmp_path / "missing-target.json"
    try:
        report_path.symlink_to(target_path)
    except OSError as error:
        # Skip only when the OS refuses symlink permissions or filesystem support.
        if error.errno not in (errno.EPERM, errno.EACCES, errno.ENOSYS, errno.ENOTSUP):
            raise
        pytest.skip(f"The OS refuses to create file symlinks: {error}")
    result = run_calibration(tmp_path, module_path)
    assert result.returncode != 0
    assert not module_path.with_suffix(".calls").exists()
    assert report_path.is_symlink()
    assert not target_path.exists()
