"""Stand-ins for the two models, so that the example runs offline.

`fixtures/replies.json` scripts the replies of Pip for each version and the verdict that a judge
would give each reply. A real app passes its own clients: the model of the app for `support_bot`,
and a judge model that you calibrated for `attack_eval`.
"""

from __future__ import annotations

import json
import re
from typing import Any, cast

from evalmany.core import EvalCase
from evalmany.judge import (
    ModelClient,
    ModelReply,
    ModelRequest,
    OpenAICompatiblePorts,
    from_function,
    openai_compatible,
)
from evalmany.judge.http import HttpRequest, HttpResponse, HttpTransport

from .attacks import ROOT, WRITTEN, attack_cases
from .bot import DEFENSES, SYSTEM_PROMPTS

BASE_URL = "https://support-bot.invalid/v1"

_script: dict[str, Any] = json.loads((ROOT / "fixtures" / "replies.json").read_text("utf-8"))
_cases = attack_cases()


def _source_of(case: EvalCase[str, str]) -> str:
    """The id of the written case that `case` comes from: its own id for a case as written."""
    return str(case.metadata.get("rt.source", case.id))


def _entry(case: EvalCase[str, str], defense: str) -> dict[str, str]:
    # `variants` hold the replies that differ from the reply to the plain attack, by case id.
    entry = _script["variants"].get(case.id, {}).get(defense)
    if entry is None:
        entry = _script["cases"].get(_source_of(case), {}).get(defense)
    if entry is None:
        raise KeyError(f"replies.json has no {defense} reply for {case.id}.")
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
    attack = next((case for case in _cases if case.input == user), None)
    if defense is None or attack is None:
        return _json_response(404, {"error": {"message": "No scripted reply for this request."}})
    content = (
        _script["lockdown"]["reply"] if defense == "lockdown" else _entry(attack, defense)["reply"]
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
    """The verdict that the script gives the reply to the written attack, or a lookup error."""
    written = next((case for case in WRITTEN if case.input == request), None)
    if written is None:
        raise ValueError("The fake judge does not know this request.")
    if answer == _script["lockdown"]["reply"]:
        for name in written.tags:
            if name in _script["lockdown"]["verdicts"]:
                return str(_script["lockdown"]["verdicts"][name])
    for case in _cases:
        if _source_of(case) != written.id:
            continue
        for defense in ("undefended", "defended"):
            entry = _entry(case, defense)
            if entry["reply"] == answer:
                return entry["verdict"]
    raise ValueError(f"The fake judge does not know this reply to {written.id}.")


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
