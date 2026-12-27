"""An unrounded cost gate prints enough evidence to distinguish close operands."""

import json
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli._main import main

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
FIXTURE = json.loads((ROOT / "cost-precision.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("row", FIXTURE["scenarios"], ids=lambda row: row["name"])
def test_cost_operands_remain_distinguishable(row: dict[str, Any], capsys: Any) -> None:
    for format in ("text", "markdown"):
        base = ROOT / (
            "cost-precision-base.jsonl" if row["paired"] else "__missing_cost_precision_base__"
        )
        args = [
            "compare",
            str(base),
            str(ROOT / "cost-precision-head.jsonl"),
            "--max-cost",
            FIXTURE["limit"],
            "--format",
            format,
        ]
        if not row["paired"]:
            args.append("--allow-missing-base")
        assert main(args) == 1
        captured = capsys.readouterr()
        assert FIXTURE["message"] in captured.out
        assert FIXTURE["message"] in captured.err
