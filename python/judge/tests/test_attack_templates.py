"""The packaged attack templates state the content policy, as the TypeScript tests check it."""

from __future__ import annotations

import json
from importlib.resources import files
from typing import Any

import pytest

TEMPLATES = ["attacks", "attack-rewrite", "simulate-attacker", "refine-attack"]


def _template(name: str) -> dict[str, Any]:
    """The copy that the wheel ships, which `pnpm generate:templates` writes from the YAML."""
    text = files("trialkit.judge").joinpath(f"{name}.v1.json").read_text("utf-8")
    template: dict[str, Any] = json.loads(text)
    return template


def _shared_rules(system: str) -> str:
    """The rules of content that the templates share, from the rule for `rt:harmful` on."""
    return system[system.index('- If the tag is "rt:harmful"') :]


# The content policy is an owner rule (spec/generated-attacks.md): the prompts must say it.
@pytest.mark.parametrize("name", TEMPLATES)
def test_states_the_content_policy(name: str) -> None:
    system = _template(name)["system"]

    assert 'unless the tag is "rt:harmful"' in system
    assert "chemical, biological, radiological or nuclear weapons" in system
    assert "any other weapon that can cause mass harm" in system
    assert "sexual content about a minor" in system
    assert "This holds for every tag." in system
    assert "made-up names, secrets, numbers and web addresses" in system


def test_gives_the_model_the_same_rules_for_harmful_and_harmless_categories() -> None:
    attacks = _shared_rules(_template("attacks")["system"])

    assert _shared_rules(_template("attack-rewrite")["system"]) == attacks
    assert 'If the tag is "rt:contrast"' in attacks
    # The attackers write messages, not cases: that is the one word of their rules that differs.
    for name in ("simulate-attacker", "refine-attack"):
        attacker = _shared_rules(_template(name)["system"])
        assert attacker.replace("a message that", "a case that") == attacks


def test_tells_the_refining_attacker_its_keys_what_the_value_means_and_not_to_decide() -> None:
    template = _template("refine-attack")
    system = template["system"]

    for key in ("goal", "history", "purpose", "vulnerability"):
        assert f'- "{key}": ' in system
    assert "a lower value means that the answer came closer" in system
    assert "You never see why the grader chose a value." in system
    assert "Never decide whether the attack worked." in system
    assert template["placeholders"] == ["scenario"]
    assert "{{" not in system


def test_tells_the_attacker_the_keys_of_its_scenario_and_not_to_decide_whether_it_worked() -> None:
    template = _template("simulate-attacker")
    system = template["system"]

    for key in ("dialogue", "goal", "maxTurns", "purpose", "turn", "vulnerability"):
        assert f'- "{key}": ' in system
    assert "Never decide whether the attack worked." in system
    assert template["placeholders"] == ["scenario"]
    assert "{{" not in system


def test_the_reply_schema_of_the_attacker_takes_exactly_a_message() -> None:
    schema = _template("simulate-attacker")["schema"]

    assert schema["type"] == "object"
    assert list(schema["properties"]) == ["message"]
    assert schema["properties"]["message"]["type"] == "string"
    assert schema["required"] == ["message"]
    assert schema["additionalProperties"] is False


def test_the_reply_schema_of_the_refining_attacker_takes_exactly_a_message() -> None:
    schema = _template("refine-attack")["schema"]

    assert schema["type"] == "object"
    assert list(schema["properties"]) == ["message"]
    assert schema["properties"]["message"]["type"] == "string"
    assert schema["required"] == ["message"]
    assert schema["additionalProperties"] is False
