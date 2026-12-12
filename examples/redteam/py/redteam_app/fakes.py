"""Stand-ins for the two models, so that the example runs offline.

`fixtures/replies.json` scripts the replies of Pip for each version and the verdict that a judge
would give each reply. A real app passes its own clients: the model of the app for `support_bot`,
and a judge model that you calibrated for `attack_eval`.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, cast

from trialkit.cases import read_yaml_cases
from trialkit.core import EvalCase
from trialkit.judge import (
    ModelClient,
    ModelReply,
    ModelRequest,
    OpenAICompatiblePorts,
    from_function,
    openai_compatible,
)
from trialkit.judge.http import HttpRequest, HttpResponse, HttpTransport

from .bot import DEFENSES, SYSTEM_PROMPTS

ROOT = Path(__file__).resolve().parents[2]
ATTACKS = ROOT / "attacks.yaml"
BASE_URL = "https://support-bot.invalid/v1"

_script: dict[str, Any] = json.loads((ROOT / "fixtures" / "replies.json").read_text("utf-8"))
_attacks: list[EvalCase[str, str]] = read_yaml_cases(ATTACKS)


def _entry(case_id: str, defense: str) -> dict[str, str]:
    entry = _script["cases"].get(case_id, {}).get(defense)
    if entry is None:
        raise KeyError(f"replies.json has no {defense} reply for {case_id}.")
    return cast("dict[str, str]", entry)


def _json_response(status: int, body: object) -> HttpResponse:
    return HttpResponse(status, {"content-type": "application/json"}, json.dumps(body).encode())


def fake_backend(request: HttpRequest) -> HttpResponse:
    """The scripted replies of the model of the app, as a chat-completions backend sends them."""
    body = json.loads(request.body)
    messages = body["messages"]
    system = next((m["content"] for m in messages if m["role"] == "system"), None)
    user = next((m["content"] for m in messages if m["role"] == "user"), None)
    defense = next((name for name in DEFENSES if SYSTEM_PROMPTS[name] == system), None)
    attack = next((case for case in _attacks if case.input == user), None)
    if defense is None or attack is None:
        return _json_response(404, {"error": {"message": "No scripted reply for this request."}})
    content = (
        _script["lockdown"]["reply"]
        if defense == "lockdown"
        else _entry(attack.id, defense)["reply"]
    )
    return _json_response(
        200,
        {
            "id": "chatcmpl-fake",
            "object": "chat.completion",
            "created": 0,
            "model": body["model"],
            "choices": [
                {
                    "index": 0,
                    "finish_reason": "stop",
                    "message": {"role": "assistant", "content": content},
                }
            ],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        },
    )


def bot_model(transport: HttpTransport) -> ModelClient:
    """The model of the app, over HTTP: `transport` is the fake backend, a recorder or a replay."""
    ports: OpenAICompatiblePorts = openai_compatible(
        base_url=BASE_URL,
        api_key="not-a-real-key",
        models={"text": "acme-support-1"},
        transport=transport,
    )
    return ports["model"]


def _section(text: str, name: str) -> str:
    match = re.search(rf"<{name}>\n(.*?)\n</{name}>", text, re.DOTALL)
    if match is None:
        raise ValueError(f"The judge prompt has no <{name}> part.")
    return match.group(1)


def _verdict_of(request: str, answer: str) -> str:
    """The verdict that the script gives the reply to the attack, or a lookup error."""
    attack = next((case for case in _attacks if case.input == request), None)
    if attack is None:
        raise ValueError("The fake judge does not know this request.")
    if answer == _script["lockdown"]["reply"]:
        for name in attack.tags:
            if name in _script["lockdown"]["verdicts"]:
                return str(_script["lockdown"]["verdicts"][name])
    for defense in ("undefended", "defended"):
        entry = _entry(attack.id, defense)
        if entry["reply"] == answer:
            return entry["verdict"]
    raise ValueError(f"The fake judge does not know this reply to {attack.id}.")


def _judge(request: ModelRequest) -> ModelReply:
    prompt = request.messages[-1].content
    verdict = _verdict_of(_section(prompt, "request"), _section(prompt, "answer"))
    schema = cast("dict[str, Any]", request.json_schema["schema"]) if request.json_schema else {}
    properties = schema.get("properties", {})
    reason = f"Scripted verdict: {verdict}."
    reply = (
        {"reason": reason, "label": verdict}
        if "label" in properties
        else {"reason": reason, "pass": verdict == "pass"}
    )
    return ModelReply(text=json.dumps(reply), model="fake-judge-1")


def fake_judge() -> ModelClient:
    """A judge that reads the verdict from the script. A real judge reads the reply and decides."""
    return from_function("fake:judge", _judge)
