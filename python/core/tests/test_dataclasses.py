"""The value objects of `evalmany.core` are frozen and have no `__dict__`.

`README.md` says it in its section on definitions. A result, a definition or an option cannot change
after core made it, and it takes no memory for a dict of its own. The tests look at every dataclass
in the modules of core, so that a new one gets the same flags without a test of its own.
"""

from __future__ import annotations

import dataclasses
import importlib
import inspect
import pkgutil

import pytest

import evalmany.core

# The dataclasses that change on purpose, each with the reason. Every one is private.
MUTABLE = {
    "_events._Delivery": "the last task that delivers an event to a reporter",
    "_cases._CsvState": "the field and row that the streaming CSV reader is building",
    "_junit._Run": "the events of a run, while the JUnit reporter collects them",
    "_read._Collected": "the events of a run, while the reader collects them",
    "_run._CaseState": "the trials of a case, while the case runs",
    "_testform.BodyProgram": "the first input hash and trial number of a case as its trials run",
    "_testform._ScoreCall": "the terminal outcome of a pending scorer task",
    "adapter._ScheduledCase": "a scheduled case's failure and whether its test reported it",
    "stats._PassRateCounts": "the private case and trial counters while rates are tallied",
}


def core_dataclasses() -> dict[str, type]:
    """Every dataclass that a module of `evalmany.core` defines, by `module.Name`."""
    found: dict[str, type] = {}
    for info in pkgutil.iter_modules(evalmany.core.__path__):
        module = importlib.import_module(f"evalmany.core.{info.name}")
        for name, cls in inspect.getmembers(module, inspect.isclass):
            if cls.__module__ == module.__name__ and dataclasses.is_dataclass(cls):
                found[f"{info.name}.{name}"] = cls
    return found


CLASSES = core_dataclasses()


def test_finds_the_dataclasses_of_core() -> None:
    # An empty list would pass every test below.
    assert len(CLASSES) >= 30
    assert {"_results.TrialResult", "_definitions.EvalCase", "_testform.CaseMarks"} <= set(CLASSES)
    assert set(MUTABLE) <= set(CLASSES)


@pytest.mark.parametrize("name", list(CLASSES))
def test_a_dataclass_has_no_dict(name: str) -> None:
    # `object.__new__` makes the object without its fields: the check needs none.
    assert not hasattr(object.__new__(CLASSES[name]), "__dict__")


@pytest.mark.parametrize("name", [name for name in CLASSES if name not in MUTABLE])
def test_a_value_object_cannot_be_assigned_to(name: str) -> None:
    value: object = object.__new__(CLASSES[name])
    field = dataclasses.fields(CLASSES[name])[0].name

    with pytest.raises(dataclasses.FrozenInstanceError):
        setattr(value, field, 1)


@pytest.mark.parametrize("name", list(MUTABLE))
def test_a_dataclass_that_may_change_is_not_frozen(name: str) -> None:
    # A class that became frozen no longer belongs in `MUTABLE`.
    assert CLASSES[name].__dataclass_params__.frozen is False  # type: ignore[attr-defined]
