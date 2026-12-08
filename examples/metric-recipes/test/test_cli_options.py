"""The options of the command in a process of its own, with a fake model module.

The pilot, the folders of fixtures and the calls at the same time. No paid client runs.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from recipes import PILOT_CASES, PILOT_RECIPES, recipe_of
from support import read_spec, real_fixture

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "examples/metric-recipes/calibrate.py"

# A model module that passes every verdict, says `sufficient`, counts each call in `model.calls`
# and writes the most calls that were open at once to `peak.txt`. It yields to the event loop only.
MODULE = """
import asyncio
from pathlib import Path
from recipes import recipe_of

from trialkit.core import TokenUsage
from trialkit.judge import ModelReply

calls = Path(__file__).with_name("calls.txt")
peak_file = Path(__file__).with_name("peak.txt")
state = {"open": 0, "peak": 0}
settings = {}


class FakeModel:
    id = "fake:cli"

    async def generate(self, request):
        state["open"] += 1
        state["peak"] = max(state["peak"], state["open"])
        with calls.open("a", encoding="utf-8") as stream:
            stream.write("call\\n")
        await asyncio.sleep(0)
        state["open"] -= 1
        peak_file.write_text(str(state["peak"]), encoding="utf-8")
        labels = recipe_of(request.json_schema["name"]).template.labels
        if labels:
            verdict = {"reason": "Fake.", "label": labels[0]}
        else:
            verdict = {"reason": "Fake.", "pass": True}
        usage = TokenUsage(input_tokens=5, output_tokens=2, reasoning_tokens=1, cost=0.001)
        return ModelReply(text="", model="fake-reply", json=verdict, usage=usage)


model = FakeModel()
"""


def write_module(directory: Path) -> Path:
    path = directory / "model.py"
    path.write_text(MODULE, encoding="utf-8")
    return path


def write_real_folder(directory: Path, recipe_ids: tuple[str, ...] = PILOT_RECIPES) -> Path:
    """A folder with the real fixtures of some recipes, 30 cases in each split."""
    folder = directory / "real"
    folder.mkdir()
    for recipe_id in recipe_ids:
        name = f"{recipe_id}.v{recipe_of(recipe_id).template.version}.json"
        (folder / name).write_text(json.dumps(real_fixture(recipe_id), indent=2), encoding="utf-8")
    return folder


def run(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )


def calls_of(directory: Path) -> int:
    path = directory / "calls.txt"
    return len(path.read_text(encoding="utf-8").splitlines()) if path.exists() else 0


def test_the_pilot_runs_20_development_cases_of_three_recipes_with_no_freeze_and_no_smoke_note(
    tmp_path: Path,
) -> None:
    module_path = write_module(tmp_path)
    folder = write_real_folder(tmp_path)
    report_path = tmp_path / "report.json"
    result = run(
        str(module_path), "pilot", str(report_path), "--fixtures", str(folder), "--concurrency", "4"
    )
    assert result.returncode == 0, result.stderr
    saved: dict[str, Any] = json.loads(report_path.read_text(encoding="utf-8"))
    assert saved["split"] == "pilot"
    assert saved["complete"]
    assert [item["id"] for item in saved["reports"]] == [
        "faithfulness",
        "context-sufficiency",
        "citation-grounding",
    ]
    for item in saved["reports"]:
        assert item["n"] == PILOT_CASES
        assert item["usage"]["reasoningTokens"] == PILOT_CASES
        assert item["usage"]["cost"] == pytest.approx(PILOT_CASES * 0.001, abs=1e-12)
    assert calls_of(tmp_path) == 3 * PILOT_CASES
    assert not (tmp_path / "freeze.json").exists()
    assert "faithfulness: tokens in 100, out 40, reasoning 20, cost $0.0200" in result.stdout
    assert f"Saved {report_path}. Inspect every disagreement.\n" in result.stdout
    assert "smoke calibration" not in result.stdout


@pytest.mark.parametrize(("option", "peak"), [(None, 1), ("4", 4)])
def test_a_development_run_has_that_many_calls_open_at_most(
    tmp_path: Path, option: str | None, peak: int
) -> None:
    module_path = write_module(tmp_path)
    folder = write_real_folder(tmp_path)
    freeze = tmp_path / "freeze.json"
    args = [str(module_path), "development", str(freeze), str(tmp_path / "r.json")]
    result = run(*args, "--fixtures", str(folder), *(["--concurrency", option] if option else []))
    assert result.returncode == 0, result.stderr
    assert int((tmp_path / "peak.txt").read_text(encoding="utf-8")) == peak
    # 30 development cases of each of three recipes, and the freeze of the folder that it read.
    assert calls_of(tmp_path) == 90
    frozen = json.loads(freeze.read_text(encoding="utf-8"))
    assert [row["id"] for row in frozen["recipes"]] == [
        "faithfulness",
        "context-sufficiency",
        "citation-grounding",
    ]


@pytest.mark.parametrize(
    ("options", "message"),
    [
        (["--concurrency", "0"], '--concurrency must be an integer from 1 to 32, got "0"'),
        (["--concurrency", "many"], '--concurrency must be an integer from 1 to 32, got "many"'),
        (["--fast"], 'Unknown option "--fast"'),
        (["--fixtures"], "--fixtures needs a value"),
    ],
)
def test_a_bad_option_is_refused_before_the_module_loads(
    tmp_path: Path, options: list[str], message: str
) -> None:
    module_path = tmp_path / "model.py"
    module_path.write_text('raise RuntimeError("the module must not load")', encoding="utf-8")
    report_path = tmp_path / "report.json"
    result = run(str(module_path), "pilot", str(report_path), *options)
    assert result.returncode != 0
    assert message in result.stderr
    assert "the module must not load" not in result.stderr
    assert not report_path.exists()


def test_a_folder_that_is_no_folder_is_refused_before_the_module_loads(tmp_path: Path) -> None:
    module_path = tmp_path / "model.py"
    module_path.write_text('raise RuntimeError("the module must not load")', encoding="utf-8")
    result = run(
        str(module_path), "pilot", str(tmp_path / "report.json"), "--fixtures", str(tmp_path / "x")
    )
    assert result.returncode != 0
    assert "--fixtures must name a folder" in result.stderr
    assert "the module must not load" not in result.stderr


def test_one_file_for_the_freeze_and_the_report_is_refused_before_the_module_loads(
    tmp_path: Path,
) -> None:
    module_path = tmp_path / "model.py"
    module_path.write_text('raise RuntimeError("the module must not load")', encoding="utf-8")
    same = tmp_path / "same.json"
    # The same path, and the same path spelled through another folder.
    for other in (str(same), os.sep.join([str(tmp_path), "x", "..", "same.json"])):
        result = run(str(module_path), "development", str(same), other)
        assert result.returncode != 0
        assert "FREEZE_JSON and REPORT_JSON must name different files" in result.stderr
        assert "the module must not load" not in result.stderr
        assert not same.exists()


def test_a_pilot_that_needs_a_recipe_the_folder_lacks_is_refused_before_the_report(
    tmp_path: Path,
) -> None:
    module_path = write_module(tmp_path)
    folder = write_real_folder(tmp_path, ("faithfulness",))
    report_path = tmp_path / "report.json"
    result = run(str(module_path), "pilot", str(report_path), "--fixtures", str(folder))
    assert result.returncode != 0
    assert (
        "pilot needs a fixture of each of faithfulness, citation-grounding, context-sufficiency; "
        "missing: citation-grounding, context-sufficiency"
    ) in result.stderr
    assert not report_path.exists()
    assert calls_of(tmp_path) == 0


@pytest.mark.parametrize(
    ("options", "message"),
    [
        (["--trials", "0"], '--trials must be an odd integer from 1 to 9, got "0"'),
        (["--trials", "2"], '--trials must be an odd integer from 1 to 9, got "2"'),
        (["--trials", "1.5"], '--trials must be an odd integer from 1 to 9, got "1.5"'),
        (["--trials", "11"], '--trials must be an odd integer from 1 to 9, got "11"'),
        (["--trials"], "--trials needs a value"),
        (["--trials", "3", "--trials", "5"], "--trials is given twice"),
    ],
)
def test_a_bad_trial_option_is_refused_before_the_module_loads(
    tmp_path: Path, options: list[str], message: str
) -> None:
    test_a_bad_option_is_refused_before_the_module_loads(tmp_path, options, message)


def test_three_trials_freeze_development_and_holdout_and_a_different_count_refuses_before_calls(
    tmp_path: Path,
) -> None:
    module_path = write_module(tmp_path)
    folder = write_real_folder(tmp_path)
    freeze = tmp_path / "freeze.json"
    options = ("--fixtures", str(folder), "--concurrency", "4", "--trials", "3")
    for mode in ("development", "holdout"):
        path = tmp_path / f"{mode}.json"
        result = run(str(module_path), mode, str(freeze), str(path), *options)
        assert result.returncode == 0, result.stderr
        report = json.loads(path.read_text(encoding="utf-8"))
        assert report["trials"] == 3
        assert report["complete"]
        for item in report["reports"]:
            assert item["trials"] == 3
            assert item["trialAgreement"] == {"n": 30, "unanimous": 30, "rate": 1}
            assert len(item["trialResults"]) == 30
            assert all(len(row["judgeLabels"]) == 3 for row in item["trialResults"])
            assert item["usage"]["inputTokens"] == 450
            assert item["usage"]["cost"] == pytest.approx(0.09, abs=1e-12)
        assert "faithfulness: trials 3, unanimous 1.000 (30/30)" in result.stdout
    assert calls_of(tmp_path) == 540
    assert int((tmp_path / "peak.txt").read_text(encoding="utf-8")) == 4
    frozen = freeze.read_bytes()
    assert json.loads(frozen)["trials"] == 3
    refused = tmp_path / "refused.json"
    result = run(
        str(module_path),
        "holdout",
        str(freeze),
        str(refused),
        "--fixtures",
        str(folder),
        "--trials",
        "5",
    )
    assert result.returncode != 0
    assert "do not tune on holdout" in result.stderr
    assert not refused.exists()
    assert calls_of(tmp_path) == 540
    assert freeze.read_bytes() == frozen


def test_default_and_explicit_one_trial_write_exactly_the_same_freeze_and_report_bytes(
    tmp_path: Path,
) -> None:
    module_path = write_module(tmp_path)
    golden = read_spec("metric-recipes/single-trial-python.json")
    for name, options in (("default", []), ("explicit", ["--trials", "1"])):
        result = run(
            str(module_path),
            "development",
            str(tmp_path / f"{name}-freeze.json"),
            str(tmp_path / f"{name}-report.json"),
            *options,
        )
        assert result.returncode == 0, result.stderr
        for part in ("freeze", "report"):
            expected = golden[part].replace("\n", os.linesep).encode("utf-8")
            assert (tmp_path / f"{name}-{part}.json").read_bytes() == expected
    assert calls_of(tmp_path) == 724


def test_one_trial_error_fails_the_run_even_when_the_other_two_agree(tmp_path: Path) -> None:
    module_path = write_module(tmp_path)
    module_path.write_text(
        MODULE.replace('"peak": 0}', '"peak": 0, "calls": 0}').replace(
            'state["open"] += 1',
            'state["calls"] += 1\n        if state["calls"] == 2:\n'
            '            raise RuntimeError("offline trial")\n        state["open"] += 1',
        ),
        encoding="utf-8",
    )
    folder = write_real_folder(tmp_path)
    report = tmp_path / "failed.json"
    result = run(
        str(module_path),
        "development",
        str(tmp_path / "freeze.json"),
        str(report),
        "--fixtures",
        str(folder),
        "--trials",
        "3",
    )
    assert result.returncode != 0
    failure = json.loads(report.read_text(encoding="utf-8"))
    assert "unassessed; at least one assessed case; zero errors" in failure["error"]
    first = failure["completed"][0]
    assert first["n"] == 29
    assert len(first["errors"]) == 1
    assert first["trialResults"][0]["judgeLabels"] == [True, None, True]
    assert first["trialAgreement"] == {"n": 29, "unanimous": 29, "rate": 1}
