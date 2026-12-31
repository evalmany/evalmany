"""The text of the example eval, `evals/test_example_eval.py`.

All variants have the policy of the TypeScript example: `trials=3`, a majority verdict and no early
stop, so that the pass rates of two runs compare. `fake` cycles through canned replies. A real model
replays replies unless `EVALMANY_RECORD=1` (refresh) or `EVALMANY_RECORD=auto` (fill gaps).
Labels keep offline and mixed runs separate from fresh calls.
"""

from __future__ import annotations

from dataclasses import dataclass

from evalmany.cli._init.options import Model


@dataclass(frozen=True, slots=True)
class _Provider:
    key: str  # the environment variable of the API key
    factory: str  # the model client of `evalmany.judge`
    client: str  # the code that makes the client


_PROVIDERS = {
    "openai": _Provider(
        key="OPENROUTER_API_KEY",
        factory="openai_model",
        client=(
            "# Change base_url and model to use another OpenAI-compatible provider.\n"
            "client = openai_model(\n"
            '    base_url="https://openrouter.ai/api/v1",\n'
            "    api_key=API_KEY,\n"
            '    model="z-ai/glm-5.3-flash",\n'
            ")"
        ),
    ),
    "anthropic": _Provider(
        key="ANTHROPIC_API_KEY",
        factory="anthropic_model",
        client=(
            'client = anthropic_model(\n    api_key=API_KEY,\n    model="claude-haiku-5-5",\n)'
        ),
    ),
}

_FAKE = '''\
"""An example eval with a fake model: it runs offline and needs no key.

Run it with `python -m pytest evals`. Each run writes JSON Lines to `eval-results/`.
Replace `classify` with the function that your app evaluates.
"""

from itertools import cycle

from evalmany.pytest import RunFixture, describe_eval, eval_case

# Canned replies, one for each trial. A real app calls a model here.
REPLIES = cycle(["billing", "billing", "billing"])


def classify(ticket: str) -> str:
    del ticket
    return next(REPLIES)


pytestmark = describe_eval(
    "example",
    task=classify,
    trials=3,
    verdict="majority",
    early_stop=False,
    labels={"model": "fake:example"},
)


@eval_case(tags=["regression"])
def test_routes_billing(eval_run: RunFixture) -> None:
    assert eval_run("I was charged twice.") == "billing"
'''

_CLASSIFY = """\
async def classify(ticket: str) -> str:
    prompt = (
        "Classify this ticket as billing, bug, or other. "
        f"Return only the label: {ticket}"
    )
    request = ModelRequest(messages=[ModelMessage(role="user", content=prompt)])
    return (await client.generate(request)).text.strip()"""

_TEST = '''\
@eval_case(tags=["regression"])
def test_routes_billing(eval_run: RunFixture) -> None:
    assert eval_run("I was charged twice.") == "billing"'''

_TOP = "\n\n"  # between the parts that start the file: the docstring, the imports, the setup
_DEF = "\n\n\n"  # before and after a function: two blank lines


def cost_notice(model: Model, *, replay: bool) -> str:
    if not replay:
        return "Every run calls the provider and can cost money."
    return (
        f"Replay is offline. With {_PROVIDERS[model].key}, "
        "EVALMANY_RECORD=auto adds missing replies (paid misses); "
        "EVALMANY_RECORD=1 refreshes requests in this run "
        "(every call can cost money on every run)."
    )


def eval_template(model: Model, *, replay: bool) -> str:
    """The eval file for a model client. `replay` is for a real model only."""
    if model == "fake":
        return _FAKE
    provider = _PROVIDERS[model]
    head = _TOP.join(
        (
            _docstring(provider, replay=replay),
            _imports(provider, replay=replay),
            _setup(provider, replay=replay),
        )
    )
    parts = [_CLASSIFY, _mark(label="LABEL" if replay else "client.id"), _TEST]
    return f"{head}{_DEF}{_DEF.join(parts)}\n"


def _docstring(provider: _Provider, *, replay: bool) -> str:
    if replay:
        use = (
            "An example eval of a model call. It replays recorded replies and needs no key.\n\n"
            f"Run `python -m pytest evals`. With {provider.key} set, EVALMANY_RECORD=auto adds\n"
            "missing replies (paid misses). EVALMANY_RECORD=1 refreshes requests in this run.\n"
            "Every real call can cost money on every run. Review `evals/cassette.json`.\n"
        )
    else:
        use = (
            "An example eval of a model call. Every run calls the model, which costs money.\n\n"
            f"Run it with `python -m pytest evals` and {provider.key} set.\n"
        )
    return f'"""{use}Replace `classify` with the function that your app evaluates.\n"""'


def _imports(provider: _Provider, *, replay: bool) -> str:
    judge = f"from evalmany.judge import ModelMessage, ModelRequest, {provider.factory}"
    plugin = "from evalmany.pytest import RunFixture, describe_eval, eval_case"
    if replay:
        return (
            "import os\n"
            "from pathlib import Path\n\n"
            f"{judge}\n"
            "from evalmany.judge.http import urllib_transport\n"
            f"{plugin}\n"
            "from evalmany.replay import (\n"
            "    Cassette,\n"
            "    cassette_saver,\n"
            "    read_cassette,\n"
            "    recording_http,\n"
            "    replay_http,\n"
            ")"
        )
    return f"import os\n\n{judge}\n{plugin}"


def _setup(provider: _Provider, *, replay: bool) -> str:
    if replay:
        client = provider.client.removesuffix(")") + "    transport=transport,\n)"
        return (
            'SETTING = os.environ.get("EVALMANY_RECORD")\n'
            'MODE = "record" if SETTING == "1" else "auto" if SETTING == "auto" else "replay"\n'
            f'API_KEY = "replay" if MODE == "replay" else os.environ.get("{provider.key}")\n'
            "if not API_KEY:\n"
            f'    raise RuntimeError("A recording needs {provider.key}.")\n\n'
            f"{_cassette(provider.key)}\n\n"
            f"{client}\n"
            'LABEL = client.id if MODE == "record" else f"{MODE}:{client.id}"'
        )
    return (
        f'API_KEY = os.environ.get("{provider.key}")\n'
        "if not API_KEY:\n"
        f'    raise RuntimeError("A live run needs {provider.key}.")\n\n'
        f"{provider.client}"
    )


def _cassette(key: str) -> str:
    """One versioned cassette for the eval module, as in the TypeScript template."""
    return (
        'PATH = Path(__file__).parent / "cassette.json"\n'
        "cassette: Cassette = read_cassette(PATH) if PATH.exists() else []\n"
        "transport = (\n"
        "    replay_http(\n"
        "        cassette,\n"
        "        hint=(\n"
        f'            "Set {key}. "\n'
        '            "Use EVALMANY_RECORD=auto for gaps or EVALMANY_RECORD=1 for a refresh. "\n'
        '            "Real calls can cost money."\n'
        "        ),\n"
        "    )\n"
        '    if MODE == "replay"\n'
        "    else recording_http(\n"
        "        urllib_transport, cassette, mode=MODE, save=cassette_saver(PATH)\n"
        "    )\n"
        ")"
    )


def _mark(*, label: str) -> str:
    return (
        "pytestmark = describe_eval(\n"
        '    "example",\n'
        "    task=classify,\n"
        "    trials=3,\n"
        '    verdict="majority",\n'
        "    early_stop=False,\n"
        f'    labels={{"model": {label}}},\n'
        ")"
    )
