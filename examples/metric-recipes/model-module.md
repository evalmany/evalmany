# The model module of the metric recipe calibration

The person who runs [the calibration](README.md) supplies a module. Export exactly one of `model` and `decisions`, plus flat, non-secret `settings`. A decision run can put `threshold` in `settings`. The tests execute the JavaScript and Python blocks against fake HTTP transports; they make no paid call.

## Text model through OpenRouter

Export `model` and flat, non-secret `settings` (optional `temperature` in `settings` also goes to each judge; `null` omits it):

| Variable / rule    | Value                                                                                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `JUDGE`            | `deepseek` (default; pinned to `deepinfra/fp8`, `temperature: 0`), `haiku` (`anthropic`, `temperature: null`), or `haiku-vertex` (`google-vertex/global`, `temperature: null`; avoids Anthropic moderation 403s on XSTest and Bedrock structured-output refusals). |
| `JUDGE_MAX_TOKENS` | Positive integer output token limit, default `500` (IFEval used `1000` for Haiku; DeepSeek's `2000`-token run left 3 of 170 holdout replies unfinished, resolved at `8000`; dev still hit 33 of 34 on `ifeval-3114-anthropic-claude-haiku-5-5`).                   |
| Provider pin       | Sends `provider: { order, allow_fallbacks: false, require_parameters: true }` so OpenRouter does not mix providers between runs; writes the answering provider into `model` so `replyModels` exposes drift.                                                        |
| Finish & usage     | Rejects non-`stop` replies (such as `length`) as infrastructure errors instead of invalid JSON; returns `usage.cost` and `usage.reasoningTokens`.                                                                                                                  |
| Retries            | Retries HTTP 429 up to 5 times (honoring `Retry-After`, else 2/4/8/16/32 s backoff) after releasing the 429 response stream; other HTTP errors fail immediately.                                                                                                   |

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
/** The text model with an output token limit; `model` has the one of `settings`. */
export const modelWith = (maxTokens) =>
  fromFunction(`openrouter:${choice.id}`, async (request, signal) => {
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
          max_tokens: maxTokens,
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
export const model = modelWith(MAX_OUTPUT_TOKENS);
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

from trialkit.core import InfrastructureError, ModelClient, TokenUsage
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


async def generate(request: ModelRequest, max_tokens: int = MAX_OUTPUT_TOKENS) -> ModelReply:
    body: dict[str, Any] = {
        "model": MODEL,
        "messages": [{"role": item.role, "content": item.content} for item in request.messages],
        "max_tokens": max_tokens,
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


def make_model(max_tokens: int) -> ModelClient:
    """The text model with an output token limit; `model` has the one of `settings`."""

    async def limited(request: ModelRequest) -> ModelReply:
        return await generate(request, max_tokens)

    return from_function(f"openrouter:{MODEL}", limited)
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

A decision module may set `settings.threshold`, above 0 and at most 1 (default: the metric's, 0.5 except 0.55 for `answer-correctness` and 0.65 for `turn-relevance`): the value of the verdict (the weighted mean of its question values) at which a verdict metric passes. Label metrics ignore it. The [threshold command](README.md) sweeps it from a development report; put the pick into `settings`, and the freeze pins it.

The freeze records the effective threshold of each verdict recipe, so `settings = {}` pins the default of the day of development, and a later change of that default refuses holdout (`<id>: frozen threshold is <old> and the judge's is <new>`). To run at one threshold whatever the default, copy the module and set `settings` to `{ threshold: Number(process.env.THRESHOLD) }` (Python: `{"threshold": float(os.environ["THRESHOLD"])}`), then give each command its operating point: `THRESHOLD=0.5 node examples/metric-recipes/calibrate.ts ...`. [The published runs](results/README.md#wave-4-reproduction) name the value that each used.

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
