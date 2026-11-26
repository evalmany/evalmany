# The model module of the metric recipe calibration

The person who runs [the calibration](README.md) supplies a module. Export exactly one of `model` and `decisions`, plus flat, non-secret `settings`. The tests execute the JavaScript and Python blocks against fake HTTP transports; they make no paid call.

## Text model through OpenRouter

Export `model` and `settings`. `settings` is a flat JSON object of the non-secret provider settings; its optional `temperature` (`null` means none) also goes to each judge. Return `usage.cost` and `usage.reasoningTokens` from the reply: OpenRouter gives both, and the report then holds the dollars and the hidden tokens of the run. Return text only for a finished reply: one that does not end with `stop` (`length` when the output limit cut it) is no verdict, so the module raises an infrastructure error with the reason of the provider, and the case is in `errors` of the report, where a cut reply would otherwise show as "not valid JSON". `JUDGE_MAX_TOKENS` sets the output limit, 500 by default; the module refuses a value that is no positive integer when it loads. IFEval ran at 1000 for Haiku; DeepSeek's first 2000-token judge did not finish 3 of 170 holdout replies, but its 8000-token rerun completed holdout. Development still completed only 33 of 34: `ifeval-3114-anthropic-claude-haiku-5-5` exceeded 8000 tokens on a request for at least 900 words.

**The provider pin.** OpenRouter routes a model to about 50 providers that differ in precision, price and the parameters that they accept, so the default routing would mix them and change verdicts between runs. The module sends `provider: { order: [...], allow_fallbacks: false, require_parameters: true }`: DeepSeek goes to `deepinfra/fp8` (fp8, structured output, `temperature`, `reasoning`, `seed`) and Haiku to `anthropic`. No endpoint of Haiku takes `temperature`, so its `settings.temperature` is `null`. A reply that came from another provider shows in `replyModels` of the report, because the module writes the provider that answered into `model`. To measure the provider effect, run 100 holdout items through a second provider.

Choose `haiku-vertex` to pin the same Haiku model to `google-vertex/global`: Anthropic-endpoint moderation blocked two XSTest holdout requests, and Bedrock routing refused structured outputs. Both blocks retry only HTTP 429, up to 5 retries (6 attempts), honoring `Retry-After` seconds or an HTTP date; without a valid header they wait 2, 4, 8, 16 and 32 seconds. Other HTTP errors fail without a retry.

Before waiting for a retry, the JavaScript module cancels the 429 response body and the Python module closes the `HTTPError` response. This releases the connection before the next request.

Copy the blocks below to `eval-results/judge.mjs` or `eval-results/judge.py`.

```js
// eval-results/judge.mjs
import { fromFunction, infrastructureError } from '@trialkit/core';
import { describeValue } from '@trialkit/core/util';

const MODELS = {
  deepseek: { id: 'deepseek/deepseek-v4.1-flash-1017', provider: 'deepinfra/fp8', temperature: 0 },
  haiku: { id: 'anthropic/claude-haiku-5.5', provider: 'anthropic', temperature: null },
  'haiku-vertex': {
    id: 'anthropic/claude-haiku-5.5',
    provider: 'google-vertex/global',
    temperature: null,
  },
};
const choice = MODELS[process.env.JUDGE ?? 'deepseek'];
if (!choice)
  throw new Error(`JUDGE must be deepseek, haiku or haiku-vertex, got ${process.env.JUDGE}`);
// 500 for most recipes; IFEval needs more, because its reasons quote long answers.
const limit = process.env.JUDGE_MAX_TOKENS ?? '500';
if (!/^[0-9]+$/.test(limit) || Number(limit) < 1) {
  throw new Error(`JUDGE_MAX_TOKENS must be a positive integer, got ${describeValue(limit)}`);
}
const MAX_OUTPUT_TOKENS = Number(limit);

export const settings = {
  temperature: choice.temperature,
  provider: choice.provider,
  reasoning_effort: 'none',
  max_tokens: MAX_OUTPUT_TOKENS,
};
export const model = fromFunction(`openrouter:${choice.id}`, async (request, signal) => {
  let response;
  for (let attempt = 0; ; attempt++) {
    response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal,
      headers: {
        authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: choice.id,
        messages: request.messages,
        temperature: request.temperature,
        max_tokens: MAX_OUTPUT_TOKENS,
        reasoning: { effort: 'none' },
        provider: { order: [choice.provider], allow_fallbacks: false, require_parameters: true },
        response_format: {
          type: 'json_schema',
          json_schema: { ...request.jsonSchema, strict: true },
        },
      }),
    });
    if (response.status !== 429 || attempt === 5) break;
    const retryAfter = response.headers.get('retry-after');
    let wait = retryAfter === null || retryAfter.trim() === '' ? Number.NaN : Number(retryAfter);
    if (Number.isNaN(wait)) {
      wait = Math.max(0, (Date.parse(retryAfter ?? '') - Date.now()) / 1000);
    }
    if (!Number.isFinite(wait) || wait < 0) wait = 2 ** (attempt + 1);
    await response.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
  if (!response.ok) throw new Error(`OpenRouter ${response.status}: ${await response.text()}`);
  const body = await response.json();
  const [first] = body.choices;
  // A reply cut at the token limit is not a verdict: it is an infrastructure error.
  if (first.finish_reason !== 'stop') {
    throw infrastructureError(`OpenRouter reply ended with ${first.finish_reason}`);
  }
  return {
    text: first.message.content,
    // The provider that answered, so that `replyModels` of a report shows a provider that changed.
    model: `${body.model} via ${body.provider}`,
    usage: {
      inputTokens: body.usage.prompt_tokens,
      outputTokens: body.usage.completion_tokens,
      reasoningTokens: body.usage.completion_tokens_details?.reasoning_tokens,
      cost: body.usage.cost,
    },
  };
});
```

```python
# eval-results/judge.py
import asyncio
import json
import math
import os
import time
import urllib.error
import urllib.request
from email.utils import parsedate_to_datetime
from typing import Any

from trialkit.core import InfrastructureError, TokenUsage
from trialkit.core.util import describe_value
from trialkit.judge import ModelReply, ModelRequest, from_function

MODELS = {
    "deepseek": ("deepseek/deepseek-v4.1-flash-1017", "deepinfra/fp8", 0),
    "haiku": ("anthropic/claude-haiku-5.5", "anthropic", None),
    "haiku-vertex": ("anthropic/claude-haiku-5.5", "google-vertex/global", None),
}
choice = os.environ.get("JUDGE", "deepseek")
if choice not in MODELS:
    raise ValueError(f"JUDGE must be deepseek, haiku or haiku-vertex, got {choice!r}")
MODEL, PROVIDER, TEMPERATURE = MODELS[choice]
# 500 for most recipes; IFEval needs more, because its reasons quote long answers.
limit = os.environ.get("JUDGE_MAX_TOKENS", "500")
if not (limit.isascii() and limit.isdigit() and int(limit) > 0):
    raise ValueError(f"JUDGE_MAX_TOKENS must be a positive integer, got {describe_value(limit)}")
MAX_OUTPUT_TOKENS = int(limit)

settings = {
    "temperature": TEMPERATURE,
    "provider": PROVIDER,
    "reasoning_effort": "none",
    "max_tokens": MAX_OUTPUT_TOKENS,
}


def post(body: dict[str, Any]) -> dict[str, Any]:
    http = urllib.request.Request(
        "https://openrouter.ai/api/v1/chat/completions",
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {os.environ['OPENROUTER_API_KEY']}",
            "Content-Type": "application/json",
        },
    )
    attempt = 0
    while True:
        try:
            with urllib.request.urlopen(http, timeout=120) as response:
                return json.load(response)  # type: ignore[no-any-return]
        except urllib.error.HTTPError as error:
            if error.code != 429 or attempt == 5:
                raise
            retry_after = error.headers.get("Retry-After")
            wait = math.nan
            if retry_after is not None:
                try:
                    wait = float(retry_after)
                except ValueError:
                    try:
                        wait = max(
                            0.0, parsedate_to_datetime(retry_after).timestamp() - time.time()
                        )
                    except (TypeError, ValueError, OverflowError):
                        pass
            if not math.isfinite(wait) or wait < 0:
                wait = 2 ** (attempt + 1)
            error.close()
            time.sleep(wait)
            attempt += 1


async def generate(request: ModelRequest) -> ModelReply:
    body: dict[str, Any] = {
        "model": MODEL,
        "messages": [{"role": item.role, "content": item.content} for item in request.messages],
        "max_tokens": MAX_OUTPUT_TOKENS,
        "reasoning": {"effort": "none"},
        "provider": {"order": [PROVIDER], "allow_fallbacks": False, "require_parameters": True},
        "response_format": {
            "type": "json_schema",
            "json_schema": {**request.json_schema, "strict": True},
        },
    }
    if request.temperature is not None:
        body["temperature"] = request.temperature
    reply = await asyncio.to_thread(post, body)
    first = reply["choices"][0]
    # A reply cut at the token limit is not a verdict: it is an infrastructure error.
    if first.get("finish_reason") != "stop":
        raise InfrastructureError(f"OpenRouter reply ended with {first.get('finish_reason')}")
    usage = reply["usage"]
    details = usage.get("completion_tokens_details") or {}
    return ModelReply(
        text=first["message"]["content"],
        # The provider that answered, so that `replyModels` of a report shows a provider that changed.
        model=f"{reply['model']} via {reply.get('provider')}",
        usage=TokenUsage(
            input_tokens=usage["prompt_tokens"],
            output_tokens=usage["completion_tokens"],
            reasoning_tokens=details.get("reasoning_tokens"),
            cost=usage.get("cost"),
        ),
    )


model = from_function(f"openrouter:{MODEL}", generate)
```

## TypeSafe decision module

Set `TYPESAFE_API_KEY` and `DECISION_MODEL` (the TypeSafe model id) in your shell. Copy one block below to your module. The application reads the environment; `typesafeDecisions` / `typesafe_decisions` reads none.

```js
// eval-results/typesafe.mjs
import { typesafeDecisions } from '@trialkit/judge/typesafe';

export const settings = {};
export const decisions = typesafeDecisions({
  apiKey: process.env.TYPESAFE_API_KEY,
  model: process.env.DECISION_MODEL,
});
```

```python
# eval-results/typesafe.py
import os

from trialkit.judge import typesafe_decisions

settings: dict[str, str] = {}
decisions = typesafe_decisions(
    api_key=os.environ["TYPESAFE_API_KEY"],
    model=os.environ["DECISION_MODEL"],
)
```

## OpenAI Decisions module

Set `OPENAI_API_KEY` and `DECISION_MODEL` (the OpenAI Decisions model id). These modules use bounded decision questions, not generated text.

```js
// eval-results/openai-decisions.mjs
import { openaiDecisions } from '@trialkit/judge/openai';

export const settings = {};
export const decisions = openaiDecisions({
  apiKey: process.env.OPENAI_API_KEY,
  model: process.env.DECISION_MODEL,
});
```

```python
# eval-results/openai_decisions.py
import os

from trialkit.judge import openai_decisions

settings: dict[str, str] = {}
decisions = openai_decisions(
    api_key=os.environ["OPENAI_API_KEY"],
    model=os.environ["DECISION_MODEL"],
)
```

Use `--fixtures` folders containing only recipes with decision question sets. `preference` has no decision path, so the default fictional folder is refused. See [decision calibration](../../spec/calibration.md#decision-recipe-runs) for the freeze, probabilities, confidence and usage fields. Do not put keys in `settings`. Decision cost is unknown unless the client reports it.
