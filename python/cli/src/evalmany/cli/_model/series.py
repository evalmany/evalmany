"""Series: the runs of one eval that have the same values of the `by` names."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Generic, TypeVar

from evalmany.cli._model.config import CONFIG, config_path, config_value
from evalmany.cli._model.value import Value, field_value, hash_value, label_value
from evalmany.cli._util import SEPARATOR, label

_T = TypeVar("_T")


@dataclass(frozen=True, slots=True)
class SeriesGroup(Generic[_T]):
    """The items (runs) of one series, and what the reports show for its values."""

    # The values of the `by` names, in order, as the reports show them.
    key: list[str]
    # True when no run of the series has a value for any `by` name.
    unlabeled: bool
    items: list[_T]


def group_series(
    items: Sequence[_T], run_of: Callable[[_T], Mapping[str, Any]], by: Sequence[str]
) -> list[SeriesGroup[_T]]:
    """Groups the runs of one eval into series. Two runs are in one series when, for each name in
    `by`, they have the same value.

    A label is the same by its exact text, `config` by the whole `configHash`, and `config.<path>`
    by the canonical JSON of the field. So the number `1`, the string `"1"`, `null`, the string
    `"null"`, the empty string and a missing value are six series, and two configs with equal short
    hashes are two series.

    The key shows a label as it is, a field as `field_text` shows it, `config` as its short hash,
    and a missing value as `-`. When two series of the eval would show the same name, every series
    of the eval shows each string that reads like another kind of value in JSON quotes (`"null"`,
    `"-"`), and each hash in full, so that the names tell the series apart.
    """
    groups: dict[tuple[str | None, ...], tuple[list[Value], list[_T]]] = {}
    for item in items:
        values = [_series_value(run_of(item), name) for name in by]
        identity = tuple(value.id for value in values)
        group = groups.get(identity)
        if group is None:
            groups[identity] = (values, [item])
        else:
            group[1].append(item)
    series = list(groups.values())
    names = [SEPARATOR.join(value.text for value in values) for values, _ in series]
    clash = len(set(names)) < len(names)
    return [
        SeriesGroup(
            key=[value.exact if clash else value.text for value in values],
            unlabeled=all(value.id is None for value in values),
            items=grouped,
        )
        for values, grouped in series
    ]


def _series_value(run: Mapping[str, Any], name: str) -> Value:
    if name == CONFIG:
        return hash_value(run.get("configHash"))
    path = config_path(name)
    if path is None:
        return label_value(label(run["labels"], name))
    return field_value(config_value(run.get("config"), path))
