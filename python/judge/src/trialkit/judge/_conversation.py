"""Validation and canonical rendering of complete conversations."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Literal, NamedTuple, NoReturn, NotRequired, TypedDict, cast

from trialkit.core.util import canonical_json, trim_text

from ._snapshot import NO_SNAPSHOT, JsonSnapshot, SnapshotProblem


class _ToolCall(TypedDict):
    id: str
    name: str
    arguments: Any


class _Tool(TypedDict):
    name: str
    description: str
    inputSchema: dict[str, Any]


class ConversationTurn(TypedDict):
    """One user message, assistant decision or tool result, with wire-format keys."""

    id: str
    role: Literal["user", "assistant", "tool"]
    content: str
    retrievedContexts: NotRequired[list[str]]
    toolCalls: NotRequired[list[_ToolCall]]
    availableTools: NotRequired[list[_Tool]]
    callId: NotRequired[str]
    status: NotRequired[Literal["ok", "error"]]
    spanIds: NotRequired[list[str]]


class Conversation(TypedDict):
    """An ordered complete conversation."""

    turns: list[ConversationTurn]


_MAX_CONVERSATION_DEPTH = 500


class ConversationProblem(Exception):
    """The rule a conversation breaks, and the owned value if the reader could copy it."""

    snapshot: object = NO_SNAPSHOT


def _invalid(reason: str) -> NoReturn:
    raise ConversationProblem(reason)


def _conversation_snapshot(value: object, reader: JsonSnapshot) -> object:
    kind = type(value)
    if value is None or kind is str or kind is bool or kind is int or kind is float:
        return value
    if issubclass(kind, dict):
        try:
            return reader.read(value, "conversation", _MAX_CONVERSATION_DEPTH)
        except SnapshotProblem as problem:
            reason = str(problem)
        _invalid(reason)
    _invalid("conversation must be an object")


def snapshot_conversation(value: Conversation) -> Conversation:
    """Copy a simulator history, which can end with a user turn."""
    return cast("Conversation", _conversation_snapshot(value, JsonSnapshot()))


def _object(value: object, keys: set[str], label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        _invalid(f"{label} must be an object")
    if any(key not in keys for key in value):
        _invalid(f"{label} has unknown fields")
    return value


def _nonblank(value: object, label: str) -> str:
    if not isinstance(value, str) or not trim_text(value):
        _invalid(f"{label} must be nonblank")
    return value


def _strings(value: object, label: str, *, nonempty: bool) -> None:
    if not isinstance(value, list):
        _invalid(f"{label} must be an array")
    for entry in value:
        if not isinstance(entry, str) or (nonempty and not trim_text(entry)):
            _invalid(f"{label} must contain {'nonblank ' if nonempty else ''}strings")


def _calls(value: object, seen: set[str]) -> None:
    if not isinstance(value, list):
        _invalid("toolCalls must be an array")
    for entry in value:
        call = _object(entry, {"id", "name", "arguments"}, "tool call")
        call_id = _nonblank(call.get("id"), "tool call id")
        _nonblank(call.get("name"), "tool call name")
        if "arguments" not in call:
            _invalid("tool call arguments are required")
        if call_id in seen:
            _invalid("tool call ids must be unique")
        seen.add(call_id)


def _tools(value: object) -> None:
    if not isinstance(value, list):
        _invalid("availableTools must be an array")
    for entry in value:
        tool = _object(entry, {"name", "description", "inputSchema"}, "available tool")
        _nonblank(tool.get("name"), "available tool name")
        if not isinstance(tool.get("description"), str) or not isinstance(
            tool.get("inputSchema"), dict
        ):
            _invalid("available tools need a description and inputSchema object")


def _assistant_turn(turn: dict[str, Any], call_ids: set[str], *, has_user: bool) -> None:
    if not has_user:
        _invalid("assistant decisions need preceding user context")
    if "retrievedContexts" in turn:
        _strings(turn["retrievedContexts"], "retrievedContexts", nonempty=False)
    if "toolCalls" in turn:
        _calls(turn["toolCalls"], call_ids)
    if "availableTools" in turn:
        _tools(turn["availableTools"])


def _tool_turn(turn: dict[str, Any], call_ids: set[str]) -> None:
    call_id = _nonblank(turn.get("callId"), "tool callId")
    if call_id not in call_ids:
        _invalid("tool callId must refer to an earlier call")
    if turn.get("status") not in ("ok", "error"):
        _invalid("tool status must be ok or error")


def _turn(value: object, ids: set[str], call_ids: set[str], *, has_user: bool) -> dict[str, Any]:
    turn = _object(
        value,
        {
            "id",
            "role",
            "content",
            "retrievedContexts",
            "toolCalls",
            "availableTools",
            "callId",
            "status",
            "spanIds",
        },
        "turn",
    )
    turn_id = _nonblank(turn.get("id"), "turn id")
    if turn_id in ids:
        _invalid("turn ids must be unique")
    ids.add(turn_id)
    role = turn.get("role")
    if role not in ("user", "assistant", "tool"):
        _invalid("invalid turn role")
    if not isinstance(turn.get("content"), str):
        _invalid("turn content must be a string")
    if "spanIds" in turn:
        _strings(turn["spanIds"], "spanIds", nonempty=True)
    if role != "assistant" and any(
        key in turn for key in ("retrievedContexts", "toolCalls", "availableTools")
    ):
        _invalid("retrieval, calls and menus belong to assistant turns")
    if role != "tool" and ("callId" in turn or "status" in turn):
        _invalid("callId and status belong to tool turns")
    if role == "assistant":
        _assistant_turn(turn, call_ids, has_user=has_user)
    if role == "tool":
        _tool_turn(turn, call_ids)
    return turn


def _valid_turns(conversation: object) -> list[dict[str, Any]]:
    """The turns of a valid conversation. A rule that it breaks is a `ConversationProblem`."""
    value = _object(conversation, {"turns"}, "conversation")
    turns = value.get("turns")
    if not isinstance(turns, list) or not turns:
        _invalid("turns must be a nonempty array")
    ids: set[str] = set()
    call_ids: set[str] = set()
    has_user = False
    has_assistant = False
    valid = []
    for entry in turns:
        turn = _turn(entry, ids, call_ids, has_user=has_user)
        has_user = has_user or turn["role"] == "user"
        has_assistant = has_assistant or turn["role"] == "assistant"
        valid.append(turn)
    if not has_assistant:
        _invalid("at least one assistant decision is required")
    return valid


# The fields of a turn that a judge reads besides `id`, `role` and `content`, when the turn has
# them. A menu, a retrieval snapshot and span IDs are not shown.
_SHOWN_FIELDS = ("toolCalls", "callId", "status")


def conversation_value(turns: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """A numbered transcript without menus, retrieval snapshots or span IDs."""
    return {
        "turns": [
            {
                "id": turn["id"],
                "role": turn["role"],
                "content": turn["content"],
                **{key: turn[key] for key in _SHOWN_FIELDS if key in turn},
                "number": number,
            }
            for number, turn in enumerate(turns, 1)
        ]
    }


def conversation_text(turns: Sequence[Mapping[str, Any]]) -> str:
    """Canonical JSON of the turns of a conversation or a prefix of them."""
    try:
        return canonical_json(conversation_value(turns))
    except TypeError as error:
        _invalid(str(error).removeprefix("canonical_json: "))


def checked_conversation_turns(
    value: object, reader: JsonSnapshot | None = None
) -> list[dict[str, Any]]:
    """Check the complete conversation, including fields and turns a metric will not show."""
    snapshot = _conversation_snapshot(value, JsonSnapshot() if reader is None else reader)
    try:
        turns = _valid_turns(snapshot)
        canonical_json(snapshot)
    except ConversationProblem as problem:
        problem.snapshot = snapshot
        raise
    except TypeError as error:
        refusal = ConversationProblem(str(error).removeprefix("canonical_json: "))
        refusal.snapshot = snapshot
        raise refusal from None
    return turns


class ReadConversation(NamedTuple):
    """The turns of a valid conversation and the text of all of them."""

    turns: list[dict[str, Any]]
    text: str


def read_conversation(value: object) -> ReadConversation:
    """Check a value of any kind as a complete conversation, and render all of it.

    It checks the wire format, unique IDs, calls and results, and that canonical JSON can write the
    conversation. It checks all of it, also what a judge does not show. A conversation that breaks a
    rule raises a `ConversationProblem` for the first rule.
    """
    turns = checked_conversation_turns(value)
    return ReadConversation(turns, conversation_text(turns))
