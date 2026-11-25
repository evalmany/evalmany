"""The README's installed-technology examples execute with fake upstreams only."""

from __future__ import annotations

import re
from pathlib import Path


def test_readme_examples_run_offline() -> None:
    readme = (Path(__file__).resolve().parents[1] / "README.md").read_text("utf-8")
    blocks = re.findall(r"```python\n(.*?)```", readme, re.DOTALL)
    assert len(blocks) == 4
    for block in blocks:
        exec(compile(block, "replay-README", "exec"), {"__name__": "replay_readme"})
