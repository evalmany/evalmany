"""The text of the example eval, `evals/test_example_eval.py`.

All variants have the policy of the TypeScript example: `trials=3`, a majority verdict and no early
stop, so that the pass rates of two runs compare. `fake` cycles through canned replies. A real model
replays the cassettes of VCR.py unless `TRIALKIT_RECORD=1`, with the fixture of the recipe in
`python/pytest/README.md`. The label of a replay starts with `replay:`, so that `trialkit compare`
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
    header: str  # the header that carries the key: VCR.py must not record it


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
        header="authorization",
    ),
    "anthropic": _Provider(
        key="ANTHROPIC_API_KEY",
        factory="anthropic_model",
        client='client = anthropic_model(api_key=API_KEY, model="claude-haiku-5-5")',
        header="x-api-key",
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
    if replay:
        parts.insert(0, _cassette(provider))
    return f"{head}{_DEF}{_DEF.join(parts)}\n"


def _docstring(provider: _Provider, *, replay: bool) -> str:
    if replay:
        use = (
            "An example eval of a model call. It replays recorded replies and needs no key.\n\n"
            "Run it with `pytest evals`. To record the replies once, which costs money, set\n"
            f"{provider.key} and TRIALKIT_RECORD=1, and run it. Commit `evals/cassettes/`.\n"
            "Delete a cassette file to record that case again.\n"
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
            "from collections.abc import Iterator\n\n"
            "import pytest\n"
            "import vcr  # type: ignore[import-untyped]\n"
            f"{judge}\n{plugin}"
        )
    return f"import os\n\n{judge}\n{plugin}"


def _setup(provider: _Provider, *, replay: bool) -> str:
    if replay:
        return (
            'RECORD = os.environ.get("TRIALKIT_RECORD") == "1"'
            "  # records model calls: costs money\n"
            f'API_KEY = os.environ.get("{provider.key}") if RECORD else "replay"\n'
            "if not API_KEY:\n"
            f'    raise RuntimeError("A recording needs {provider.key}.")\n\n'
            f"{provider.client}\n"
            'LABEL = client.id if RECORD else f"replay:{client.id}"'
        )
    return (
        f'API_KEY = os.environ.get("{provider.key}")\n'
        "if not API_KEY:\n"
        f'    raise RuntimeError("A live run needs {provider.key}.")\n\n'
        f"{provider.client}"
    )


def _cassette(provider: _Provider) -> str:
    """The fixture of the README recipe: each test has its own cassette."""
    return (
        "@pytest.fixture(autouse=True)\n"
        "def cassette(request: pytest.FixtureRequest) -> Iterator[None]:\n"
        '    """Each test has its own cassette. Move this fixture to conftest.py to share it."""\n'
        "    recorder = vcr.VCR(\n"
        '        cassette_library_dir=str(request.path.parent / "cassettes"),\n'
        '        record_mode="once" if RECORD else "none",\n'
        f'        filter_headers=["{provider.header}"],\n'
        '        match_on=["method", "scheme", "host", "port", "path", "query", "body"],\n'
        "    )\n"
        '    with recorder.use_cassette(f"{request.node.name}.yaml"):\n'
        "        yield"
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
