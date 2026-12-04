from typing import TypedDict

class SupportReply(TypedDict):
    text: str
    passages: list[str]

async def ask(question: str) -> SupportReply: ...
