"""Count turn reads: materialized prefixes may be quadratic, ownership must not be cubic."""

from __future__ import annotations

from typing import Any, cast

from evalmany.judge import Conversation, tool_decisions


def test_ownership_does_not_rescan_all_turns_for_every_other_decision() -> None:
    counts: list[int] = []
    for n in (16, 64):
        reads = 0

        class Turn(dict[str, Any]):
            def __getitem__(self, key: str) -> Any:
                nonlocal reads
                if key == "role":
                    reads += 1
                return super().__getitem__(key)

        turns = [Turn(id="u", role="user", content="Read.")]
        spans: Any = []
        for index in range(n):
            call, decision = f"c{index}", f"d{index}"
            turns.extend(
                [
                    Turn(
                        id=f"a{index}",
                        role="assistant",
                        content="",
                        availableTools=[{"name": "f", "description": "Read.", "inputSchema": {}}],
                        toolCalls=[{"id": call, "name": "f", "arguments": {}}],
                        spanIds=[decision, call],
                    ),
                    Turn(
                        id=f"t{index}",
                        role="tool",
                        content="r",
                        callId=call,
                        status="ok",
                        spanIds=[call],
                    ),
                ]
            )
            spans.extend(
                [
                    {
                        "name": "decision",
                        "spanId": decision,
                        "status": "ok",
                        "attributes": {"gen_ai.operation.name": "chat"},
                    },
                    {
                        "name": "f",
                        "spanId": call,
                        "status": "ok",
                        "attributes": {
                            "gen_ai.operation.name": "execute_tool",
                            "gen_ai.tool.call.id": call,
                            "gen_ai.tool.name": "f",
                            "gen_ai.tool.call.arguments": {},
                            "gen_ai.tool.call.result": "r",
                        },
                    },
                ]
            )
        projected = tool_decisions(cast("Conversation", {"turns": turns}), spans)
        assert len(projected) == n
        assert all(len(decision["spans"]) == 2 for decision in projected)
        counts.append(reads)
    print("projection role reads at 16/64 decisions", counts)
    assert counts[1] <= counts[0] * 20
