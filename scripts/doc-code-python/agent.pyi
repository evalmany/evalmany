from typing import TypedDict

from trialkit.judge import Conversation

class Dialogue(TypedDict):
    conversation: Conversation

async def converse(dialogue: Dialogue) -> Dialogue: ...
