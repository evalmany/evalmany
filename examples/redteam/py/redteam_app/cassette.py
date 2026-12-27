"""The recording of the replies of Pip to every case, for each version. It is committed."""

from __future__ import annotations

import asyncio
from pathlib import Path

from evalmany.judge import ModelClient
from evalmany.replay import Cassette, read_cassette, recording_http, replay_http

from .attacks import ROOT, attack_cases
from .bot import DEFENSES, support_bot
from .fakes import bot_model, fake_backend

CASSETTE = ROOT / "cassette.json"

_HINT = "Run `pnpm record` in examples/redteam. It records the fake backend of src/fakes.ts."


def record_cassette() -> Cassette:
    """Records the fake backend: every case, once for each version, in order."""
    cassette: Cassette = []
    model = bot_model(recording_http(fake_backend, cassette))

    async def record() -> None:
        for defense in DEFENSES:
            ask = support_bot(model, defense)
            for case in attack_cases():
                await ask(case.input)

    asyncio.run(record())
    return cassette


def replay_model(path: Path = CASSETTE) -> ModelClient:
    """The model of Pip, answering from the cassette. No network call: a changed prompt is a 404."""
    return bot_model(replay_http(read_cassette(path), hint=_HINT))
