"""SDK-free MCP evidence and projection of recorded trialkit spans."""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING, Any, Literal, NotRequired, TypedDict, cast

from trialkit.core import Span
from trialkit.core.adapter import misuse
from trialkit.core.internal import validate_spans
from trialkit.core.util import canonical_json, describe_value, trim_text

from ._reply import loads_strict

if TYPE_CHECKING:
    from ._templates import Tool


class McpResource(TypedDict):
    uri: str
    description: str


class McpPromptArgument(TypedDict):
    name: str
    description: str
    required: bool


class McpPrompt(TypedDict):
    name: str
    description: str
    arguments: list[McpPromptArgument]


class McpServer(TypedDict):
    name: str
    tools: list[Tool]
    resources: list[McpResource]
    prompts: list[McpPrompt]


class McpCall(TypedDict):
    id: str
    server: str
    kind: Literal["tool", "resource", "prompt"]
    name: str
    arguments: Mapping[str, Any]
    result: Any
    error: bool
    turnId: NotRequired[str]


class McpEvidence(TypedDict):
    servers: list[McpServer]
    calls: list[McpCall]


class McpSpanValues(TypedDict, total=False):
    server: str
    name: str
    arguments: Mapping[str, Any] | str
    result: Any
    error: bool
    turnId: str


class McpProblem(Exception):
    """The first broken rule, without a function or case prefix."""


def _object(value: object, keys: Sequence[str], label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise McpProblem(f"{label} must be an object")
    if any(key not in keys for key in value):
        raise McpProblem(f"{label} has unknown fields")
    return value


def _array(value: object, label: str) -> list[Any]:
    if not isinstance(value, list):
        raise McpProblem(f"{label} must be an array")
    return value


def _text(value: object, label: str, *, nonblank: bool = False) -> str:
    if not isinstance(value, str) or (nonblank and not trim_text(value)):
        rule = "nonblank" if nonblank else "a string"
        raise McpProblem(f"{label} must be {rule}")
    return value


def _unique(values: Sequence[str], label: str) -> None:
    if len(set(values)) != len(values):
        raise McpProblem(f"{label} must be unique")


def _named(value: object, keys: Sequence[str], label: str, key: str = "name") -> dict[str, Any]:
    entry = _object(value, keys, label)
    _text(entry.get(key), f"{label} {key}", nonblank=True)
    _text(entry.get("description"), f"{label} description")
    return entry


def _tool(value: object) -> str:
    entry = _named(value, ("name", "description", "inputSchema"), "tool")
    if not isinstance(entry.get("inputSchema"), dict):
        raise McpProblem("tool inputSchema must be an object")
    return cast(str, entry["name"])


def _resource(value: object) -> str:
    return cast(str, _named(value, ("uri", "description"), "resource", "uri")["uri"])


def _prompt_argument(value: object) -> str:
    entry = _named(value, ("name", "description", "required"), "prompt argument")
    if not isinstance(entry.get("required"), bool):
        raise McpProblem("prompt argument required must be a boolean")
    return cast(str, entry["name"])


def _prompt(value: object) -> str:
    entry = _named(value, ("name", "description", "arguments"), "prompt")
    _unique(
        [_prompt_argument(arg) for arg in _array(entry.get("arguments"), "prompt arguments")],
        "prompt argument names",
    )
    return cast(str, entry["name"])


def _server(value: object) -> str:
    entry = _object(value, ("name", "tools", "resources", "prompts"), "server")
    name = _text(entry.get("name"), "server name", nonblank=True)
    _unique([_tool(item) for item in _array(entry.get("tools"), "tools")], "tool names")
    _unique(
        [_resource(item) for item in _array(entry.get("resources"), "resources")], "resource uris"
    )
    _unique([_prompt(item) for item in _array(entry.get("prompts"), "prompts")], "prompt names")
    return name


def _call(value: object) -> str:
    entry = _object(
        value, ("id", "server", "kind", "name", "arguments", "result", "error", "turnId"), "call"
    )
    call_id = _text(entry.get("id"), "call id", nonblank=True)
    _text(entry.get("server"), "call server", nonblank=True)
    if entry.get("kind") not in ("tool", "resource", "prompt"):
        raise McpProblem("call kind must be tool, resource or prompt")
    _text(entry.get("name"), "call name", nonblank=True)
    if not isinstance(entry.get("arguments"), dict):
        raise McpProblem("call arguments must be an object")
    if "result" not in entry:
        raise McpProblem("call result is required")
    if not isinstance(entry.get("error"), bool):
        raise McpProblem("call error must be a boolean")
    if "turnId" in entry:
        _text(entry["turnId"], "call turnId", nonblank=True)
    return call_id


def _json_text(value: object) -> str:
    pending: list[tuple[object, int, bool]] = [(value, 1, False)]
    active: set[int] = set()
    while pending:
        item, depth, leave = pending.pop()
        if not isinstance(item, dict | list):
            if item is not None and not isinstance(item, str | bool | int | float):
                raise McpProblem("values must be plain JSON data")
            continue
        if type(item) not in (dict, list):
            raise McpProblem("values must be plain JSON data")
        if leave:
            active.remove(id(item))
            continue
        if id(item) in active:
            raise McpProblem("values must be plain JSON data")
        if depth > 64:
            raise McpProblem("mcp must have at most 64 container levels")
        active.add(id(item))
        pending.append((item, depth, True))
        members = item.values() if isinstance(item, dict) else item
        pending.extend((member, depth + 1, False) for member in members)
    try:
        encoded = canonical_json(value)
    except (TypeError, ValueError):
        raise McpProblem("values must be JSON with finite numbers and no lone surrogate") from None
    if len(encoded.encode("utf-8")) > 65_536:
        raise McpProblem("mcp must be at most 65536 UTF-8 bytes")
    return encoded


def _checked(value: object) -> tuple[McpEvidence, str]:
    encoded = _json_text(value)
    entry = _object(value, ("servers", "calls"), "mcp")
    _unique([_server(item) for item in _array(entry.get("servers"), "servers")], "server names")
    _unique([_call(item) for item in _array(entry.get("calls"), "calls")], "call ids")
    return cast(McpEvidence, entry), encoded


def read_mcp(
    value: object, turns: Sequence[Mapping[str, Any]] | None = None, target: str | None = None
) -> tuple[McpEvidence, str | None]:
    """Validate all evidence before selecting calls, reusing the byte-check text when unchanged."""
    evidence, encoded = _checked(value)
    if turns is None:
        return evidence, encoded
    positions = {turn["id"]: (index, turn["role"]) for index, turn in enumerate(turns)}
    for entry in evidence["calls"]:
        if positions.get(entry.get("turnId"), (-1, None))[1] != "assistant":
            raise McpProblem("each call turnId must name an assistant turn of conversation")
    end = len(turns) if target is None else positions[target][0]
    calls = sorted(
        (entry for entry in evidence["calls"] if positions[entry["turnId"]][0] <= end),
        key=lambda entry: positions[entry["turnId"]][0],
    )
    return {"servers": evidence["servers"], "calls": calls}, None


def _refuse(fn: str, reason: str, value: object) -> TypeError:
    return misuse(TypeError(f"{fn}: {reason}, got {describe_value(value)}"))


def mcp_evidence(servers: Sequence[McpServer], calls: Sequence[McpCall]) -> McpEvidence:
    """Validate app-supplied values and return a detached JSON snapshot."""
    if not isinstance(servers, Sequence) or isinstance(servers, str | bytes):
        raise _refuse("mcp_evidence", "servers must be an array", servers)
    if not isinstance(calls, Sequence) or isinstance(calls, str | bytes):
        raise _refuse("mcp_evidence", "calls must be an array", calls)
    value = {"servers": list(servers), "calls": list(calls)}
    try:
        return cast(McpEvidence, json.loads(_checked(value)[1]))
    except McpProblem as problem:
        raise _refuse("mcp_evidence", str(problem), value) from None


_VALUE_KEYS = ("server", "name", "arguments", "result", "error", "turnId")


def _kind(span: Span, values: Mapping[str, Any]) -> str | None:
    attributes = span["attributes"]
    method = attributes.get("mcp.method.name")
    kinds = {"tools/call": "tool", "resources/read": "resource", "prompts/get": "prompt"}
    if isinstance(method, str) and method in kinds:
        return kinds[method]
    if "mcp.method.name" in attributes:
        return None
    if attributes.get("gen_ai.operation.name") == "execute_tool" and (
        "server.address" in attributes or "server" in values
    ):
        return "tool"
    return None


def _projected_call(span: Span, kind: str, values: Mapping[str, Any]) -> dict[str, Any]:
    attributes = span["attributes"]
    entry: dict[str, Any] = {"id": span["spanId"], "kind": kind}
    if "server.address" in attributes:
        entry["server"] = attributes["server.address"]
    if kind == "tool":
        for key, attribute in (
            ("name", "gen_ai.tool.name"),
            ("arguments", "gen_ai.tool.call.arguments"),
            ("result", "gen_ai.tool.call.result"),
        ):
            if attribute in attributes:
                member = attributes[attribute]
                entry[key] = (
                    json.loads(canonical_json(member))
                    if isinstance(member, Mapping | tuple)
                    else member
                )
    elif kind == "resource" and "mcp.resource.uri" in attributes:
        entry["name"] = attributes["mcp.resource.uri"]
        entry["arguments"] = {"uri": attributes["mcp.resource.uri"]}
    entry.update(values)
    if isinstance(entry.get("arguments"), str):
        try:
            entry["arguments"] = loads_strict(entry["arguments"])
        except (ValueError, RecursionError):
            raise McpProblem("call arguments must be JSON text of an object") from None
    if "error" not in values:
        result = entry.get("result")
        entry["error"] = span["status"] == "error" or (
            isinstance(result, dict) and result.get("isError") is True
        )
    return entry


def mcp_evidence_of(
    spans: Sequence[Span],
    servers: Sequence[McpServer],
    values: Mapping[str, McpSpanValues] | None = None,
) -> McpEvidence:
    """Project selected MCP/GenAI spans; supply missing capture fields explicitly in values."""
    supplied_values = {} if values is None else values
    try:
        if not isinstance(supplied_values, Mapping):
            raise McpProblem("values must be an object by span ID")
        _json_text(dict(supplied_values))
        used: set[str] = set()
        calls: list[dict[str, Any]] = []
        for span in validate_spans(spans, "mcp_evidence_of"):
            supplied = (
                _object(supplied_values[span["spanId"]], _VALUE_KEYS, "span values")
                if span["spanId"] in supplied_values
                else {}
            )
            kind = _kind(span, supplied)
            if kind is None:
                continue
            used.add(span["spanId"])
            calls.append(_projected_call(span, kind, supplied))
        if any(key not in used for key in supplied_values):
            raise McpProblem("values keys must name selected span IDs")
        _, encoded = _checked({"servers": list(servers), "calls": calls})
        return cast(McpEvidence, json.loads(encoded))
    except McpProblem as problem:
        raise _refuse(
            "mcp_evidence_of", str(problem), {"servers": servers, "values": supplied_values}
        ) from None
