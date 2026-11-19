"""The records of the plugin cannot change, and they have no `__dict__`.

pytest imports a test module once, and a session can run it again in the same process. So a
`Declaration` that took a run would give the second session the results of the first, and the task
would not run again (the pitfall that `test_a_second_session_in_one_process_runs_the_eval_again`
checks). The other records follow the same rule. The tests look at every dataclass in the modules of
the plugin, so a new one gets the rule without a test of its own.
"""

from __future__ import annotations

import dataclasses
import inspect

import pytest

from pytest_trialkit import _form as form
from pytest_trialkit import _runs as runs

# The records that compare by identity: two records with equal fields are two records. A
# `Declaration` is the key of its run, and it is the only one whose equality changes behavior.
IDENTITY = {"_runs.Declaration", "_runs.Binding", "_form.EvalDeclaration", "_form.Case"}


def plugin_dataclasses() -> dict[str, type]:
    """Every dataclass that `pytest_trialkit._runs` or `pytest_trialkit._form` defines, by name."""
    found: dict[str, type] = {}
    for module in (runs, form):
        short = module.__name__.rpartition(".")[2]
        for name, cls in inspect.getmembers(module, inspect.isclass):
            if cls.__module__ == module.__name__ and dataclasses.is_dataclass(cls):
                found[f"{short}.{name}"] = cls
    return found


CLASSES = plugin_dataclasses()


def test_finds_the_records_of_the_plugin() -> None:
    # An empty list would pass every test below.
    assert set(CLASSES) >= IDENTITY
    assert {"_runs._Ended", "_runs._Raised"} <= set(CLASSES)


@pytest.mark.parametrize("name", list(CLASSES))
def test_a_record_cannot_be_assigned_to(name: str) -> None:
    # `object.__new__` makes the object without its fields: the check needs none.
    value: object = object.__new__(CLASSES[name])
    field = dataclasses.fields(CLASSES[name])[0].name

    with pytest.raises(dataclasses.FrozenInstanceError):
        setattr(value, field, 1)


@pytest.mark.parametrize("name", list(CLASSES))
def test_a_record_has_no_dict(name: str) -> None:
    assert not hasattr(object.__new__(CLASSES[name]), "__dict__")


@pytest.mark.parametrize("name", sorted(IDENTITY))
def test_a_record_that_compares_by_identity_is_not_equal_to_another_one(name: str) -> None:
    first: object = object.__new__(CLASSES[name])
    second: object = object.__new__(CLASSES[name])

    # A class that compared its fields would raise here, because these two have none.
    assert first != second
