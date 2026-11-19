"""A person supplies a model module and explicitly runs calibration. Never run this in CI."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import math
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict
from pathlib import Path
from typing import Any

from recipes import LoadedRecipe, calibrate_recipe, check_fixture, read_fixtures, recipe_of

from trialkit.core.util import (
    canonical_json,
    describe_value,
    error_message,
    is_plain_object,
    sha256_hex,
)
from trialkit.judge import ModelClient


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


async def snapshot_of(
    fixtures: Sequence[LoadedRecipe], model: ModelClient, settings: Mapping[str, Any]
) -> dict[str, Any]:
    """Check every fixture, then hash the requests that the judges would send."""
    _require_fixtures(fixtures)
    canonical_json(settings)  # Programmatic callers also pass JSON settings.
    recipes = []
    for item in fixtures:
        fixture = item["fixture"]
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
            }
        )
    return {"model": model.id, "settings": dict(settings), "recipes": recipes}


def freeze_snapshot(snapshot: Mapping[str, Any], split: str, freeze_path: Path) -> None:
    """Freeze before holdout: the snapshot must equal the one that development saved."""
    if split == "development" and not freeze_path.exists():
        with freeze_path.open("x", encoding="utf-8") as stream:
            json.dump(snapshot, stream, ensure_ascii=False, indent=2, allow_nan=False)
            stream.write("\n")
    frozen = json.loads(freeze_path.read_text(encoding="utf-8"))
    if canonical_json(frozen) != canonical_json(snapshot):
        raise ValueError(
            "Frozen model, settings, templates, requests or fixtures changed; "
            "do not tune on holdout"
        )


async def calibrate_recipes(
    fixtures: Sequence[LoadedRecipe],
    model: ModelClient,
    snapshot: Mapping[str, Any],
    split: str,
    on_recipe: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Calibrate the snapshot's judges on one split, calling `on_recipe` as each recipe finishes."""
    _require_fixtures(fixtures)
    reports: list[dict[str, Any]] = []
    for item in fixtures:
        report = await calibrate_recipe(item["fixture"], model, snapshot["settings"], split)
        reports.append(report)
        if on_recipe is not None:
            on_recipe(report)
    return {
        **snapshot,
        "split": split,
        "complete": all(report["complete"] for report in reports),
        "reports": reports,
    }


async def main() -> None:
    if len(sys.argv) != 5 or sys.argv[2] not in ("development", "holdout"):
        raise ValueError(
            "Usage: uv run --no-sync python examples/metric-recipes/calibrate.py "
            "MODEL_MODULE development|holdout FREEZE_JSON REPORT_JSON"
        )
    module_path, split, freeze_name, report_name = sys.argv[1:]
    report_path = Path(report_name)
    # A person selects this module at run time; a static import cannot name their client.
    module_spec = importlib.util.spec_from_file_location("supplied_metric_model", module_path)
    if module_spec is None or module_spec.loader is None:
        raise ValueError(f"Cannot load the supplied model module: {module_path!r}")
    supplied = importlib.util.module_from_spec(module_spec)
    sys.modules[module_spec.name] = supplied
    module_spec.loader.exec_module(supplied)
    settings = settings_from(supplied.settings)
    model: ModelClient = supplied.model
    # Windows exclusive create can follow a dangling symlink; refuse that entry first.
    if report_path.is_symlink():
        raise FileExistsError(
            f"report_path must not already exist, got {describe_value(report_name)}"
        )
    completed: list[dict[str, Any]] = []
    with report_path.open("x", encoding="utf-8") as stream:
        failure: BaseException | None = None
        snapshot: dict[str, Any] = {}
        try:
            fixtures = read_fixtures()
            snapshot = await snapshot_of(fixtures, model, settings)
            freeze_snapshot(snapshot, split, Path(freeze_name))
            report = await calibrate_recipes(fixtures, model, snapshot, split, completed.append)
            if not report["complete"]:
                raise ValueError(
                    "Calibration is incomplete: require full n and zero errors; "
                    "inspect the saved report"
                )
            text = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False)
        except BaseException as error:
            failure = error
            record = {
                **snapshot,
                "split": split,
                "error": f"Error: {error_message(error)}",
                "completed": completed,
            }
            text = json.dumps(record, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write(text + "\n")
        stream.flush()
        if failure is not None:
            raise RuntimeError("Calibration failed; inspect the saved failure record") from failure
    # Where the two orders of the pairwise judge disagreed, its tie is position bias.
    for done in completed:
        if recipe_of(done["id"]).calls > 1:
            flips = done["orderFlips"]
            ids = f": {', '.join(flips)}" if flips else ""
            print(f"{done['id']}: {len(flips)} order flips{ids}")
    print(
        f"Saved {report_name}. Inspect every disagreement. "
        "This is smoke calibration, not accuracy validation."
    )


if __name__ == "__main__":
    asyncio.run(main())
