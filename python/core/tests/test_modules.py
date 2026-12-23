"""The public modules of `trialkit.core` list what they export; the other modules are private."""

from __future__ import annotations

import importlib
import pkgutil
from pathlib import Path

import pytest

import trialkit.core
from trialkit.core import internal
from trialkit.core._jsontext import nests_too_deep

ROOT = Path(__file__).resolve().parents[3]
PUBLIC = ["adapter", "internal", "otel", "stats", "testing", "util"]


def test_the_public_modules_are_the_documented_ones() -> None:
    names = sorted(
        info.name for info in pkgutil.iter_modules(trialkit.core.__path__) if info.name[0] != "_"
    )

    assert names == PUBLIC


@pytest.mark.parametrize("name", ["", *PUBLIC])
def test_a_public_module_lists_what_it_exports(name: str) -> None:
    module = importlib.import_module(f"trialkit.core.{name}" if name else "trialkit.core")

    exported = module.__all__
    assert exported
    assert len(exported) == len(set(exported))
    assert all(hasattr(module, item) for item in exported)


def test_internal_distinguishes_a_branded_mistake_from_an_ordinary_type_error() -> None:
    from trialkit.core.adapter import misuse

    error = TypeError("invalid option")
    assert not internal.is_misuse(error)
    assert internal.is_misuse(misuse(error))
    assert "is_misuse" in internal.__all__


def test_internal_exports_the_json_text_depth_scanner() -> None:
    assert "nests_too_deep" in internal.__all__
    assert internal.nests_too_deep is nests_too_deep


def test_internal_exports_the_well_formed_check() -> None:
    assert "is_well_formed" in internal.__all__
    assert internal.is_well_formed("héllo 😀")
    assert not internal.is_well_formed("\ud83d")
    # Python holds the two escapes that make an emoji in JavaScript as two lone surrogates.
    assert not internal.is_well_formed("\ud83d\ude00")
    assert internal.is_well_formed("")


def test_sibling_packages_import_only_public_modules_of_core() -> None:
    offenders = [
        str(file.relative_to(ROOT))
        for package in (
            "cases",
            "judge",
            "pytest",
            "redteam",
            "report-mlflow",
            "report-otel",
            "scorers",
        )
        for file in (ROOT / "python" / package / "src").rglob("*.py")
        if "trialkit.core._" in file.read_text("utf-8")
    ]

    assert offenders == []
