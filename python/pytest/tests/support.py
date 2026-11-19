"""Helpers that the tests of trialkit.pytest share.

Each test writes a small test module and runs pytest on it with `pytester`. `HEADER` is the start of
every such module: a scorer, a task that does what its input says, and short ways to make cases
and an eval. The module writes the events of its runs as JSON Lines to `results/`, and the test
reads them with `read_runs`. `declare` is for the tests that do not run pytest.
"""

from __future__ import annotations

import json
import re
import textwrap
from dataclasses import dataclass
from typing import Any

import pytest

from pytest_trialkit._runs import DECLARATION_ATTRIBUTE, Declaration
from trialkit.core import EvalCase, EvalDefinition, ScoreValue, TrialContext, scorer
from trialkit.pytest import eval_suite

# The start of each test module that `run_module` writes.
HEADER = '''
import asyncio
import signal

import pytest

from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    jsonl_file,
    rate,
    scorer,
    tag,
)
from trialkit.pytest import eval_suite

# One reporter for all suites of the module: it writes one file for each run.
RECORD = jsonl_file(dir="results")


# The tests call the fixtures `eval_run` and `eval_score` by these short names.
@pytest.fixture
def run(eval_run):
    return eval_run


@pytest.fixture
def score(eval_score):
    return eval_score


@scorer(name="exact", version="1")
def exact(case, output, ctx):
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed, f"expected {case.expected!r}, got {output!r}")


async def task(text, ctx):
    """The input says what to do: `throw` (an infrastructure error), `bug` (an error that is no
    infrastructure problem), `skip` (ctx.skip), `spend` (10 tokens), `hang` or `interrupt`.

    Any other input is the output.
    """
    if text == "throw":
        raise ConnectionError("connection refused")
    if text == "bug":
        raise ValueError("bad input")
    if text == "skip":
        ctx.skip("no account")
    if text == "spend":
        ctx.add_usage(input_tokens=10)
    if text == "hang":
        await asyncio.Event().wait()
    if text == "interrupt":
        # What Ctrl+C does, at the moment that the task waits.
        signal.raise_signal(signal.SIGINT)
        await asyncio.Event().wait()
    return text


def case(id, input="ok", expected="ok", **fields):
    """A case that passes. A different `input` makes it fail."""
    return EvalCase(id=id, input=input, expected=expected, **fields)


def define(*cases, name="demo", **fields):
    return EvalDefinition(
        name=name,
        dataset=Dataset(id=name, cases=list(cases)),
        task=task,
        scorers=[exact],
        **fields,
    )
'''


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    """The scorer for the tests that build an eval in this process: the output equals `expected`."""
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed)


async def echo(text: str, ctx: TrialContext) -> str:
    """The task for the tests that build an eval in this process: it answers its input."""
    return text


def joined(*sources: str) -> str:
    """The sources of a module, each dedented on its own, one after the other."""
    return "\n".join(textwrap.dedent(source) for source in sources)


def write_module(pytester: pytest.Pytester, source: str, *, conftest: str | None = None) -> None:
    """Writes `test_demo.py`: `HEADER`, then `source`. The conftest is optional."""
    pytester.makepyfile(test_demo=HEADER + textwrap.dedent(source))
    if conftest is not None:
        pytester.makeconftest(conftest)


def run_module(
    pytester: pytest.Pytester, source: str, *args: str, conftest: str | None = None
) -> pytest.RunResult:
    """Writes the module (see `write_module`) and runs pytest on it in this process."""
    write_module(pytester, source, conftest=conftest)
    return pytester.runpytest(*args)


def verbose(test: str, state: str) -> str:
    """The regular expression of the line that `-v` prints for a test, for `re_match_lines`.

    `fnmatch_lines` cannot match the `[` of a test id: it is a character class there.
    """
    return rf"test_demo\.py::{re.escape(test)} {re.escape(state)}.*"


@dataclass(frozen=True)
class Events:
    """The events of one run, as the module wrote them."""

    events: list[dict[str, Any]]

    @property
    def types(self) -> list[str]:
        return [event["type"] for event in self.events]

    def of_type(self, kind: str) -> list[dict[str, Any]]:
        return [event for event in self.events if event["type"] == kind]

    @property
    def started(self) -> dict[str, Any]:
        (event,) = self.of_type("RunStarted")
        return event

    @property
    def summary(self) -> dict[str, Any]:
        (event,) = self.of_type("RunCompleted")
        summary: dict[str, Any] = event["summary"]
        return summary

    def case(self, case_id: str) -> dict[str, Any]:
        (event,) = [e for e in self.of_type("CaseCompleted") if e["caseId"] == case_id]
        return event


def read_runs(pytester: pytest.Pytester, directory: str = "results") -> list[Events]:
    """The runs that the module wrote to `directory` (`results/`, by default), one for each file, in
    file name order.
    """
    files = sorted((pytester.path / directory).glob("*.jsonl"))
    return [
        Events([json.loads(line) for line in file.read_text("utf-8").splitlines()])
        for file in files
    ]


def read_run(pytester: pytest.Pytester, directory: str = "results") -> Events:
    """The one run that the module wrote."""
    runs = read_runs(pytester, directory)
    assert len(runs) == 1, f"expected one run, found {len(runs)}"
    return runs[0]


def assert_case_outcomes(
    pytester: pytest.Pytester, expected: dict[str, str], *, directory: str = "results"
) -> None:
    """Compare every recorded case outcome, including cases from separate xdist workers."""
    runs = read_runs(pytester, directory)
    assert runs, f"expected a JSONL run in {directory}"
    cases = [
        (event["caseId"], event["outcome"])
        for run in runs
        for event in run.of_type("CaseCompleted")
    ]
    assert sorted(cases) == sorted(expected.items())


def declare(definition: EvalDefinition[Any, Any, Any], **options: Any) -> Declaration:
    """The declaration that `eval_suite` records for the eval, as the plugin gets it."""
    declaration = getattr(eval_suite(definition, **options), DECLARATION_ATTRIBUTE)
    assert isinstance(declaration, Declaration)
    return declaration
