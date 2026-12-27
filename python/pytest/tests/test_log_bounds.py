"""The pytest case log budget follows the shared TypeScript whole-line rule."""

from __future__ import annotations

from typing import Any

import pytest

from pytest_evalmany._runs import SuiteRun, _Outcomes
from python.core.tests.log_fixtures import attachments, lines
from python.core.tests.support import read_spec


@pytest.mark.parametrize(
    "row", read_spec("fixtures/log-bounds.json")["cases"], ids=lambda row: row["why"]
)
def test_case_logs_keep_only_complete_lines(row: dict[str, Any]) -> None:
    run = SuiteRun.__new__(SuiteRun)
    run._outcomes = _Outcomes()
    run._outcomes.logs["a"] = {
        trial["trial"]: list(attachments(trial["groups"])) for trial in row["trials"]
    }
    assert run.logs_of("a") == "\n".join(lines(row["lines"]))
