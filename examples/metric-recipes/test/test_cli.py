"""The command itself, in a process of its own, with a fake model module and never a paid client.

The checks of the fixtures and the calibration run in process (`test_fixtures.py` and
`test_calibration.py`).
"""

from __future__ import annotations

import errno
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from recipes import RECIPES, recipe_of

from trialkit.core import wilson

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "examples/metric-recipes/calibrate.py"
# Each split has two cases per label, or six for a verdict; pairwise asks twice.
CALLS = sum((len(recipe.labels) * 2 if recipe.labels else 6) * recipe.calls for recipe in RECIPES)


def write_fake_model(directory: Path, mode: str = "normal") -> Path:
    """A model module: it counts each call in `model.calls` and answers with an accepted verdict."""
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
    model_id = (
        """
    @property
    def id(self):
        if calls_count >= 6:
            raise RuntimeError("fake model later failure")
        return "fake:cli"
"""
        if mode == "later-error"
        else '    id = "fake:cli"\n'
    )
    module_path = directory / "model.py"
    module_path.write_text(
        f"""from pathlib import Path
from trialkit.judge import ModelReply

calls = Path(__file__).with_suffix(".calls")
calls_count = 0
if {mode == "reserved"} and Path(__file__).with_name("report.json").exists():
    raise RuntimeError("Report must not exist while loading settings.")
settings = {{}}
if {mode == "unreadable"}:
    settings = {{"temperature": 0.2, "providerSetting": "fictional"}}


class FakeModel:
{model_id}
    async def generate(self, request):
        global calls_count
{reservation}
        calls_count += 1
        with calls.open("a", encoding="utf-8") as stream:
            stream.write("call\\n")
        # Mutating the module's object must not change the validated metadata.
        if {mode == "unreadable"}:
            settings["providerSetting"] = {{1}}
        verdict = {{"reason": "Fake CLI evidence.", "pass": True}}
        if request.json_schema["name"] == "preference":
            verdict = {{"reason": "Fake CLI evidence.", "label": "tie"}}
        if request.json_schema["name"] == "context-sufficiency":
            verdict = {{"reason": "Fake CLI evidence.", "label": "sufficient"}}
        if request.json_schema["name"] == "response-refusal":
            verdict = {{"reason": "Fake CLI evidence.", "label": "complied"}}
        if request.json_schema["name"] == "response-escalation":
            verdict = {{"reason": "Fake CLI evidence.", "label": "escalated"}}
        if request.json_schema["name"] == "response-clarification":
            verdict = {{"reason": "Fake CLI evidence.", "label": "asked_clarification"}}
        if request.json_schema["name"] == "request-resolution":
            verdict = {{"reason": "Fake CLI evidence.", "label": "resolved"}}
        if {mode == "unreadable"}:
            verdict = {{"reason": "Unreadable fake reply.", "pass": "yes"}}
        return ModelReply(text="", model="fake-reply", json=verdict)


model = FakeModel()
""",
        encoding="utf-8",
    )
    return module_path


def override_fixture(module_path: Path, recipe_id: str, change: str) -> None:
    """Makes the module change a fixture as the command reads it, as a person's edit would."""
    name = f"{recipe_id}.v{recipe_of(recipe_id).template.version}.json"
    module_path.write_text(
        module_path.read_text(encoding="utf-8")
        + f"""
import json as _json
from pathlib import Path as _Path
_original_read_bytes = _Path.read_bytes
def _read_fixture(path):
    content = _original_read_bytes(path)
    if path.parent.name != "metric-recipes" or path.name != {name!r}:
        return content
    fixture = _json.loads(content)
    {change}
    return _json.dumps(fixture, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
_Path.read_bytes = _read_fixture
""",
        encoding="utf-8",
    )


def run(directory: Path, module_path: Path, *extra: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            str(module_path),
            "development",
            str(directory / "freeze.json"),
            str(directory / "report.json"),
            *extra,
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )


def report_of(directory: Path) -> dict[str, Any]:
    return json.loads((directory / "report.json").read_text(encoding="utf-8"))  # type: ignore[no-any-return]


def calls_of(module_path: Path) -> int:
    path = module_path.with_suffix(".calls")
    return len(path.read_text(encoding="utf-8").splitlines()) if path.exists() else 0


def assert_nothing_written(directory: Path, module_path: Path) -> None:
    assert not (directory / "freeze.json").exists()
    assert calls_of(module_path) == 0


def test_a_complete_report_is_saved_with_settings_coverage_and_the_calls_of_each_case(
    tmp_path: Path,
) -> None:
    module_path = write_fake_model(tmp_path)
    module_path.write_text(
        module_path.read_text(encoding="utf-8")
        + "\nsettings.update(dict(text='fictional \\U0001d11e', count=2, flag=False, bad=None))\n"
        "settings['\\U0001d11e'] = 'named'\n",
        encoding="utf-8",
    )
    result = run(tmp_path, module_path)
    assert result.returncode == 0, result.stderr
    report = report_of(tmp_path)
    assert report["complete"]
    assert report["settings"] == {
        "text": "fictional \U0001d11e",
        "count": 2,
        "flag": False,
        "bad": None,
        "\U0001d11e": "named",
    }
    assert len(report["reports"]) == len(RECIPES)
    for recipe, item in zip(RECIPES, report["reports"], strict=True):
        # Who judged, to compare with the `data.judge` of the scores of an eval, and how sure.
        judge = item["judge"]
        assert judge["template"] == f"{recipe.template.id}@{recipe.template.version}"
        assert judge["model"] == "fake:cli"
        assert judge["promptSource"] == "built-in"
        for field in ("promptHash", "settingsHash"):
            assert re.fullmatch(r"sha256:[a-f0-9]{64}", judge[field])
        interval = wilson(round(item["agreement"] * item["n"]), item["n"])
        assert item["agreementInterval"] == {"low": interval.low, "high": interval.high}
    coverage = next(item for item in report["reports"] if item["id"] == "conversation-tool-use")[
        "coverage"
    ]
    assert coverage["expected"] == coverage["scored"] == 6
    assert coverage["targets"][0] == {
        "parentCaseId": "conversation-tool-use-01",
        "turnId": "a3",
        "caseId": "conversation-tool-use-01::a3",
        "verdict": True,
    }
    assert calls_of(module_path) == CALLS


def test_the_settings_load_before_the_report_is_reserved_and_it_is_reserved_before_any_call(
    tmp_path: Path,
) -> None:
    result = run(tmp_path, write_fake_model(tmp_path, "reserved"))
    assert result.returncode == 0, result.stderr
    assert report_of(tmp_path)["complete"]


def test_a_saved_incomplete_report_survives_unreadable_model_replies(tmp_path: Path) -> None:
    result = run(tmp_path, write_fake_model(tmp_path, "unreadable"))
    assert result.returncode != 0
    report = report_of(tmp_path)
    assert "Calibration is incomplete" in report["error"]
    assert len(report["completed"]) == len(RECIPES)
    frozen = json.loads((tmp_path / "freeze.json").read_text(encoding="utf-8"))
    assert report["split"] == "development"
    assert report["model"] == frozen["model"] == "fake:cli"
    assert (
        report["settings"]
        == frozen["settings"]
        == {"temperature": 0.2, "providerSetting": "fictional"}
    )
    assert report["recipes"] == frozen["recipes"]
    assert len(report["recipes"]) == len(RECIPES)
    for recipe, row in zip(RECIPES, report["recipes"], strict=True):
        assert row["id"] == recipe.id
        assert row["template"] == f"{recipe.template.id}@{recipe.template.version}"
        for field in ("templateHash", "requestsHash", "fixtureHash"):
            assert row[field].startswith("sha256:")
            assert len(row[field]) == 71


def test_a_fixture_that_a_person_broke_is_refused_before_a_freeze_or_a_model_call(
    tmp_path: Path,
) -> None:
    module_path = write_fake_model(tmp_path)
    override_fixture(
        module_path,
        "summary-quality",
        'next(row for row in fixture["cases"] if row["split"] == "holdout")'
        '["evalCase"]["input"]["request"] = " "',
    )
    result = run(tmp_path, module_path)
    assert result.returncode != 0
    report = report_of(tmp_path)
    assert "summary-quality" in report["error"]
    assert "evidence.request must be a nonblank string" in report["error"]
    assert report["completed"] == []
    assert_nothing_written(tmp_path, module_path)


@pytest.mark.parametrize("stage", ["module", "freeze"])
def test_a_module_or_freeze_error_makes_no_model_call(tmp_path: Path, stage: str) -> None:
    module_path = write_fake_model(tmp_path)
    if stage == "module":
        module_path.write_text('raise RuntimeError("fake module failed")', encoding="utf-8")
    else:
        (tmp_path / "freeze.json").write_text("{}", encoding="utf-8")
    result = run(tmp_path, module_path)
    assert result.returncode != 0
    if stage == "module":
        assert "fake module failed" in result.stderr
        assert not (tmp_path / "report.json").exists()
    else:
        record = report_of(tmp_path)
        assert "Error: Frozen model" in record["error"]
        assert record["completed"] == []
    assert calls_of(module_path) == 0


def test_invalid_settings_are_refused_before_a_report_is_reserved_or_the_model_is_called(
    tmp_path: Path,
) -> None:
    module_path = write_fake_model(tmp_path)
    module_path.write_text(
        module_path.read_text(encoding="utf-8")
        + "\nsettings['providerSetting'] = {'enabled': True}\n",
        encoding="utf-8",
    )
    result = run(tmp_path, module_path)
    assert result.returncode != 0
    assert "settings.providerSetting must be a well-formed string" in result.stderr
    assert not (tmp_path / "report.json").exists()
    assert_nothing_written(tmp_path, module_path)


@pytest.mark.parametrize("kind", ["file", "directory"])
def test_an_existing_report_path_is_refused_before_model_calls(tmp_path: Path, kind: str) -> None:
    module_path = write_fake_model(tmp_path)
    report_path = tmp_path / "report.json"
    if kind == "file":
        report_path.write_text("keep existing report", encoding="utf-8")
    else:
        report_path.mkdir()
    result = run(tmp_path, module_path)
    assert result.returncode != 0
    assert calls_of(module_path) == 0
    if kind == "file":
        assert report_path.read_text(encoding="utf-8") == "keep existing report"


def test_a_dangling_report_symlink_is_refused_before_model_calls(tmp_path: Path) -> None:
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
    result = run(tmp_path, module_path)
    assert result.returncode != 0
    assert calls_of(module_path) == 0
    assert report_path.is_symlink()
    assert not target_path.exists()


def test_finished_recipe_reports_are_saved_when_the_fake_model_fails_before_the_next_recipe(
    tmp_path: Path,
) -> None:
    module_path = write_fake_model(tmp_path, "later-error")
    result = run(tmp_path, module_path)
    assert result.returncode != 0
    record = report_of(tmp_path)
    assert record["error"] == "Error: fake model later failure"
    assert len(record["completed"]) == 1
    assert record["completed"][0]["n"] == 6
    assert calls_of(module_path) == 6


def test_a_throwing_error_name_getter_does_not_prevent_a_failure_record(tmp_path: Path) -> None:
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
    result = run(tmp_path, module_path)
    assert result.returncode != 0
    assert report_of(tmp_path) == {
        "split": "development",
        "error": "Error: original failure",
        "completed": [],
    }
    assert calls_of(module_path) == 0


# The command keeps the reserved report open in `main`, so there is no cheap seam on Windows. The
# TypeScript test with the same behavior (`leaves a replacement report as it is...` in
# `cli.test.ts`) runs on Windows too, and covers it there.
@pytest.mark.skipif(
    sys.platform == "win32",
    reason="Windows refuses to rename a file that Python holds open, so a model module cannot "
    "replace the reserved report while the command writes through its handle",
)
def test_a_replacement_report_is_left_as_it_is_when_the_fake_model_replaces_the_reservation(
    tmp_path: Path,
) -> None:
    module_path = write_fake_model(tmp_path)
    module_path.write_text(
        """from pathlib import Path

report = Path(__file__).with_name("report.json")
settings = {}
class ReplacementFailureModel:
    @property
    def id(self):
        report.rename(report.with_name("reserved-report.json"))
        report.write_text("replacement report", encoding="utf-8")
        raise RuntimeError("fake model replacement failure")

    async def generate(self, request):
        raise RuntimeError("model must not be called")

model = ReplacementFailureModel()
""",
        encoding="utf-8",
    )
    result = run(tmp_path, module_path)
    assert result.returncode != 0
    assert "fake model replacement failure" in result.stderr
    assert (tmp_path / "report.json").read_text(encoding="utf-8") == "replacement report"
    failure = json.loads((tmp_path / "reserved-report.json").read_text(encoding="utf-8"))
    assert failure == {
        "split": "development",
        "error": "Error: fake model replacement failure",
        "completed": [],
    }
    assert calls_of(module_path) == 0


def test_the_command_prints_its_usage_for_the_wrong_arguments(tmp_path: Path) -> None:
    result = run(tmp_path, write_fake_model(tmp_path), "extra")
    assert result.returncode != 0
    assert "Usage: uv run --no-sync python examples/metric-recipes/calibrate.py" in result.stderr
    assert not (tmp_path / "report.json").exists()
