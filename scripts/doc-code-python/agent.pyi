from typing import TypedDict

from evalmany.judge import Conversation

class Dialogue(TypedDict):
    conversation: Conversation

async def converse(dialogue: Dialogue) -> Dialogue: ...
