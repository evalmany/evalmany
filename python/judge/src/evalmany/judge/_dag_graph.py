"""Decision graph types, creation checks and immutable execution snapshots."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal, NotRequired, TypedDict, cast

from evalmany.core import Scorer
from evalmany.core.internal import utf16_order
from evalmany.core.util import describe_value, trim_text

from ._templates import check_label
from ._text import check_well_formed


class DagTaskNode(TypedDict):
    """One model task; its text is available to subsequent nodes on the selected path."""

    id: str
    kind: Literal["task"]
    question: str
    next: str


class DagJudgmentNode(TypedDict):
    """A binary question or a closed, ordered label question, with an edge per answer."""

    id: str
    kind: Literal["judgment"]
    question: str
    edges: Mapping[str, str]
    labels: NotRequired[Sequence[str]]


class DagVerdictNode(TypedDict):
    """A terminal score or scorer. Exactly one of score and scorer is required."""

    id: str
    kind: Literal["verdict"]
    score: NotRequired[float]
    scorer: NotRequired[Scorer[Any, Any, Any]]


DagNode = DagTaskNode | DagJudgmentNode | DagVerdictNode


@dataclass(frozen=True, slots=True)
class CheckedGraph:
    nodes: Mapping[str, Mapping[str, Any]]
    root: str
    description: list[dict[str, Any]]


def graph_text(option: str, value: object) -> str:
    if not isinstance(value, str) or not trim_text(value):
        raise TypeError(
            f"dag_judge: {option} must be a nonblank string, got {describe_value(value)}"
        )
    check_well_formed(f"dag_judge: {option}", value)
    return value


def unit_option(option: str, value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float) or not 0 <= value <= 1:
        raise ValueError(f"dag_judge: {option} must be from 0 to 1, got {describe_value(value)}")
    return float(value)


def only_keys(where: str, value: Mapping[str, Any], keys: Sequence[str]) -> None:
    for key in value:
        if key not in keys:
            raise TypeError(f"{where}: {describe_value(key)} is not an option")


def _judgment(node: Mapping[str, Any]) -> dict[str, Any]:
    labels = node.get("labels")
    if "labels" in node:
        if not isinstance(labels, list | tuple) or len(labels) < 2:
            raise TypeError("dag_judge: labels must contain at least two distinct strings")
        for label in labels:
            graph_text("labels item", label)
            check_label("dag_judge: labels", label)
        if len(set(labels)) != len(labels):
            raise TypeError("dag_judge: labels must contain at least two distinct strings")
    answers = labels if labels is not None else ["true", "false"]
    edges = node.get("edges")
    if (
        not isinstance(edges, Mapping)
        or len(edges) != len(answers)
        or any(label not in edges for label in answers)
    ):
        raise TypeError(
            f"dag_judge: edges must map every answer exactly once, got {describe_value(edges)}"
        )
    for target in edges.values():
        graph_text("edge target", target)
    return {
        "id": node["id"],
        "kind": "judgment",
        "question": node["question"],
        **({"labels": list(labels)} if labels is not None else {}),
        "edges": dict(edges),
    }


def _verdict(node: Mapping[str, Any]) -> dict[str, Any]:
    value, delegate = node.get("score"), node.get("scorer")
    if ("score" in node) == ("scorer" in node):
        raise TypeError("dag_judge: verdict needs exactly one of score or scorer")
    if "score" in node:
        return {"id": node["id"], "kind": "verdict", "score": unit_option("node.score", value)}
    name = graph_text("scorer.name", getattr(delegate, "name", None))
    version = graph_text("scorer.version", getattr(delegate, "version", None))
    score = getattr(delegate, "score", None)
    if not callable(score):
        raise TypeError(
            f"dag_judge: scorer.score must be a function, got {describe_value(delegate)}"
        )
    return {
        "id": node["id"],
        "kind": "verdict",
        "scorer": {"name": name, "version": version, "score": score},
    }


def _snapshot(node: object) -> dict[str, Any]:
    if not isinstance(node, Mapping):
        raise TypeError(f"dag_judge: node must be an object, got {describe_value(node)}")
    kind = node.get("kind")
    keys = {
        "task": ("id", "kind", "question", "next"),
        "judgment": ("id", "kind", "question", "labels", "edges"),
        "verdict": ("id", "kind", "score", "scorer"),
    }
    if not isinstance(kind, str) or kind not in keys:
        raise TypeError(
            f"dag_judge: kind must be task, judgment or verdict, got {describe_value(kind)}"
        )
    only_keys("dag_judge: node", node, keys[kind])
    graph_text("node.id", node.get("id"))
    if kind != "verdict":
        graph_text("node.question", node.get("question"))
    if kind == "task":
        return {
            "id": node["id"],
            "kind": kind,
            "question": node["question"],
            "next": graph_text("node.next", node.get("next")),
        }
    return _judgment(node) if kind == "judgment" else _verdict(node)


def _children(node: Mapping[str, Any]) -> Sequence[str]:
    if node["kind"] == "task":
        return [node["next"]]
    return list(node["edges"].values()) if node["kind"] == "judgment" else []


def _walk(nodes: Mapping[str, Mapping[str, Any]], indegree: dict[str, int], root: str) -> None:
    pending = [root]
    depths = {root: 1}
    for node_id in pending:
        depth = depths[node_id]
        if depth > 32:
            raise TypeError(f"dag_judge: graph depth must be at most 32, got {depth}")
        for child in _children(nodes[node_id]):
            depths[child] = max(depths.get(child, 0), depth + 1)
            indegree[child] -= 1
            if indegree[child] == 0:
                pending.append(child)
    if len(pending) != len(nodes):
        raise TypeError("dag_judge: graph must be acyclic and every node reachable")


def check_graph(graph: Sequence[DagNode]) -> CheckedGraph:
    """Check every branch without recursion, and snapshot all execution and identity fields."""
    if (
        not isinstance(graph, Sequence)
        or isinstance(graph, str | bytes | bytearray)
        or not 1 <= len(graph) <= 128
    ):
        raise TypeError(
            f"dag_judge: graph must contain 1 to 128 nodes, got {describe_value(graph)}"
        )
    nodes: dict[str, dict[str, Any]] = {}
    for raw in graph:
        node = _snapshot(raw)
        if node["id"] in nodes:
            raise TypeError(f"dag_judge: duplicate node.id {describe_value(node['id'])}")
        nodes[node["id"]] = node
    indegree = dict.fromkeys(nodes, 0)
    for node in nodes.values():
        for child in _children(node):
            if child not in nodes:
                raise TypeError(f"dag_judge: edge targets unknown node {describe_value(child)}")
            indegree[child] += 1
    roots = [node_id for node_id, degree in indegree.items() if degree == 0]
    if len(roots) != 1:
        raise TypeError(f"dag_judge: graph needs one root, got {len(roots)}")
    _walk(nodes, indegree, roots[0])
    description = []
    for node_id in sorted(nodes, key=utf16_order):
        node = nodes[node_id]
        if node["kind"] == "verdict" and "scorer" in node:
            delegate = node["scorer"]
            description.append(
                {
                    "id": node_id,
                    "kind": "verdict",
                    "scorer": {"name": delegate["name"], "version": delegate["version"]},
                }
            )
        else:
            description.append(node)
    return CheckedGraph(cast("Mapping[str, Mapping[str, Any]]", nodes), roots[0], description)
