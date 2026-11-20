"""Helpers of the tests: the shared fixtures of `spec/`, a fake model and the mutation table."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from recipes import Recipe, recipe_of

from trialkit.core import TokenUsage
from trialkit.judge import ModelClient, ModelReply, ModelRequest, from_function

SPEC = Path(__file__).resolve().parents[3] / "spec/fixtures"


def read_spec(name: str) -> Any:
    return json.loads((SPEC / name).read_text(encoding="utf-8"))


# Values that are no object, as the input of a case. Every recipe refuses each of them.
NON_OBJECTS: list[object] = [None, ["not", "an", "object"], "text", 7]


@dataclass
class FakeModel:
    """A model that records every request and answers with what `reply` returns. No network."""

    model: ModelClient
    requests: list[ModelRequest]


def fake_model(reply: Callable[[ModelRequest], ModelReply]) -> FakeModel:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return reply(request)

    return FakeModel(from_function("fake:judge", generate), requests)


def reply_for(*, label: bool | str) -> ModelReply:
    """The reply of a judge that agrees with the human label: a pass flag or a class label."""
    verdict: dict[str, Any] = (
        {"reason": "Recorded evidence.", "label": label}
        if isinstance(label, str)
        else {"reason": "Recorded evidence.", "pass": label}
    )
    return ModelReply(
        text="",
        model="fake-model-1",
        json=verdict,
        usage=TokenUsage(input_tokens=3, output_tokens=2, cost=0.25),
    )


# The replies of the pairwise judge that give each side: the baseline is response A first.
_SIDE_REPLIES: Mapping[str, tuple[str, str]] = {
    "candidate": ("B", "A"),
    "baseline": ("A", "B"),
    "tie": ("tie", "tie"),
}


def replies_for(recipe: Recipe, *, label: bool | str) -> list[ModelReply]:
    """The replies, in call order, of a judge of `recipe` that agrees with the human label."""
    if recipe.calls == 1:
        return [reply_for(label=label)]
    sides = _SIDE_REPLIES.get(str(label))
    if sides is None:
        raise ValueError(f"no replies for the side {label!r}")
    return [reply_for(label=side) for side in sides]


def label_digest(fixture: Mapping[str, Any]) -> str:
    """The labels of a fixture as `spec/fixtures/metric-recipes/expected.json` writes them."""
    labels = recipe_of(fixture["id"]).labels
    return "".join(
        str(labels.index(row["label"]))
        if isinstance(row["label"], str)
        else ("T" if row["label"] else "F")
        for row in fixture["cases"]
    )


# --- The mutation table --------------------------------------------------------------------------

MUTATION_ROWS: list[dict[str, Any]] = read_spec("metric-recipes/mutations.json")["rows"]


def mutate(fixture: Mapping[str, Any], row: Mapping[str, Any]) -> dict[str, Any]:
    """A copy of the fixture with the edits of the row applied to the case that the row selects."""
    copy = deepcopy(dict(fixture))
    cases = [item for item in copy["cases"] if item["split"] == row.get("split", "development")]
    item = cases[row.get("index", 0)]
    for edit in row["edits"]:
        _apply_edit(item, edit)
    return copy


def _matches(element: object, selector: Mapping[str, str], item: Mapping[str, Any]) -> bool:
    if not isinstance(element, dict):
        return False
    target = item["evalCase"]["input"].get("targetTurnId")
    return all(
        element.get(field) == (target if value == "@target" else value)
        for field, value in selector.items()
    )


def _step(node: object, key: Any, item: Mapping[str, Any]) -> object:
    if isinstance(key, str):
        return node.get(key) if isinstance(node, dict) else None
    if not isinstance(node, list):
        return None
    if isinstance(key, int):
        return node[key] if -len(node) <= key < len(node) else None
    return next((element for element in node if _matches(element, key, item)), None)


def _index_in(array: list[Any], key: Any, item: Mapping[str, Any]) -> int:
    if isinstance(key, int):
        return key if key >= 0 else len(array) + key
    return next((i for i, element in enumerate(array) if _matches(element, key, item)), -1)


def _expand(value: object) -> object:
    """`{ repeat, times }` anywhere in a value becomes the repeated text."""
    if isinstance(value, list):
        return [_expand(member) for member in value]
    if not isinstance(value, dict):
        return value
    if set(value) == {"repeat", "times"}:
        return value["repeat"] * value["times"]
    return {key: _expand(member) for key, member in value.items()}


def _apply_edit(item: dict[str, Any], edit: Mapping[str, Any]) -> None:
    path = edit["path"]
    last = path[-1]
    parent: object = item
    for key in path[:-1]:
        parent = _step(parent, key, item)
    if edit.get("delete"):
        _delete(parent, last, item)
    elif isinstance(parent, list):
        _edit_element(parent, last, edit, item)
    elif isinstance(parent, dict) and isinstance(last, str):
        _edit_member(parent, last, edit)
    else:
        raise ValueError(f"no place for {path!r}")


def _delete(parent: object, key: Any, item: Mapping[str, Any]) -> None:
    if isinstance(parent, dict) and isinstance(key, str):
        parent.pop(key, None)
    elif isinstance(parent, list):
        index = _index_in(parent, key, item)
        if index >= 0:
            del parent[index]


def _edit_element(
    array: list[Any], key: Any, edit: Mapping[str, Any], item: Mapping[str, Any]
) -> None:
    index = _index_in(array, key, item)
    if index < 0:
        raise ValueError(f"no element for {key!r}")
    if edit.get("duplicate"):
        array.append(deepcopy(array[index]))
    else:
        array[index] = _expand(edit["set"])


def _edit_member(obj: dict[str, Any], key: str, edit: Mapping[str, Any]) -> None:
    if "append" in edit:
        obj[key].append(_expand(edit["append"]))
    else:
        obj[key] = _expand(edit["set"])


# --- Real fixtures of invented text --------------------------------------------------------------

# The provenance that each case of a real fixture carries.
PROVENANCE = {
    "dataset": "example-set",
    "revision": "0123456789abcdef0123456789abcdef01234567",
    "license": "MIT",
    "attribution": "Example Authors, MIT license",
    "mapping": "example-mapping@1",
}


def real_fixture(
    recipe_id: str,
    per_split: int = 30,
    label_at: Callable[[int], bool | str] | None = None,
) -> dict[str, Any]:
    """A real fixture of invented text, for a recipe that reads a question, passages and an answer.

    Two splits of the same size, each case in a group of its own, and labels in turn unless
    `label_at` gives the label of the case at an index of a split.
    """
    recipe = recipe_of(recipe_id)
    labels: list[bool | str] = list(recipe.labels) if recipe.labels else [True, False]
    cases = [
        {
            "evalCase": {
                "id": f"{recipe_id}-{split}-{index}",
                "input": {"question": f"Question {split} {index}?"},
                "metadata": {**PROVENANCE, "group": f"source-{split}-{index}"},
            },
            "output": {
                "answer": f"Answer {index}.",
                "retrievedContexts": [f"Passage {split} {index}."],
            },
            "label": label_at(index) if label_at else labels[index % len(labels)],
            "rationale": "Invented for a test.",
            "split": split,
        }
        for split in ("development", "holdout")
        for index in range(per_split)
    ]
    return {
        "id": recipe_id,
        "rubric": "Judge the answer against the sources.",
        "real": True,
        "cases": cases,
    }
