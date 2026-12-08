"""A person supplies a model module and explicitly runs calibration. Never run this in CI."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import math
import os
import re
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from types import ModuleType
from typing import Any, cast

from recipes import (
    Client,
    LoadedRecipe,
    Mode,
    Recipe,
    Run,
    calibrate_recipe,
    check_decision_fixture,
    check_fixture,
    check_hybrid_fixture,
    pilot_fixtures,
    read_fixture_folders,
    read_fixtures,
    recipe_of,
    trial_count,
)

from trialkit.core import DecisionClient, wilson
from trialkit.core.util import (
    canonical_json,
    describe_value,
    error_message,
    is_plain_object,
    sha256_hex,
)
from trialkit.judge import HybridOptions


def settings_from(value: object) -> dict[str, Any]:
    """Validate and copy the settings that the supplied module exports: flat JSON, for a report."""
    if not is_plain_object(value):
        raise TypeError(f"settings must be a JSON object, got {describe_value(value)}")
    settings: dict[str, Any] = {}
    for key, setting in value.items():
        try:
            key.encode("utf-8")
        except UnicodeEncodeError as error:
            raise TypeError(
                f"settings keys must be well-formed strings, got {describe_value(key)}"
            ) from error
        try:
            if isinstance(setting, str):
                setting.encode("utf-8")
                valid = True
            else:
                valid = (
                    setting is None
                    or isinstance(setting, bool)
                    or (isinstance(setting, int | float) and math.isfinite(setting))
                )
        except (OverflowError, UnicodeEncodeError):
            valid = False
        if not valid:
            raise TypeError(
                f"settings.{key} must be a well-formed string, finite number, boolean or null, "
                f"got {describe_value(setting)}"
            )
        settings[key] = setting
    return settings


def _sha256(text: str) -> str:
    return "sha256:" + sha256_hex(text)


def _require_fixtures(fixtures: Sequence[LoadedRecipe]) -> None:
    """With no fixture there is nothing to freeze, and an empty report would count as complete."""
    if not fixtures:
        raise TypeError("fixtures must be a nonempty array")


def _client_ids(model: Client) -> dict[str, str]:
    """The ids that a freeze records for the clients of a run."""
    if isinstance(model, HybridOptions):
        return {"extractor": model.extractor.id, "decisions": model.decisions.id}
    if hasattr(model, "decide"):
        return {"decisions": cast(DecisionClient, model).id}
    return {"model": model.id}


async def snapshot_of(
    fixtures: Sequence[LoadedRecipe],
    model: Client,
    settings: Mapping[str, Any],
    trials: int = 1,
) -> dict[str, Any]:
    """Check every fixture, then hash the requests that the judges would send."""
    _require_fixtures(fixtures)
    count = trial_count(trials)
    canonical_json(settings)  # Programmatic callers also pass JSON settings.
    recipes = []
    for item in fixtures:
        fixture = item["fixture"]
        identity: dict[str, str] = {}
        if isinstance(model, HybridOptions):
            requests, identity = await check_hybrid_fixture(fixture, settings)
        elif hasattr(model, "decide"):
            requests, identity = await check_decision_fixture(fixture, settings)
        else:
            requests = await check_fixture(fixture, settings)
        template = recipe_of(fixture["id"]).template
        # Only the fields that the template has, as the TypeScript package writes them.
        fields = {key: value for key, value in asdict(template).items() if value is not None}
        if "pass_rule" in fields:
            fields["passRule"] = fields.pop("pass_rule")
        recipes.append(
            {
                "id": fixture["id"],
                "template": f"{template.id}@{template.version}",
                "templateHash": _sha256(canonical_json(fields)),
                "requestsHash": _sha256(canonical_json(requests)),
                "fixtureHash": item["fixture_hash"],
                **identity,
            }
        )
    return {
        **_client_ids(model),
        **({"trials": count} if count > 1 else {}),
        "settings": dict(settings),
        "recipes": recipes,
    }


def _missing_pins(snapshot: Mapping[str, Any], rows: Sequence[Mapping[str, Any]]) -> bool:
    """A hybrid freeze pins the reply models of both stages."""
    return any(
        "replyModels" not in row or ("extractor" in snapshot and "extractorReplyModels" not in row)
        for row in rows
    )


def check_freeze(snapshot: Mapping[str, Any], split: str, freeze_path: Path) -> dict[str, Any]:
    """Refuse a run that the freeze forbids, and write nothing.

    The snapshot must equal the freeze that development saved, and a holdout without that freeze has
    no file to read. A development run without a freeze has nothing to compare.
    """
    if split == "development" and not freeze_path.exists():
        return dict(snapshot)
    frozen = json.loads(freeze_path.read_text(encoding="utf-8"))
    compared = {**snapshot, "recipes": [dict(row) for row in snapshot["recipes"]]}
    # Reply models become known only after development calls. Copy only a validated pin.
    if (
        "decisions" in snapshot
        and isinstance(frozen, dict)
        and isinstance(frozen.get("recipes"), list)
    ):
        for row, saved in zip(compared["recipes"], frozen["recipes"], strict=False):
            if isinstance(saved, dict):
                for field in ("replyModels", "extractorReplyModels"):
                    models = saved.get(field)
                    if (
                        field not in row
                        and isinstance(models, list)
                        and all(isinstance(value, str) for value in models)
                    ):
                        row[field] = models
    if canonical_json(frozen) != canonical_json(compared):
        raise ValueError(
            "Frozen model, settings, templates, requests or fixtures changed; "
            "do not tune on holdout"
        )
    if (
        split == "holdout"
        and "decisions" in snapshot
        and _missing_pins(snapshot, compared["recipes"])
    ):
        raise ValueError(
            "Frozen decision reply models are missing; complete development before holdout"
        )
    return compared


def freeze_snapshot(snapshot: Mapping[str, Any], split: str, freeze_path: Path) -> None:
    """Freeze before holdout: development saves a missing freeze, and each run checks it."""
    check_freeze(snapshot, split, freeze_path)
    if split == "development" and not freeze_path.exists():
        with freeze_path.open("x", encoding="utf-8") as stream:
            json.dump(snapshot, stream, ensure_ascii=False, indent=2, allow_nan=False)
            stream.write("\n")


def _changed(pinned: list[str] | None, observed: list[str], *, complete: bool) -> bool:
    """A pin is the list of models that answered: a complete run must match it exactly."""
    if pinned is None:
        return False
    return pinned != observed if complete else any(model not in pinned for model in observed)


async def calibrate_recipes(
    fixtures: Sequence[LoadedRecipe],
    model: Client,
    snapshot: Mapping[str, Any],
    run: Run,
    on_recipe: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Calibrate the snapshot's judges as `run` says, calling `on_recipe` per finished recipe."""
    _require_fixtures(fixtures)
    if snapshot.get("trials", 1) != trial_count(run.trials):
        raise ValueError("trials must match the frozen trial count")
    reports: list[dict[str, Any]] = []
    for item in fixtures:
        report = await calibrate_recipe(item["fixture"], model, snapshot["settings"], run)
        reports.append(report)
        if on_recipe is not None:
            on_recipe(report)
        row: Mapping[str, Any] = next(
            (row for row in snapshot["recipes"] if row["id"] == item["fixture"]["id"]), {}
        )

        changed_client = (
            None
            if "decisions" not in snapshot
            else "decision"
            if _changed(row.get("replyModels"), report["replyModels"], complete=report["complete"])
            else "extractor"
            if _changed(
                row.get("extractorReplyModels"),
                report.get("extractorReplyModels", []),
                complete=report["complete"],
            )
            else None
        )
        if changed_client is not None:
            incomplete = "" if report["complete"] else f"; {_INCOMPLETE}"
            raise ValueError(
                f"{item['fixture']['id']}: frozen {changed_client} reply models changed; "
                f"do not tune on holdout{incomplete}"
            )
    return {
        **snapshot,
        "recipes": [
            {
                **row,
                "replyModels": next(
                    report["replyModels"] for report in reports if report["id"] == row["id"]
                ),
                **(
                    {
                        "extractorReplyModels": next(
                            report["extractorReplyModels"]
                            for report in reports
                            if report["id"] == row["id"]
                        )
                    }
                    if "extractor" in snapshot
                    else {}
                ),
            }
            if "decisions" in snapshot
            else row
            for row in snapshot["recipes"]
        ],
        "split": run.mode,
        "complete": all(report["complete"] for report in reports),
        "reports": reports,
    }


# --- The command line ---------------------------------------------------------------------------

# What a failed run says when a recipe has an unscored case or an error.
_INCOMPLETE = (
    "Calibration is incomplete: require every case scored or, in hybrid mode, unassessed; "
    "at least one assessed case; zero errors; inspect the saved report"
)

TEXT_DECISIONS = "text-decisions:"
"""The id prefix of a decision client that asks a text model: its probabilities are 1 or 0."""
MAX_CONCURRENCY = 32
"""The most calls at the same time: more makes rate-limit errors likely, and a run needs none."""
USAGE = (
    "Usage: uv run --no-sync python examples/metric-recipes/calibrate.py "
    "MODEL_MODULE development|holdout FREEZE_JSON REPORT_JSON [OPTIONS]\n"
    "       uv run --no-sync python examples/metric-recipes/calibrate.py "
    "MODEL_MODULE pilot REPORT_JSON [OPTIONS]\n"
    f"Options: --fixtures DIR (can repeat), --concurrency N (1 to {MAX_CONCURRENCY}, default 1), "
    "--trials N (odd 1 to 9, default 1)"
)
_SPLIT_MODES: dict[str, Mode] = {"development": "development", "holdout": "holdout"}


@dataclass(frozen=True, slots=True)
class Arguments:
    module_path: str
    run: Run
    report_path: str
    fixtures: list[str]
    """The folders of fixtures. None means the shipped fixtures."""
    freeze_path: str | None = None
    """Where a development or holdout run keeps its freeze. The pilot has none."""


def _value_after(argv: Sequence[str], index: int) -> str:
    """The text after the option at `index`, or a refusal when there is none."""
    value = argv[index + 1] if index + 1 < len(argv) else None
    if value is None or value.startswith("--"):
        raise ValueError(f"{argv[index]} needs a value")
    return value


def _read_options(argv: Sequence[str]) -> tuple[list[str], list[str], str | None, str | None]:
    """The positional arguments, fixture folders, concurrency and trial-count text."""
    positional: list[str] = []
    fixtures: list[str] = []
    concurrency: str | None = None
    trials: str | None = None
    index = 0
    while index < len(argv):
        argument = argv[index]
        if not argument.startswith("--"):
            positional.append(argument)
        elif argument == "--fixtures":
            fixtures.append(_value_after(argv, index))
            index += 1
        elif argument == "--concurrency":
            value = _value_after(argv, index)
            if concurrency is not None:
                raise ValueError("--concurrency is given twice")
            concurrency = value
            index += 1
        elif argument == "--trials":
            value = _value_after(argv, index)
            if trials is not None:
                raise ValueError("--trials is given twice")
            trials = value
            index += 1
        else:
            raise ValueError(f"Unknown option {describe_value(argument)}")
        index += 1
    return positional, fixtures, concurrency, trials


def _concurrency_of(text: str | None) -> int:
    """The number of calls at the same time: a whole number from 1 to `MAX_CONCURRENCY`."""
    if text is None:
        return 1
    value = int(text) if re.fullmatch(r"[0-9]{1,3}", text) else 0
    if not 1 <= value <= MAX_CONCURRENCY:
        raise ValueError(
            f"--concurrency must be an integer from 1 to {MAX_CONCURRENCY}, "
            f"got {describe_value(text)}"
        )
    return value


def parse_arguments(argv: Sequence[str]) -> Arguments:
    """Read the arguments of the command, and refuse a bad one before it does anything."""
    positional, fixtures, concurrency, trials = _read_options(argv)
    for folder in fixtures:
        if not Path(folder).is_dir():
            raise ValueError(f"--fixtures must name a folder, got {describe_value(folder)}")
    count = trial_count(1 if trials is None else trials)
    if len(positional) >= 2:
        module_path, mode, *rest = positional
        if mode == "pilot" and len(rest) == 1:
            run = Run("pilot", _concurrency_of(concurrency), trials=count)
            return Arguments(module_path, run, rest[0], fixtures)
        if mode in _SPLIT_MODES and len(rest) == 2:
            freeze_path, report_path = rest
            # The report is reserved before the freeze is saved: one file for both spoils the run.
            if os.path.abspath(freeze_path) == os.path.abspath(report_path):
                raise ValueError(
                    "FREEZE_JSON and REPORT_JSON must name different files, "
                    f"got {describe_value(freeze_path)} and {describe_value(report_path)}"
                )
            run = Run(_SPLIT_MODES[mode], _concurrency_of(concurrency), trials=count)
            return Arguments(module_path, run, report_path, fixtures, freeze_path=freeze_path)
    raise ValueError(USAGE)


# --- The summary of a run -----------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class ClassRate:
    """The rate of a class: of the cases that a human gave it, the share that the judge did too."""

    name: str
    hits: int
    total: int
    rate: float | None
    """`None` when no human gave the class."""
    low: float
    high: float


@dataclass(frozen=True, slots=True)
class BalancedAccuracy:
    rate: float
    low: float
    high: float


def classes_of(recipe: Recipe) -> list[tuple[str, str]]:
    """The classes of a recipe as (name, key of `confusion`): `true` and `false`, or its labels."""
    if not recipe.labels:
        return [("TPR", "true"), ("TNR", "false")]
    return [(label, label) for label in recipe.labels]


def _balanced_accuracy(rows: Sequence[ClassRate]) -> BalancedAccuracy | None:
    """The mean of the rates, when at least two classes have one, with the joined intervals.

    The intervals join as Newcombe's hybrid-score method does for a difference ("The summary of a
    run" in spec/calibration.md). The sums run in class order, so both languages give the same bits.
    """
    rated = [(row.rate, row.low, row.high) for row in rows if row.rate is not None]
    count = len(rated)
    if count < 2:
        return None
    total = below = above = 0.0
    for rate, low, high in rated:
        total += rate
        below += (rate - low) * (rate - low)
        above += (high - rate) * (high - rate)
    mean = total / count
    return BalancedAccuracy(mean, mean - math.sqrt(below) / count, mean + math.sqrt(above) / count)


def class_rates(
    confusion: Mapping[str, Mapping[str, int]], classes: Sequence[tuple[str, str]]
) -> tuple[list[ClassRate], BalancedAccuracy | None]:
    """The rate of each class from `confusion[human][judge]`, and the balanced accuracy."""
    rows: list[ClassRate] = []
    for name, key in classes:
        row = confusion.get(key, {})
        hits = row.get(key, 0)
        total = sum(row.values())
        interval = wilson(hits, total)
        rate = hits / total if total else None
        rows.append(ClassRate(name, hits, total, rate, interval.low, interval.high))
    return rows, _balanced_accuracy(rows)


def _fixed(value: float | None, digits: int = 3) -> str:
    """A number with `digits` decimals, rounded half up on its exact value: `n/a` for none.

    `format(0.3125, ".3f")` rounds half to even and gives `0.312`; JavaScript `toFixed(3)` gives
    `0.313`, so this uses `Decimal`.
    """
    if value is None or math.isnan(value):
        return "n/a"
    exact = Decimal(value or 0.0)  # `or` turns -0.0 into 0.0, as `toFixed` does.
    return str(exact.quantize(Decimal(1).scaleb(-digits), rounding=ROUND_HALF_UP))


def _span(low: float, high: float) -> str:
    return f"{_fixed(low)} to {_fixed(high)}"


def _unassessed_lines(report: Mapping[str, Any]) -> list[str]:
    """The lines of a hybrid report about the cases whose extraction check failed."""
    unassessed = report.get("unassessed")
    if unassessed is None:
        return []
    interval = unassessed["interval"]
    lines = [
        f"{report['id']}: unassessed {unassessed['count']}/{unassessed['selected']} "
        f"({_span(interval['low'], interval['high'])})"
    ]
    if unassessed["count"] > 0:
        lines.append(f"{report['id']}: unassessed cases: {', '.join(unassessed['caseIds'])}")
    if 2 * report["n"] < unassessed["selected"]:
        lines.append(
            f"{report['id']}: warning: only {report['n']} of {unassessed['selected']} cases were "
            "assessed; the agreement covers few cases"
        )
    return lines


def summary_lines(report: Mapping[str, Any]) -> list[str]:
    """The three lines that a command prints for a recipe: the agreement, the rates, the usage."""
    recipe_id = report["id"]
    count = report["n"]
    errors = len(report["errors"])
    if count == 0:
        verdicts = f"n 0, errors {errors}, agreement n/a, kappa n/a"
    else:
        interval = report["agreementInterval"]
        verdicts = (
            f"n {count}, errors {errors}, agreement {_fixed(report['agreement'])} "
            f"({_span(interval['low'], interval['high'])}), kappa {_fixed(report['kappa'])}"
        )
    rows, balanced = class_rates(report["confusion"], classes_of(recipe_of(recipe_id)))
    rates = [
        f"{row.name} n/a (0/0)"
        if row.rate is None
        else f"{row.name} {_fixed(row.rate)} ({_span(row.low, row.high)}; {row.hits}/{row.total})"
        for row in rows
    ]
    rates.append(
        "balanced accuracy n/a"
        if balanced is None
        else f"balanced accuracy {_fixed(balanced.rate)} ({_span(balanced.low, balanced.high)})"
    )
    usage = report["usage"]
    reasoning = "n/a" if usage.get("reasoningTokens") is None else usage["reasoningTokens"]
    cost = "n/a" if usage.get("cost") is None else f"${_fixed(usage['cost'], 4)}"
    return [
        f"{recipe_id}: {verdicts}",
        f"{recipe_id}: {', '.join(rates)}",
        f"{recipe_id}: tokens in {usage['inputTokens']}, out {usage['outputTokens']}, "
        f"reasoning {reasoning}, cost {cost}",
        *_unassessed_lines(report),
        *(
            [
                f"{recipe_id}: trials {report['trials']}, "
                f"unanimous {_fixed(report['trialAgreement']['rate'])} "
                f"({report['trialAgreement']['unanimous']}/{report['trialAgreement']['n']})"
            ]
            if "trialAgreement" in report
            else []
        ),
    ]


def _print_summary(
    completed: Sequence[Mapping[str, Any]],
    report_name: str,
    snapshot: Mapping[str, Any],
    *,
    smoke: bool,
) -> None:
    """What a complete run prints: the summary of each recipe, the order flips, the report path."""
    for done in completed:
        for line in summary_lines(done):
            print(line)
    # Where the two orders of the pairwise judge disagreed, its tie is position bias.
    for done in completed:
        if recipe_of(done["id"]).calls > 1:
            flips = done["orderFlips"]
            ids = f": {', '.join(flips)}" if flips else ""
            print(f"{done['id']}: {len(flips)} order flips{ids}")
    if "extractor" in snapshot and snapshot["decisions"].startswith(TEXT_DECISIONS):
        print(
            f"Hybrid wiring: extractor {snapshot['extractor']}, decisions {snapshot['decisions']}. "
            "A text-model decision step gives probabilities of 1 or 0; "
            "it is not a probability-calibrated decision model."
        )
    note = " This is smoke calibration, not accuracy validation." if smoke else ""
    print(f"Saved {report_name}. Inspect every disagreement.{note}")


def _fixtures_of(args: Arguments) -> list[LoadedRecipe]:
    """The fixtures that the command reads: those of the folders, or the shipped ones.

    The pilot keeps its three recipes.
    """
    loaded = read_fixture_folders(args.fixtures) if args.fixtures else read_fixtures()
    return pilot_fixtures(loaded) if args.run.mode == "pilot" else loaded


def _exports(supplied: ModuleType) -> tuple[Client, dict[str, Any]]:
    """The client and the settings that the supplied module exports, or a refusal."""
    has_model = hasattr(supplied, "model")
    has_decisions = hasattr(supplied, "decisions")
    if has_model == has_decisions:
        found = "both" if has_model else "neither"
        raise TypeError(
            f"The supplied module must export exactly one of model or decisions; got {found}"
        )
    hybrid = hasattr(supplied, "extractor")
    if hybrid and has_model:
        raise TypeError(
            "The supplied module exports extractor with model; "
            "hybrid mode needs extractor and decisions"
        )
    if not hasattr(supplied, "settings"):
        raise TypeError("The supplied module must export settings")
    settings = settings_from(supplied.settings)
    if hybrid:
        return HybridOptions(extractor=supplied.extractor, decisions=supplied.decisions), settings
    return (supplied.model if has_model else supplied.decisions), settings


async def main() -> None:
    args = parse_arguments(sys.argv[1:])
    run = args.run
    report_path = Path(args.report_path)
    # A person selects this module at run time; a static import cannot name their client.
    module_spec = importlib.util.spec_from_file_location("supplied_metric_model", args.module_path)
    if module_spec is None or module_spec.loader is None:
        raise ValueError(f"Cannot load the supplied model module: {args.module_path!r}")
    supplied = importlib.util.module_from_spec(module_spec)
    sys.modules[module_spec.name] = supplied
    module_spec.loader.exec_module(supplied)
    model, settings = _exports(supplied)
    # Whatever can refuse the run without a model call comes before the report exists: a refused run
    # leaves no file, so its report path stays free.
    fixtures = _fixtures_of(args)
    smoke = not any(item["fixture"].get("real") is True for item in fixtures)
    snapshot = await snapshot_of(fixtures, model, settings, run.trials)
    # The pilot reads and writes no freeze.
    freeze_path = (
        Path(args.freeze_path) if args.freeze_path is not None and run.mode != "pilot" else None
    )
    if freeze_path is not None:
        snapshot = check_freeze(snapshot, run.mode, freeze_path)
    # Windows exclusive create can follow a dangling symlink; refuse that entry first.
    if report_path.is_symlink():
        raise FileExistsError(
            f"report_path must not already exist, got {describe_value(args.report_path)}"
        )
    completed: list[dict[str, Any]] = []
    with report_path.open("x", encoding="utf-8") as stream:
        failure: BaseException | None = None
        try:
            if freeze_path is not None:
                freeze_snapshot(snapshot, run.mode, freeze_path)
            report = await calibrate_recipes(fixtures, model, snapshot, run, completed.append)
            if not report["complete"]:
                raise ValueError(_INCOMPLETE)
            if freeze_path is not None and run.mode == "development" and "decisions" in snapshot:
                check_freeze(snapshot, "development", freeze_path)
                freeze_path.write_text(
                    json.dumps(
                        {**snapshot, "recipes": report["recipes"]},
                        ensure_ascii=False,
                        indent=2,
                        allow_nan=False,
                    )
                    + "\n",
                    encoding="utf-8",
                )
            text = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False)
        except BaseException as error:
            failure = error
            record = {
                **snapshot,
                "split": run.mode,
                "error": f"Error: {error_message(error)}",
                "completed": completed,
            }
            text = json.dumps(record, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write(text + "\n")
        stream.flush()
        if failure is not None:
            raise RuntimeError("Calibration failed; inspect the saved failure record") from failure
    _print_summary(completed, args.report_path, snapshot, smoke=smoke)


if __name__ == "__main__":
    asyncio.run(main())
