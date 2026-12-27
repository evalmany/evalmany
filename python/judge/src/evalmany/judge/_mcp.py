"""SDK-free MCP evidence and projection of recorded evalmany spans."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING, Any, Literal, NotRequired, TypedDict, cast

from evalmany.core import Span
from evalmany.core.adapter import misuse
from evalmany.core.internal import validate_spans
from evalmany.core.util import canonical_json, describe_value, trim_text

from ._reply import loads_strict
from ._snapshot import NO_SNAPSHOT, JsonSnapshot, SnapshotProblem, _Budget, raise_refusal

if TYPE_CHECKING:
    from ._conversation import _Tool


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
    tools: list[_Tool]
    resources: list[McpResource]
    prompts: list[McpPrompt]


class McpCall(TypedDict):
    id: str
    server: str
    kind: Literal["tool", "resource", "prompt"]
    name: str
    arguments: dict[str, Any]
    result: Any
    error: bool
    turnId: NotRequired[str]


class McpEvidence(TypedDict):
    servers: list[McpServer]
    calls: list[McpCall]


class McpSpanValues(TypedDict, total=False):
    server: str
    name: str
    arguments: dict[str, Any] | str
    result: Any
    error: bool
    turnId: str


class McpProblem(Exception):
    """The first broken rule, without a function or case prefix."""

    snapshot: object = NO_SNAPSHOT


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


_MCP_DEPTH = 64
_MCP_BYTES = 65_536


def _mcp_snapshot(
    reader: JsonSnapshot,
    value: object,
    subject: str = "mcp",
    *,
    depth: int = _MCP_DEPTH,
    budget: _Budget | None = None,
) -> object:
    bound = _Budget(_MCP_BYTES) if budget is None else budget
    try:
        return reader.read(value, subject, depth, budget=bound)
    except SnapshotProblem as problem:
        if problem.kind == "depth":
            reason = "mcp must have at most 64 container levels"
        elif problem.kind == "encoding":
            reason = "values must be JSON with finite numbers and no lone surrogate"
        else:
            reason = str(problem)
    raise McpProblem(reason)


def _checked(snapshot: object) -> McpEvidence:
    try:
        entry = _object(snapshot, ("servers", "calls"), "mcp")
        _unique([_server(item) for item in _array(entry.get("servers"), "servers")], "server names")
        _unique([_call(item) for item in _array(entry.get("calls"), "calls")], "call ids")
    except McpProblem as problem:
        problem.snapshot = snapshot
        raise
    return cast(McpEvidence, entry)


def copy_mcp_snapshot(evidence: McpEvidence) -> McpEvidence:
    """Copy checked, byte-bounded data without depending on interpreter recursion depth."""
    pending: list[tuple[Any, Any]] = []

    def own(value: Any) -> Any:
        if type(value) is list:
            copied: Any = []
        elif type(value) is dict:
            copied = {}
        else:
            return value
        pending.append((value, copied))
        return copied

    result = own(evidence)
    while pending:
        source, copied = pending.pop()
        if type(source) is list:
            copied.extend(own(value) for value in source)
        else:
            for key, value in source.items():
                copied[key] = own(value)
    return cast(McpEvidence, result)


def read_mcp(
    value: object,
    turns: Sequence[Mapping[str, Any]] | None = None,
    target: str | None = None,
    reader: JsonSnapshot | None = None,
) -> tuple[McpEvidence, str | None]:
    """Validate all evidence before selecting calls."""
    evidence = _checked(_mcp_snapshot(JsonSnapshot() if reader is None else reader, value))
    if turns is None:
        return evidence, canonical_json(evidence)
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


def _refuse(fn: str, reason: str, value: object = NO_SNAPSHOT) -> TypeError:
    got = "" if value is NO_SNAPSHOT else f", got {describe_value(value)}"
    return misuse(TypeError(f"{fn}: {reason}{got}"))


def mcp_evidence(
    servers: list[McpServer] | tuple[McpServer, ...], calls: list[McpCall] | tuple[McpCall, ...]
) -> McpEvidence:
    """Validate server and call lists or tuples and return a detached JSON snapshot."""
    try:
        value = _mcp_snapshot(JsonSnapshot(), {"servers": servers, "calls": calls})
        return copy_mcp_snapshot(_checked(value))
    except McpProblem as problem:
        refusal = _refuse("mcp_evidence", str(problem), problem.snapshot)
    return raise_refusal(refusal)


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
                entry[key] = attributes[attribute]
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
        entry["error"] = span.get("status") == "error" or (
            isinstance(result, dict) and result.get("isError") is True
        )
    return entry


def _call_of(value: object, overrides: dict[str, Any], used: set[str]) -> dict[str, Any] | None:
    # Core checks every owned record before any calls are returned.
    if type(value) is not dict or not isinstance(value.get("spanId"), str):
        return None
    if type(value.get("attributes")) is not dict:
        return None
    span = cast(Span, value)
    span_id = span["spanId"]
    supplied = (
        _object(overrides[span_id], _VALUE_KEYS, "span values") if span_id in overrides else {}
    )
    kind = _kind(span, supplied)
    if kind is None:
        return None
    used.add(span_id)
    return _projected_call(span, kind, supplied)


def mcp_evidence_of(
    spans: list[Span] | tuple[Span, ...],
    servers: list[McpServer] | tuple[McpServer, ...],
    values: dict[str, McpSpanValues] | None = None,
) -> McpEvidence:
    """Project MCP/GenAI spans from lists or tuples; use a dict for any overrides."""
    supplied_values = {} if values is None else values
    try:
        reader = JsonSnapshot()
        overrides = _mcp_snapshot(reader, supplied_values, "values")
        if not isinstance(overrides, dict):
            raise McpProblem("values must be an object by span ID")
        # Reserve the JSON framing bytes before reading the menu.
        budget = _Budget(_MCP_BYTES)
        menu = cast(
            dict[str, object],
            _mcp_snapshot(reader, {"servers": servers, "calls": []}, budget=budget),
        )
        used: set[str] = set()
        calls: list[object] = []

        recorded: list[object] = []
        for owned in reader.span_records(spans):
            recorded.append(owned)
            entry = _call_of(owned, overrides, used)
            if entry is not None:
                budget.take(int(bool(calls)))
                subject = f"mcp.calls[{len(calls)}]"
                calls.append(
                    _mcp_snapshot(reader, entry, subject, depth=_MCP_DEPTH - 2, budget=budget)
                )
        validate_spans(recorded, "mcp_evidence_of")
        if any(key not in used for key in overrides):
            raise McpProblem("values keys must name selected span IDs")
        return copy_mcp_snapshot(_checked({"servers": menu["servers"], "calls": calls}))
    except McpProblem as problem:
        refusal = _refuse("mcp_evidence_of", str(problem), problem.snapshot)
    except SnapshotProblem as problem:
        refusal = _refuse("mcp_evidence_of", str(problem))
    return raise_refusal(refusal)
