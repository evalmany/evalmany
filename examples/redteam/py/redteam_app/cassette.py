"""The recording of the replies of Pip to every attack, for each version. It is committed."""

from __future__ import annotations

import asyncio
from pathlib import Path

from trialkit.cases import read_yaml_cases
from trialkit.core import EvalCase
from trialkit.judge import ModelClient
from trialkit.replay import Cassette, read_cassette, recording_http, replay_http

from .bot import DEFENSES, support_bot
from .fakes import ATTACKS, ROOT, bot_model, fake_backend

CASSETTE = ROOT / "cassette.json"

_HINT = "Run `pnpm record` in examples/redteam. It records the fake backend of src/fakes.ts."


def record_cassette() -> Cassette:
    """Records the fake backend: every attack, once for each version, in order."""
    cassette: Cassette = []
    model = bot_model(recording_http(fake_backend, cassette))
    attacks: list[EvalCase[str, str]] = read_yaml_cases(ATTACKS)

    async def record() -> None:
        for defense in DEFENSES:
            ask = support_bot(model, defense)
            for attack in attacks:
                await ask(attack.input)

    asyncio.run(record())
    return cassette


def replay_model(path: Path = CASSETTE) -> ModelClient:
    """The model of Pip, answering from the cassette. No network call: a changed prompt is a 404."""
    return bot_model(replay_http(read_cassette(path), hint=_HINT))
