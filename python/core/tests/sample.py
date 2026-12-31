"""The eval that makes `spec/fixtures/python-run.jsonl`, and the function that writes that file.

To make the file again, call `write_sample(SAMPLE)` in an event loop. From the repository root:

    uv run python -c "import asyncio; from python.core.tests import sample; \
        asyncio.run(sample.write_sample(sample.SAMPLE))"
"""

from __future__ import annotations

import json
import tempfile
from pathlib import Path
from typing import Any

from evalmany.core import (
    AtLeast,
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    TrialContext,
    jsonl_file,
    rate,
    run_eval,
    tag,
)
from python.core.tests.support import equals

SAMPLE = Path(__file__).resolve().parents[3] / "spec" / "fixtures" / "python-run.jsonl"
LABELS = {"model": "fake:model", "commit": "abc123"}


def sample_definition() -> EvalDefinition[str, str, str]:
    """One case of each outcome. One case has an attachment, usage, a metric and a trace id."""
    cases = [
        EvalCase(id="capital-france", input="France", expected="Paris", tags=("geo",)),
        EvalCase(id="capital-japan", input="Japan", expected="Tokyo", tags=("geo",)),
        EvalCase(id="flaky-network", input="Spain", expected="Madrid"),
        EvalCase(id="always-broken", input="Peru", expected="Lima"),
        EvalCase(id="bad-reply", input="Chile", expected="Santiago"),
        EvalCase(id="not-ready", input="Chad", expected="N'Djamena", skip="no data yet"),
        EvalCase(id="known-bug", input="Oman", expected="Muscat", xfail="bug 7"),
        EvalCase(id="fixed-bug", input="Cuba", expected="Havana", xfail="bug 8"),
        EvalCase(id="needs-setup", input="Laos", expected="Vientiane"),
    ]
    trials: dict[str, int] = {}

    async def task(country: str, ctx: TrialContext) -> str:
        trials[ctx.case_id] = trials.get(ctx.case_id, 0) + 1
        if ctx.case_id == "capital-france":
            ctx.attach("request", {"country": country})
            ctx.add_usage(input_tokens=12, output_tokens=3)
            ctx.metric("latencyMs", 12.5)
            ctx.trace_id = "trace-1"
            return "Paris"
        if ctx.case_id == "capital-japan":
            return "Kyoto"
        if ctx.case_id == "flaky-network":
            if trials[ctx.case_id] == 1:
                raise InfrastructureError("judge returned 503") from OSError("connection reset")
            return "Madrid"
        if ctx.case_id == "always-broken":
            raise ConnectionError("upstream refused the connection")
        if ctx.case_id == "bad-reply":
            raise ValueError("cannot parse the reply")
        if ctx.case_id == "known-bug":
            return "Salalah"
        if ctx.case_id == "fixed-bug":
            return "Havana"
        return ctx.skip("setup failed")

    return EvalDefinition(
        name="python-sample",
        dataset=Dataset(id="sample", cases=cases),
        task=task,
        scorers=[equals],
        trials=2,
        verdict=AtLeast(1),
        error_retries=1,
        checks=[rate("geo cases", where=tag("geo")).at_least(0.5)],
    )


async def write_sample(path: Path) -> None:
    """Runs the sample eval with `jsonl_file`, and writes its record to `path`.

    The stack traces are left out of the copy: they hold the paths of the machine that ran the eval.
    """
    with tempfile.TemporaryDirectory() as folder:
        raw = Path(folder) / "run.jsonl"
        result = await run_eval(
            sample_definition(), reporters=[jsonl_file(path=raw)], labels=LABELS
        )
        assert result.reporter_errors == ()
        events = [json.loads(line) for line in raw.read_text("utf-8").splitlines()]
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as file:
        for event in events:
            error = event.get("error")
            while isinstance(error, dict):
                error.pop("stack", None)
                error = error.get("cause")
            file.write(json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n")


def normalized(text: str) -> list[dict[str, Any]]:
    """The events with run IDs, times, durations and library versions replaced.

    Those fields can differ between a fresh run and the historical fixture.
    """
    events = [json.loads(line) for line in text.splitlines()]
    for event in events:
        event.update(runId="run", time="time")
        if event["type"] == "RunStarted" and "version" in event["library"]:
            event["library"]["version"] = "version"
        if "durationMs" in event:
            event["durationMs"] = 0
        if "summary" in event:
            event["summary"]["durationMs"] = 0
    return events
