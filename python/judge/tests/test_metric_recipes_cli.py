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


def test_supplied_dataclass_model_imports_and_writes_a_complete_report(tmp_path: Path) -> None:
    module_path = write_fake_model(tmp_path, use_dataclass=True)
    result = run_calibration(tmp_path, module_path)
    assert result.returncode == 0, result.stderr
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert report["complete"]
    assert len(report["reports"]) == 7
    assert len(module_path.with_suffix(".calls").read_text(encoding="utf-8").splitlines()) == 42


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
    assert len(report["completed"]) == 7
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
    assert len(report["recipes"]) == 7
    for recipe in report["recipes"]:
        assert recipe["template"] == f"{recipe['id']}@1"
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
