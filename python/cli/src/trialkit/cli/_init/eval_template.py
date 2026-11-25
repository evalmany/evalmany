"""The text of the example eval, `evals/test_example_eval.py`.

All variants have the policy of the TypeScript example: `trials=3`, a majority verdict and no early
stop, so that the pass rates of two runs compare. `fake` cycles through canned replies. A real model
replays replies through `trialkit.replay` unless `TRIALKIT_RECORD=1`.
The label of a replay starts with `replay:`, so that `trialkit compare`
never pairs it with a live run.
"""

from __future__ import annotations

from dataclasses import dataclass

from trialkit.cli._init.options import Model


@dataclass(frozen=True, slots=True)
class _Provider:
    key: str  # the environment variable of the API key
    factory: str  # the model client of `trialkit.judge`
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

Run it with `pytest evals`. Each run writes JSON Lines to `eval-results/`.
Replace `classify` with the function that your app evaluates.
"""

from itertools import cycle

from trialkit.pytest import RunFixture, describe_eval, eval_case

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
def test_double_charge(eval_run: RunFixture) -> None:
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
def test_double_charge(eval_run: RunFixture) -> None:
    assert eval_run("I was charged twice.") == "billing"'''

_TOP = "\n\n"  # between the parts that start the file: the docstring, the imports, the setup
_DEF = "\n\n\n"  # before and after a function: two blank lines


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
            "Run it with `pytest evals`. To record the replies once, which costs money, set\n"
            f"{provider.key} and TRIALKIT_RECORD=1, and run it. Commit `evals/cassette.json`.\n"
            "Recording again replaces the cassette with the replies of the new run.\n"
        )
    else:
        use = (
            "An example eval of a model call. Every run calls the model, which costs money.\n\n"
            f"Run it with `pytest evals` and {provider.key} set.\n"
        )
    return f'"""{use}Replace `classify` with the function that your app evaluates.\n"""'


def _imports(provider: _Provider, *, replay: bool) -> str:
    judge = f"from trialkit.judge import ModelMessage, ModelRequest, {provider.factory}"
    plugin = "from trialkit.pytest import RunFixture, describe_eval, eval_case"
    if replay:
        return (
            "import os\n"
            "from pathlib import Path\n\n"
            f"{judge}\n"
            "from trialkit.judge.http import urllib_transport\n"
            f"{plugin}\n"
            "from trialkit.replay import (\n"
            "    Cassette,\n"
            "    read_cassette,\n"
            "    recording_http,\n"
            "    replay_http,\n"
            "    write_cassette,\n"
            ")"
        )
    return f"import os\n\n{judge}\n{plugin}"


def _setup(provider: _Provider, *, replay: bool) -> str:
    if replay:
        client = provider.client.removesuffix(")") + "    transport=transport,\n)"
        return (
            'RECORD = os.environ.get("TRIALKIT_RECORD") == "1"'
            "  # records model calls: costs money\n"
            f'API_KEY = os.environ.get("{provider.key}") if RECORD else "replay"\n'
            "if not API_KEY:\n"
            f'    raise RuntimeError("A recording needs {provider.key}.")\n\n'
            f"{_cassette()}\n\n"
            f"{client}\n"
            'LABEL = client.id if RECORD else f"replay:{client.id}"'
        )
    return (
        f'API_KEY = os.environ.get("{provider.key}")\n'
        "if not API_KEY:\n"
        f'    raise RuntimeError("A live run needs {provider.key}.")\n\n'
        f"{provider.client}"
    )


def _cassette() -> str:
    """One versioned cassette for the eval module, as in the TypeScript template."""
    return (
        'PATH = Path(__file__).parent / "cassette.json"\n'
        "cassette: Cassette = [] if RECORD or not PATH.exists() else read_cassette(PATH)\n"
        "transport = (\n"
        "    recording_http(\n"
        "        urllib_transport,\n"
        "        cassette,\n"
        "        save=lambda rows: write_cassette(PATH, rows),\n"
        "    )\n"
        "    if RECORD\n"
        '    else replay_http(cassette, hint="Run with TRIALKIT_RECORD=1 to record it.")\n'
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
