"""What the Python code blocks of the docs assume that the reader's app has.

`check-doc-code-python.mjs` type-checks each block with mypy. A block gets `from doc_code_prelude
import <names>` for each name of `__all__` that it uses and does not define. Declare a name here
only when no package exports it: a name that a package exports belongs in an import in the doc. A
module of the app that a doc imports (`classify`, `triage_eval`) is a file of this folder. Mypy
reads these files, and nothing runs them.
"""

from typing import Any, cast

from trialkit.core import Span
from trialkit.core.adapter import EvalTestContext
from trialkit.judge import Conversation, ModelClient
from trialkit.judge.generate import GeneratedCases

__all__ = [
    "conversation",
    "model",
    "question",
    "reply",
    "result",
    "run",
    "score",
    "seed",
    "spans",
    "task",
]

# The body of a test gets `run` and `score` from its context, so they have the types of its methods.
_test = cast("EvalTestContext", None)
run = _test.run
score = _test.score

# The model of a judge: `from_function` or `openai_model` makes one.
model: ModelClient

# What an agent test knows: the request, the reply of the app, the conversation and its spans.
question: str
reply: dict[str, Any]
task: str
seed: Conversation
conversation: Conversation
spans: list[Span]

# The rows that `generate_cases` returned.
result: GeneratedCases
