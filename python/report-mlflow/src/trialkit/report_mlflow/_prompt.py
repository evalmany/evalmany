"""Reads a prompt from the MLflow Prompt Registry.

This is the Python twin of `prompt.ts` in `@trialkit/report-mlflow`.
"""

from __future__ import annotations

import json
import re
from typing import Any, TypedDict

from trialkit.core.internal import (
    json_problem,
    read_json_int,
    valid_json_syntax,
    whole_number,
)
from trialkit.core.util import describe_value, is_plain_object

from ._api import MAX_VERSION, MlflowApi, ModelVersion, Token, _reject_constant
from ._connection import DEFAULT_REQUEST_TIMEOUT_MS, check_connection, check_text
from ._http import Transport

# MLflow keeps a prompt as a registered model. Each version of it is a model version that has these
# tags (`mlflow/prompt/constants.py`). The REST API has no endpoints that are only for prompts.
_IS_PROMPT = "mlflow.prompt.is_prompt"
_TEMPLATE = "mlflow.prompt.text"
_KIND = "_mlflow_prompt_type"
_JSON_TOKEN = re.compile(r'"(?:[^"\\]|\\.)*"|[^ \t\r\n]')


class Prompt(TypedDict):
    """One version of a prompt in the MLflow Prompt Registry.

    It is a plain `dict` of JSON values, so it can go in the `config` of a run.
    """

    # The text of a text prompt, or the messages of a chat prompt: dicts with a "role" and a
    # "content". The `{{variable}}` placeholders are in it, as MLflow stores them.
    template: str | list[dict[str, Any]]
    # The version number. When you load by alias, it is the version that the alias pointed to.
    version: int
    # `prompts:/<name>/<version>`: the URI that MLflow gives this version.
    uri: str


async def load_prompt(  # noqa: PLR0913 - the options of the prompt and of the connection
    *,
    host: str,
    name: str,
    alias: str | None = None,
    version: int | None = None,
    token: Token | None = None,
    request_timeout_ms: int | None = DEFAULT_REQUEST_TIMEOUT_MS,
    transport: Transport | None = None,
) -> Prompt:
    """Reads one version of a prompt from the MLflow Prompt Registry of an open-source tracking
    server, by version number or by alias.

    It returns the template, the number of the version that it loaded and the MLflow URI of that
    version, so that a run can record which prompt it ran: an alias can move to another version,
    but a version never changes. It uses only the standard library.

    Give `name` and exactly one of `alias` and `version`. The options are checked before any
    request: a wrong option raises a `TypeError`, or a `ValueError` for a `version` or a
    `request_timeout_ms` out of range. A request that fails raises an `InfrastructureError`, for
    example for a version that does not exist (the status is 404). A name that is a model and not
    a prompt, and a version that has no template, raise a `RuntimeError`.

    - `host`: the URL of the tracking server, for example `http://localhost:5000`. It has no user
      name, no password, no query and no fragment. It may have a path, for a server behind a proxy.
      It is ASCII: write a host name in punycode and percent-encode a path.
    - `name`: the name of the prompt in the registry.
    - `alias`: an alias of the prompt, such as `production`. MLflow reserves `latest` for the
      highest version.
    - `version`: the version number, an integer from 1.
    - `token`, `request_timeout_ms` and `transport`: as for `mlflow_reporter`.
    """
    who = "load_prompt"
    if (alias is None) == (version is None):
        raise TypeError(f"{who} needs exactly one of alias or version")
    prompt_name = check_text(name, "name", who)
    lookup = _check_version(version, who) if alias is None else check_text(alias, "alias", who)
    connection = check_connection(
        who,
        host=host,
        token=token,
        request_timeout_ms=request_timeout_ms,
        transport=transport,
    )

    api = MlflowApi(connection.base, connection.token, connection.transport, connection.timeout_ms)
    if isinstance(lookup, int):
        found = await api.model_version(prompt_name, lookup)
    else:
        found = await api.model_version_by_alias(prompt_name, lookup)
    return _prompt_of(prompt_name, found)


def _check_version(version: object, who: str) -> int:
    number = whole_number(version)
    if number is None or not 1 <= number <= MAX_VERSION:
        raise ValueError(f"{who}: version must be an integer from 1, got {describe_value(version)}")
    return number


def _prompt_of(name: str, found: ModelVersion) -> Prompt:
    """The prompt that a model version holds. Raises when the version is no prompt."""
    if found.tags.get(_IS_PROMPT, "").lower() != "true":
        raise RuntimeError(
            f"mlflow: {describe_value(name)} is registered as a model, not as a prompt"
        )
    shown = f"version {found.version} of {describe_value(name)}"
    text = found.tags.get(_TEMPLATE)
    if text is None:
        raise RuntimeError(f"mlflow: {shown} has no template (no tag {_TEMPLATE})")
    prompt: Prompt = {
        "template": _messages_of(text, shown) if found.tags.get(_KIND) == "chat" else text,
        "version": found.version,
        "uri": f"prompts:/{name}/{found.version}",
    }
    problem = json_problem(prompt, 2, canonical=True)  # The enclosing event and config objects.
    if problem is not None:
        raise RuntimeError(f"mlflow: {shown} cannot be stored in run config: {problem}")
    return prompt


def _messages_of(text: str, shown: str) -> list[dict[str, Any]]:
    """The messages of a chat prompt, which MLflow stores as the JSON text of a list."""
    try:
        messages = json.loads(text, parse_constant=_reject_constant, parse_int=read_json_int)
    except (ValueError, RecursionError) as error:
        # The decoder may reach its stack limit before it can check syntax and message shape.
        if (
            isinstance(error, RecursionError)
            and valid_json_syntax(text)
            and _has_message_shape(text)
        ):
            raise RuntimeError(
                f"mlflow: {shown} chat template exceeds Python's JSON decoder nesting limit"
            ) from None
        # Text that is not JSON is the same problem as JSON that is no list of messages.
        messages = None
    if isinstance(messages, list) and all(is_plain_object(message) for message in messages):
        return messages
    raise RuntimeError(
        f"mlflow: {shown} is a chat prompt, but its template is not a list of messages"
    )


def _has_message_shape(text: str) -> bool:
    """On valid JSON, check only the outer array and the kinds of its items."""
    depth = 0
    for token in _JSON_TOKEN.finditer(text):
        char = text[token.start()]
        if (depth == 0 and char != "[") or (depth == 1 and char not in "{,]"):
            return False
        if char in "[{":
            depth += 1
        elif char in "]}":
            depth -= 1
    return True
