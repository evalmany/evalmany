"""Helpers of the tests: the shared fixtures of `spec/`, a fake model and the mutation table."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from trialkit.judge import ModelClient, ModelReply, ModelRequest, from_function

SPEC = Path(__file__).resolve().parents[3] / "spec/fixtures"


def read_spec(name: str) -> Any:
    return json.loads((SPEC / name).read_text(encoding="utf-8"))


@dataclass
class FakeModel:
    """A model that records every request and answers with what `reply` returns. No network."""

    model: ModelClient
    requests: list[ModelRequest]

    def system_prompt(self) -> str:
        return self.requests[0].messages[0].content

    def user_prompt(self) -> str:
        return self.requests[0].messages[1].content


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
        usage={"input_tokens": 3, "output_tokens": 2, "cost": 0.25},
    )


def label_digest(fixture: Mapping[str, Any]) -> str:
    """The labels of a fixture as `spec/fixtures/metric-recipes/expected.json` writes them."""
    return "".join(_letter(row["label"]) for row in fixture["cases"])


def _letter(label: object) -> str:
    if isinstance(label, str):
        return label[:1].upper()
    return "T" if label else "F"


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
