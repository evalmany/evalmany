"""A comparison as plain text, GitHub-flavored Markdown or JSON.

Text is for a terminal. Markdown is for a pull-request comment or `$GITHUB_STEP_SUMMARY`. JSON is
the comparison itself. The TypeScript command line writes the same bytes (`render/comparison.ts`),
so each number goes through `to_fixed` and `number_text`, and a table lines up by UTF-16 units.
"""

from __future__ import annotations

import sys
from collections.abc import Mapping, Sequence
from typing import Any

from trialkit.cli._format import (
    case_text,
    eval_text,
    number_text,
    percent,
    plural,
    short_commit,
    short_hashes,
    signed_points,
)
from trialkit.cli._json import to_json
from trialkit.cli._model.config import by_text
from trialkit.cli._model.failures import total_categories
from trialkit.cli._model.gate import _covers
from trialkit.cli._model.types import (
    CaseFlip,
    CheckFlip,
    Comparison,
    Difference,
    ErrorEvidence,
    EvalComparison,
    FailureCategory,
    GateReasons,
    GateRule,
    NotCompared,
    RunRef,
)
from trialkit.cli._rates import early_stop_warning
from trialkit.cli._render.document import (
    Align,
    Block,
    Bullets,
    Heading,
    Paragraph,
    Table,
    write_markdown,
    write_text,
)
from trialkit.cli._render.limits import MAX_FLIP_ROWS
from trialkit.cli._render.pairwise import PAIRWISE_HEADERS, PAIRWISE_NOTE, pairwise_cells
from trialkit.cli._time import time_text
from trialkit.cli._util import js_items
from trialkit.core.internal import json_text
from trialkit.core.util import describe_value, to_fixed

# The case ids that a sentence lists; one more word counts the rest.
_MAX_LISTED_IDS = 5
# Descriptive low-p display cutoff, conditional on exchangeable trials; never a gate.
_FLIP_ALPHA = 0.05
# Four relative machine epsilons allow for floating-point rounding at the exact cutoff.
_FLIP_THRESHOLD = _FLIP_ALPHA * (1 + 4 * sys.float_info.epsilon)

_WORSE = "changed from pass to fail"
# What a table cell shows for a value that does not exist (an en dash).
_DASH = "\u2013"
# The two estimates of pass@k, with the name of each in a table.
_ESTIMATES = (("passAtK", "pass@"), ("passHatK", "pass^"))

_LEFT: Align = "left"
_RIGHT: Align = "right"
_FLIP_ALIGN = [_LEFT] * 4
_NUMBER_ALIGN = [_LEFT, _RIGHT, _RIGHT, _RIGHT]
_PASS_K_ALIGN = [_LEFT, _RIGHT, _RIGHT, _RIGHT, _LEFT]
_CASE_PASS_K_ALIGN = [_LEFT, _LEFT, _RIGHT, _RIGHT, _RIGHT]
_PAIRWISE_ALIGN = [_LEFT, _LEFT, *[_RIGHT] * len(PAIRWISE_HEADERS)]

_FLIP_NOTE = (
    "p: one-sided Fisher exact p-value, conditional on fixed counts and exchangeable trials under "
    "the null. Replayed or dependent trials need not satisfy this assumption. Descriptive only, "
    "not a gate; a large p-value does not establish noise."
)


def render_comparison(model: Comparison, format: str = "text") -> str:
    """The comparison as `text` (the default), GitHub-flavored `markdown` or `json`.

    JSON is the comparison as `trialkit compare --format json` writes it. Raises a `ValueError`
    for any other format.
    """
    if format == "json":
        return to_json(model)
    if format not in ("text", "markdown"):
        raise ValueError(
            'render_comparison: format must be "text", "markdown" or "json", '
            f"got {describe_value(format)}"
        )
    blocks = _comparison_blocks(model, pooled=format == "text")
    return write_markdown(blocks) if format == "markdown" else write_text(blocks)


def _comparison_blocks(model: Comparison, *, pooled: bool) -> list[Block]:
    gate = model["gate"]
    return [
        Heading(1, "trialkit compare"),
        Paragraph(f"Total coverage: {_coverage_text(model['coverage'])}."),
        Bullets(
            [
                f"{eval_text(item['name'], item['key'])}: {_coverage_text(item['coverage'])}."
                f"{_sample_note(item)}"
                for item in [*model["evals"], *model["notCompared"]]
            ]
        ),
        Paragraph(_summary_text(model["evals"], model["notCompared"], model["by"])),
        *(
            block
            for evaluation in model["evals"]
            for block in _eval_blocks(evaluation, gate, pooled=pooled)
        ),
        *_not_compared_blocks(model["notCompared"], gate),
    ]


def _summary_text(
    evals: Sequence[EvalComparison], not_compared: Sequence[NotCompared], by: Sequence[str]
) -> str:
    """Count failed series and name the gate categories."""
    pairing = (
        f"Runs are paired by eval name and by {by_text(by)}."
        if by
        else "Runs are paired by eval name."
    )
    series: list[EvalComparison | NotCompared] = [*evals, *not_compared]
    failures = sum(1 for item in series if item["failureCategories"])
    categories = total_categories(series)
    names = ", ".join(eval_text(series["name"], series["key"]) for series in not_compared)
    count = f" {len(not_compared)} series not compared ({names})." if not_compared else ""
    verdict = (
        f"{failures} series failed the gate: {category_text(categories)}"
        if failures
        else "gate passed"
        if evals or (not_compared and all(item.get("allowedRemoval") for item in not_compared))
        else "gate not evaluated"
    )
    removed = [series for series in not_compared if series.get("allowedRemoval")]
    removals = (
        " Allowed removals: "
        + ", ".join(eval_text(series["name"], series["key"]) for series in removed)
        + "."
        if removed
        else ""
    )
    empty = (
        " Nothing was compared: no eval has a completed run in both base and head with a case "
        "that passed or failed in both runs."
        if not evals
        else ""
    )
    return (
        f"{plural(len(evals), 'eval')} compared; {verdict}.{empty}{count}{removals} {pairing} "
        "A change is head minus base, in percentage points (pp), with its 95% interval."
    )


def _eval_blocks(evaluation: EvalComparison, gate: GateRule, *, pooled: bool) -> list[Block]:
    differences = evaluation["differences"]
    labels = [item for item in differences if item["kind"] == "label"]
    configs = [item for item in differences if item["kind"] == "config"]
    warnings = [item for item in differences if item["kind"] not in ("label", "config")]
    return [
        Heading(2, eval_text(evaluation["name"], evaluation["key"])),
        Paragraph(f"Coverage: {_coverage_text(evaluation['coverage'])}."),
        Paragraph(_verdict_text(evaluation, gate)),
        *_rate_gate_blocks(evaluation),
        Bullets(
            [
                _run_text("Base", evaluation["base"]),
                _run_text("Head", evaluation["head"]),
                *_config_text(configs),
                *_labels_text(labels),
            ]
        ),
        *_warning_blocks(warnings),
        *_cases_blocks(evaluation["cases"]),
        *_flip_blocks(evaluation["flips"], gate),
        *_check_flip_blocks(evaluation["checkFlips"]),
        *_error_blocks(evaluation["errors"]),
        *_check_sides_blocks(evaluation.get("checksOnlyBase"), evaluation.get("checksOnlyHead")),
        *_rate_blocks(evaluation, pooled=pooled),
        *_pass_k_blocks(evaluation.get("passK")),
        *_pairwise_blocks(evaluation.get("pairwise")),
        *_value_blocks("Usage", evaluation.get("usage")),
        *_value_blocks("Trial metric means", evaluation.get("metrics")),
        *_unattributed_metric_blocks(evaluation.get("unattributedMetrics")),
    ]


def _rate_gate_blocks(evaluation: EvalComparison) -> list[Block]:
    diagnostic = evaluation.get("rateGateDiagnostic")
    return [Paragraph(diagnostic)] if diagnostic else []


def _pairwise_blocks(results: Sequence[Mapping[str, Any]] | None) -> list[Block]:
    if not results:
        return []
    missing = [_DASH] * len(PAIRWISE_HEADERS)
    rows = [row for result in results for row in _pairwise_rows(result, missing)]
    return [
        Paragraph(f"Pairwise verdicts (informational; no gate). {PAIRWISE_NOTE}"),
        Table(["Scorer", "Side", *PAIRWISE_HEADERS], _PAIRWISE_ALIGN, rows),
        *(Paragraph(_pairwise_note(result)) for result in results),
    ]


def _pairwise_rows(result: Mapping[str, Any], missing: list[str]) -> list[list[str]]:
    """The rows of one scorer: base, head and, when both sides compare, the change."""
    scorer = f"{result['name']}@{result['version']}"
    base, head, change = result["base"], result["head"], result["change"]
    before = [scorer, "Base", *(missing if base is None else pairwise_cells(base))]
    after = [scorer, "Head", *(missing if head is None else pairwise_cells(head))]
    if change is None:
        return [before, after]
    not_worse = change["notWorseRate"]
    flip_rate = change["orderFlipRate"]
    flip_delta = "" if flip_rate is None else f": {signed_points(flip_rate)} pp"
    candidate, baseline, tie = change["candidate"], change["baseline"], change["tie"]
    return [
        before,
        after,
        [
            scorer,
            "Change",
            _signed(candidate),
            _signed(baseline),
            _signed(tie),
            _signed(candidate + baseline + tie),
            f"{signed_points(change['candidateShare'])} pp",
            _DASH if not_worse is None else f"{signed_points(not_worse)} pp",
            f"{_signed(change['orderFlips'])} / {_signed(change['orderReported'])}{flip_delta}",
        ],
    ]


def _signed(value: int) -> str:
    return f"+{value}" if value > 0 else str(value)


def _pairwise_note(result: Mapping[str, Any]) -> str:
    reason = result.get("reason")
    tail = f" Not compared: {reason}; each side shows its full run." if reason else ""
    return (
        f"{result['name']}@{result['version']}: {result['comparedCases']} shared scored cases, "
        f"{result['baseExcluded']} base and {result['headExcluded']} head cases left out.{tail}"
    )


def _pass_k_blocks(estimates: Sequence[Mapping[str, Any]] | None) -> list[Block]:
    if estimates is None:
        return []
    rows = [row for estimate in estimates for row in _pass_k_rows(estimate)]
    return [
        Paragraph("pass@k and pass^k (head minus base; no interval or gate):"),
        Table(["Estimate", "Base", "Head", "Change", "Cases"], _PASS_K_ALIGN, rows),
        *(block for estimate in estimates for block in _case_pass_k_blocks(estimate)),
    ]


def _pass_k_rows(estimate: Mapping[str, Any]) -> list[list[str]]:
    """The pass@k row and the pass^k row of one k. Both say why when a side has no estimate."""
    k, included, excluded = estimate["k"], estimate["included"], estimate["excluded"]
    cases = (
        _DASH
        if included is None or excluded is None
        else f"{included} included; {excluded} left out"
    )
    base, head, change = estimate["base"], estimate["head"], estimate["change"]
    if any(
        side is None or side[measure] is None
        for side in (base, head, change)
        for measure, _ in _ESTIMATES
    ):
        reason = estimate.get("reason")
        message = f"not computed: {'no eligible cases' if reason is None else reason}"
        return [[f"{name}{k}", message, message, message, cases] for _, name in _ESTIMATES]
    return [
        [
            f"{name}{k}",
            f"{percent(base[measure])} "
            f"({plural(included, 'case')}, {plural(base['trials'], 'trial')})",
            f"{percent(head[measure])} "
            f"({plural(included, 'case')}, {plural(head['trials'], 'trial')})",
            f"{signed_points(change[measure])} pp",
            cases,
        ]
        for measure, name in _ESTIMATES
    ]


def _case_pass_k_blocks(estimate: Mapping[str, Any]) -> list[Block]:
    k, cases = estimate["k"], estimate["cases"]
    if not cases:
        return []
    rows = [
        [
            case["caseId"],
            f"{name}{k}",
            _pass_k_cell(case["base"], measure),
            _pass_k_cell(case["head"], measure),
            _pass_k_cell(case["change"], measure, signed=True),
        ]
        for case in cases
        for measure, name in _ESTIMATES
    ]
    return [
        Paragraph(f"Per-case estimates for k={k}:"),
        Table(["Case", "Estimate", "Base", "Head", "Change"], _CASE_PASS_K_ALIGN, rows),
    ]


def _pass_k_cell(values: Mapping[str, Any], measure: str, *, signed: bool = False) -> str:
    value = values[measure]
    if value is None:
        return f"not computed: {values['reason']}"
    return (
        f"{signed_points(value)} pp"
        if signed
        else f"{percent(value)} (1 case, {plural(values['trials'], 'trial')})"
    )


def _value_blocks(
    title: str, values: Mapping[str, Mapping[str, float | None]] | None
) -> list[Block]:
    """A table of usage or metric values: base, head and change, `unknown` for a missing one."""
    if values is None:
        return []
    rows = [
        [name, _shown(value["base"]), _shown(value["head"]), _shown(value["change"])]
        for name, value in js_items(values)
    ]
    return [
        Paragraph(f"{title} (head minus base):"),
        Table(["Name", "Base", "Head", "Change"], _NUMBER_ALIGN, rows),
    ]


def _shown(value: float | None) -> str:
    return "unknown" if value is None else number_text(value)


def _verdict_text(evaluation: EvalComparison, gate: GateRule) -> str:
    if evaluation["failureCategories"]:
        return (
            f"Gate failed: {category_text(evaluation['failureCategories'])}. "
            f"{failure_text(evaluation, gate)}."
        )
    reason = evaluation["rates"]["paired"].get("reason")
    return " ".join(
        [
            "Gate passed.",
            *(
                [
                    f"The paired rate rule did not run: {reason}."
                    if reason
                    else "The paired case interval can miss smaller regressions."
                ]
                if gate["rate"]
                else []
            ),
            *_unlikely_flips_text(evaluation["flips"]),
        ]
    )


def category_text(categories: Sequence[FailureCategory]) -> str:
    return ", ".join(
        "quality regression"
        if category == "quality-regression"
        else f"errors ({category[7:]})"
        if category.startswith("errors-")
        else category
        for category in categories
    )


def _error_blocks(errors: Sequence[ErrorEvidence]) -> list[Block]:
    if not errors:
        return []
    return [
        Paragraph("Errors recorded in head:"),
        Table(
            ["Case or check", "Error"],
            [_LEFT, _LEFT],
            [
                [f"{error['kind']} {error['name']}", f"{error['errorClass']}: {error['message']}"]
                for error in errors
            ],
        ),
    ]


def _coverage_text(coverage: Mapping[str, Any]) -> str:
    accepted = "; dataset change accepted" if coverage["accepted"] else ""
    return (
        f"{coverage['compared']} of {plural(coverage['baseline'], 'baseline case')} compared "
        f"({coverage['inputChanged']} input changed, {coverage['removed']} removed, "
        f"{coverage['added']} added, {coverage['uncounted']} uncounted){accepted}"
    )


def _sample_note(series: Mapping[str, Any]) -> str:
    """` sample of S of T cases (seed "SEED"); N compared.` for a sampled series, else nothing."""
    comparison = series.get("comparison")
    sample = series.get("sample") or (comparison.get("sample") if comparison else None)
    if sample is None:
        return ""
    return (
        f" sample of {len(sample['ids'])} of {sample['total']} cases "
        f"(seed {json_text(sample['seed'])}); {series['coverage']['compared']} compared."
    )


def _unattributed_metric_blocks(metrics: Mapping[str, Sequence[str]] | None) -> list[Block]:
    """Name the metrics that no case id scoped to the compared cases."""
    if metrics is None:
        return []
    return [
        Paragraph(
            f"{side} trial metrics without case IDs: {ids_text([json_text(n) for n in names])}."
        )
        for side, names in metrics.items()
        if names
    ]


def _unlikely_flips_text(flips: Sequence[CaseFlip]) -> list[str]:
    """Descriptive low-p flips outside gate coverage, conditional on exchangeable trials."""
    ids = [
        flip["caseId"]
        for flip in flips
        if flip["kind"] == "flipped"
        and flip.get("pValue") is not None
        and flip["pValue"] <= _FLIP_THRESHOLD
    ]
    if not ids:
        return []
    verb = "has" if len(ids) == 1 else "have"
    return [
        f"{plural(len(ids), 'flipped case')} {verb} low Fisher p "
        f"(exchangeable trials under the null; p ≤ {_FLIP_ALPHA}; not gated): {ids_text(ids)}."
    ]


def failure_text(evaluation: EvalComparison, gate: GateRule) -> str:
    """Detailed gate reasons, with quality separate from errors and coverage."""
    regression = evaluation["failure"]
    if regression is None:
        return ""
    flips = gate["flips"]
    # A rule that covers some tags names them. `all` covers every case, so it needs no words.
    tagged = "" if isinstance(flips, str) else f"tagged {' or '.join(flips)} "
    errored_checks = sum(1 for error in evaluation["errors"] if error["kind"] == "check")
    reasons = [
        *_case_reasons(regression, tagged),
        *(
            [f"{plural(errored_checks, 'set check')} ended in error in head"]
            if errored_checks
            else []
        ),
        *_coverage_reasons(regression.get("removed", []), evaluation["cases"]["onlyBase"], tagged),
        *(
            [
                f"baseline coverage {percent(regression['coverage']['ratio'])} "
                f"is below {percent(regression['coverage']['minimum'])}"
            ]
            if "coverage" in regression
            else []
        ),
        *_check_reasons(regression, evaluation["checkFlips"]),
        *_rate_reasons(regression, evaluation["rates"]["paired"]["change"]),
        *_stop_reasons(regression, evaluation["head"]),
        *_cost_reasons(regression),
    ]
    return "; ".join(reasons)


def _case_reasons(regression: GateReasons, tagged: str) -> list[str]:
    cases = regression["cases"]
    errored = regression["errored"]
    reasons: list[str] = []
    if cases:
        reasons.append(f"{plural(len(cases), 'case')} {tagged}{_WORSE} ({ids_text(cases)})")
    if errored:
        reasons.append(
            f"{plural(len(errored), 'case')} ended in error in head ({ids_text(errored)})"
        )
    return reasons


def _coverage_reasons(removed: Sequence[str], only_base: Sequence[str], tagged: str) -> list[str]:
    """The gated cases that left the head run: `removed` when the base run is the only one that has
    the case, `lost its verdict` when the head run has it with no pass or fail."""
    in_base_only = set(only_base)
    absent = [case_id for case_id in removed if case_id in in_base_only]
    lost = [case_id for case_id in removed if case_id not in in_base_only]
    reasons: list[str] = []
    if absent:
        reasons.append(f"{plural(len(absent), 'case')} {tagged}removed ({ids_text(absent)})")
    if lost:
        possessive = "its" if len(lost) == 1 else "their"
        reasons.append(
            f"{plural(len(lost), 'case')} {tagged}lost {possessive} verdict ({ids_text(lost)})"
        )
    return reasons


def _check_reasons(regression: GateReasons, check_flips: Sequence[CheckFlip]) -> list[str]:
    changed = regression["checks"]
    missing = regression.get("missingChecks", [])
    reasons = (
        [f"{plural(len(changed), 'set check')} {_WORSE} ({ids_text(changed)})"] if changed else []
    )
    return [*reasons, *_lost_check_reasons(missing)]


def _lost_check_reasons(checks: Sequence[str]) -> list[str]:
    if not checks:
        return []
    possessive = "its" if len(checks) == 1 else "their"
    return [f"{plural(len(checks), 'set check')} lost {possessive} verdict ({ids_text(checks)})"]


def _rate_reasons(regression: GateReasons, change: Mapping[str, float] | None) -> list[str]:
    if "partialTrials" in regression:
        return [regression["partialTrials"]]
    if not regression["trialPassRate"] or change is None:
        return []
    return [
        f"the paired case mean changed by {signed_points(change['difference'])} pp "
        f"(95% CI {signed_points(change['low'])} to {signed_points(change['high'])})"
    ]


def _stop_reasons(regression: GateReasons, head: RunRef) -> list[str]:
    reasons: list[str] = []
    if "baseStoppedBy" in regression:
        reasons.append(f"the base run stopped early ({regression['baseStoppedBy']})")
    if regression["stoppedEarly"]:
        stopped_by = head.get("stoppedBy")
        suffix = f" ({stopped_by})" if stopped_by else ""
        reasons.append(f"the head run stopped early{suffix}")
    partial = regression.get("partial")
    if partial is not None:
        reasons.append(f"{partial['ran']} of {partial['size']} cases ran in head")
    base_partial = regression.get("basePartial")
    if base_partial is not None:
        reasons.append(f"{base_partial['ran']} of {base_partial['size']} cases ran in base")
    return reasons


def _exceeded_cost_text(actual: float, limit: float) -> str:
    value, ceiling = number_text(actual), number_text(limit)
    if value == ceiling:
        value, ceiling = json_text(actual), json_text(limit)
    return f"head cost {value} USD exceeds {ceiling} USD"


def _cost_reasons(regression: GateReasons) -> list[str]:
    cost = regression.get("cost")
    if cost is None:
        return []
    limit = number_text(cost["limit"])
    if cost["actual"] is None:
        return [f"head cost is unknown (limit {limit} USD)"]
    return [_exceeded_cost_text(cost["actual"], cost["limit"])]


def _run_text(side: str, run: RunRef) -> str:
    """`Base: run 3f2a…, started 2026-10-30 10:00 UTC, the latest completed of 3 runs, stopped early
    (tokenBudget)`"""
    latest = f", the latest completed of {run['runs']} runs" if run["runs"] > 1 else ""
    stopped_by = run.get("stoppedBy")
    stopped = "" if stopped_by is None else f", stopped early ({stopped_by})"
    return f"{side}: run {run['runId']}, started {time_text(run['time'])} UTC{latest}{stopped}"


def _config_text(changes: Sequence[Difference]) -> list[str]:
    """One list item for the config fields that differ, or none: `Config that differs: model: a →
    b · effort: low → high`."""
    if not changes:
        return []
    fields = " · ".join(f"{item['name']}: {item['base']} → {item['head']}" for item in changes)
    return [f"Config that differs: {fields}"]


def _labels_text(labels: Sequence[Difference]) -> list[str]:
    """One list item for the labels that differ, or none."""
    if not labels:
        return []
    return [f"Labels that differ: {'; '.join(_label_change(item) for item in labels)}"]


def _label_change(label: Difference) -> str:
    base, head = label["base"], label["head"]
    if label["name"] == "commit":
        base, head = short_commit(base), short_commit(head)
    return f"{label['name']} {base} → {head}"


def _warning_blocks(warnings: Sequence[Difference]) -> list[Block]:
    """The differences that make the pass rates or the outcomes of the two runs not comparable."""
    if not warnings:
        return []
    return [
        Paragraph("⚠ The runs may not compare:"),
        Bullets(
            [
                f"{item['kind']} {item['name']}: "
                f"{short_hashes(item['base'])} → {short_hashes(item['head'])}"
                for item in warnings
            ]
        ),
    ]


def _cases_blocks(cases: Mapping[str, Sequence[str]]) -> list[Block]:
    """The cases that only one run has, the cases whose input changed, and the cases that the rates
    leave out."""
    sentences = [
        template.format(ids_text(ids))
        for template, ids in (
            ("Cases in the base run only: {}.", cases["onlyBase"]),
            ("Cases in the head run only: {}.", cases["onlyHead"]),
            ("Cases whose input changed, so they are not compared: {}.", cases["inputChanged"]),
            (
                "Cases that did not pass or fail in both runs, so the rates leave them out: {}.",
                cases["uncounted"],
            ),
        )
        if ids
    ]
    return [Paragraph(" ".join(sentences))] if sentences else []


def ids_text(ids: Sequence[str]) -> str:
    """The first few ids (or hashes) of a list, joined by commas; one more word counts the rest."""
    more = len(ids) - _MAX_LISTED_IDS
    if more > 0:
        return f"{', '.join(ids[:_MAX_LISTED_IDS])}, … {more} more"
    return ", ".join(ids)


def _flip_blocks(flips: Sequence[CaseFlip], gate: GateRule) -> list[Block]:
    """The note follows gate coverage. Fixed-count pass-to-fail flips show conditional p-values."""
    if not flips:
        return [Paragraph("No case changed outcome.")]
    rows = [
        [flip["caseId"], case_text(flip["base"]), case_text(flip["head"]), _flip_kind_text(flip)]
        for flip in flips[:MAX_FLIP_ROWS]
    ]
    more = len(flips) - len(rows)
    if more > 0:
        rows.append([f"… {more} more", "", "", ""])
    tested = any(flip.get("pValue") is not None for flip in flips)
    uncovered = any(
        flip["base"]["outcome"] == "pass"
        and flip["head"]["outcome"] == "fail"
        and not _covers(gate["flips"], flip["base"], flip["head"])
        for flip in flips
    )
    return [
        Paragraph(
            f"{plural(len(flips), 'case')} changed outcome (outcome, passed / counted trials), "
            "gate failures first:"
        ),
        Table(["Case", "Base", "Head", "Kind"], _FLIP_ALIGN, rows),
        *([Paragraph(_FLIP_NOTE)] if tested else []),
        *(
            [Paragraph("A flip that no --gate-flips tag covers does not fail the gate.")]
            if uncovered
            else []
        ),
    ]


def _flip_kind_text(flip: CaseFlip) -> str:
    """The flip kind and descriptive Fisher p-value, without a chance/noise attribution."""
    kind, p_value = flip["kind"], flip.get("pValue")
    if p_value is None:
        return kind
    p = "p < 0.001" if p_value < 0.001 else f"p = {to_fixed(p_value, 3)}"
    if kind != "flipped":
        return f"{kind} ({p})"
    chance = "low Fisher p" if p_value <= _FLIP_THRESHOLD else "Fisher p above cutoff"
    return f"flipped, {chance} ({p})"


def _check_flip_blocks(flips: Sequence[CheckFlip]) -> list[Block]:
    """The set checks that changed outcome, or nothing."""
    if not flips:
        return []
    return [
        Paragraph(f"{plural(len(flips), 'set check')} changed outcome, gate failures first:"),
        Table(
            ["Set check", "Base", "Head", "Kind"],
            _FLIP_ALIGN,
            [
                [flip["name"], flip["base"]["outcome"], flip["head"]["outcome"], flip["kind"]]
                for flip in flips
            ],
        ),
    ]


def _check_sides_blocks(
    only_base: Sequence[str] | None, only_head: Sequence[str] | None
) -> list[Block]:
    return [
        *([Paragraph(f"Set checks in base only: {ids_text(only_base)}.")] if only_base else []),
        *([Paragraph(f"Set checks in head only: {ids_text(only_head)}.")] if only_head else []),
    ]


def _rate_blocks(evaluation: EvalComparison, *, pooled: bool) -> list[Block]:
    cases = evaluation["cases"]
    counted = cases["compared"] - len(cases["uncounted"])
    if counted == 0:
        return [
            Paragraph(
                "No case passed or failed in both runs, so there are no pass rates to compare."
            )
        ]
    rates = evaluation["rates"]
    warning = early_stop_warning(evaluation["base"]["policy"]) or early_stop_warning(
        evaluation["head"]["policy"]
    )
    scopes: list[tuple[str, Mapping[str, Any]]] = [
        ("All cases", rates),
        *((f"Tag {tag['tag']}", tag) for tag in evaluation["tags"] if tag["paired"]["cases"] > 0),
    ]
    rows: list[list[str]] = []
    for scope, values in scopes:
        paired = values["paired"]
        change = paired["change"]
        rows.append(
            [
                scope,
                *[
                    _DASH
                    if paired[side] is None
                    else (
                        f"{percent(paired[side])} ({plural(paired['cases'], 'case')}, "
                        f"{plural(paired[side + 'Trials'], 'trial')})"
                    )
                    for side in ("base", "head")
                ],
                (
                    f"{signed_points(change['difference'])} pp "
                    f"({signed_points(change['low'])} to {signed_points(change['high'])})"
                )
                if change
                else _DASH,
            ]
        )
    reason = rates["paired"].get("reason")
    blocks: list[Block] = [
        *([Paragraph(warning)] if warning else []),
        *(
            [
                Paragraph(
                    f"The paired case interval is not computed: {reason}. "
                    "Other gate rules still apply."
                )
            ]
            if reason
            else []
        ),
        Paragraph(
            "Paired mean case trial pass rate (equal case weights; "
            "95% interval for new cases, not trial noise):"
        ),
        Table(["Scope", "Base", "Head", "Change (95% CI)"], _NUMBER_ALIGN, rows),
    ]
    if not pooled:
        return blocks
    blocks.append(Paragraph("Descriptive pooled pass rates (no change interval or rate gate):"))
    for measure in ("trials", "cases"):
        rows = []
        for scope, values in scopes:
            cells = [f"{scope}: {measure}"]
            for side in ("base", "head"):
                rate = values[measure][side]
                case_rate, trial_rate = values["cases"][side], values["trials"][side]
                cells.append(
                    (
                        f"{percent(rate['rate'])} ({rate['passes']}/{rate['n']}; "
                        f"{plural(case_rate['n'] if case_rate else 0, 'case')}, "
                        f"{plural(trial_rate['n'] if trial_rate else 0, 'trial')})"
                    )
                    if rate
                    else _DASH
                )
            rows.append(cells)
        blocks.append(Table(["Scope", "Base", "Head"], [_LEFT, _RIGHT, _RIGHT], rows))
    return blocks


def _not_compared_blocks(not_compared: Sequence[NotCompared], gate: GateRule) -> list[Block]:
    if not not_compared:
        return []
    return [
        Heading(2, "Not compared"),
        Bullets([not_compared_text(series, gate) for series in not_compared]),
        *(block for series in not_compared for block in _uncompared_details(series, gate)),
    ]


def _estimate_blocks(series: NotCompared) -> list[Block]:
    """The pass@k and pairwise tables of a series that was not compared, under its name."""
    pass_k, pairwise = series.get("passK"), series.get("pairwise")
    if pass_k is None and pairwise is None and not series["errors"]:
        return []
    return [
        Paragraph(eval_text(series["name"], series["key"])),
        *_error_blocks(series["errors"]),
        *_pass_k_blocks(pass_k),
        *_pairwise_blocks(pairwise),
    ]


def _uncompared_details(series: NotCompared, gate: GateRule) -> list[Block]:
    comparison = series.get("comparison")
    if comparison is None:
        return _estimate_blocks(series)
    differences = comparison["differences"]
    labels = [item for item in differences if item["kind"] == "label"]
    configs = [item for item in differences if item["kind"] == "config"]
    warnings = [item for item in differences if item["kind"] not in ("label", "config")]
    return [
        Heading(3, eval_text(series["name"], series["key"])),
        *_rate_gate_blocks(comparison),
        Bullets(
            [
                _run_text("Base", comparison["base"]),
                _run_text("Head", comparison["head"]),
                *_config_text(configs),
                *_labels_text(labels),
            ]
        ),
        *_warning_blocks(warnings),
        *_cases_blocks(comparison["cases"]),
        *_flip_blocks(comparison["flips"], gate),
        *_check_flip_blocks(comparison["checkFlips"]),
        *_error_blocks(series["errors"]),
        *_pass_k_blocks(series.get("passK")),
        *_pairwise_blocks(series.get("pairwise")),
        *_value_blocks("Usage", comparison.get("usage")),
        *_value_blocks("Trial metric means", comparison.get("metrics")),
    ]


def not_compared_text(series: NotCompared, gate: GateRule | None = None) -> str:
    """`triage: no run in base`, `broken: no run in head completed`, `stable: no case is in both
    runs (only in base: a; only in head: b)`, `edited: no case is in both runs with the same input
    (input changed: a, b)`, `errors: no case passed or failed in both runs (in both runs: a, b)`.
    An eval with `by` labels gets its values: `triage · gpt-5.2`."""
    problems = [*_side_problems("base", series["base"]), *_side_problems("head", series["head"])]
    if series.get("headNewestIncomplete"):
        problems = [
            "newest run in head did not complete" if item == "no run in head completed" else item
            for item in problems
        ]
    if series.get("allowedRemoval"):
        problems.append("removal allowed")
    if series["failureCategories"]:
        problems.insert(0, f"gate failed: {category_text(series['failureCategories'])}")
    has_comparison = "comparison" in series and gate is not None
    if "comparison" in series and gate is not None:
        reason = failure_text(series["comparison"], gate)
        if reason:
            problems.append(reason)
    base_stopped_by = series.get("baseStoppedBy")
    if not has_comparison and base_stopped_by is not None:
        problems.append(f"base run stopped early ({base_stopped_by})")
    stopped_by = series.get("headStoppedBy")
    if not has_comparison and stopped_by is not None:
        problems.append(f"head run stopped early ({stopped_by})")
    partial = series.get("headPartial")
    if not has_comparison and partial is not None:
        problems.append(f"{partial['ran']} of {partial['size']} cases ran in head")
    cases = series.get("cases")
    only_base, only_head = series.get("checksOnlyBase"), series.get("checksOnlyHead")
    reasons = [
        *problems,
        *([] if cases is None else [_no_case_text(cases)]),
        *([f"set checks only in base: {ids_text(only_base)}"] if only_base else []),
        *([f"set checks only in head: {ids_text(only_head)}"] if only_head else []),
        *([] if has_comparison else _head_cost_text(series.get("cost"))),
    ]
    return f"{eval_text(series['name'], series['key'])}: {'; '.join(reasons)}"


def _side_problems(side: str, state: str) -> list[str]:
    if state == "none":
        return [f"no run in {side}"]
    return [f"no run in {side} completed"] if state == "incomplete" else []


def _head_cost_text(cost: Mapping[str, Any] | None) -> list[str]:
    if cost is None:
        return []
    if cost["actual"] is None:
        source = f"run {cost['runId']}" if cost.get("runId") else "no completed run"
        return [f"head cost is unknown ({source})"]
    return [_exceeded_cost_text(cost["actual"], cost["limit"])]


def _no_case_text(cases: Mapping[str, Sequence[str]]) -> str:
    uncounted, input_changed = cases["uncounted"], cases["inputChanged"]
    ids = [
        f"{label}: {ids_text(values)}"
        for label, values in (
            ("in both runs", uncounted),
            ("input changed", input_changed),
            ("only in base", cases["onlyBase"]),
            ("only in head", cases["onlyHead"]),
        )
        if values
    ]
    same = " with the same input" if input_changed else ""
    lead = "passed or failed in both runs" if uncounted else f"is in both runs{same}"
    detail = f" ({'; '.join(ids)})" if ids else ""
    return f"no case {lead}{detail}"
