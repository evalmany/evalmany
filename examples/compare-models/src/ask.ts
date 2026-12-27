import { infrastructureError } from '@evalmany/core';
import type OpenAI from 'openai';

const PROMPT =
  'You answer the questions of the support team of a file-sharing app. Reply with the answer only, in the form that the question asks for. Do not explain.';

export interface Answer {
  /** The reply of the model. */
  text: string;
  /** The model that served the request. A router names the model that it picked. */
  servedModel: string;
  /** What OpenRouter charged for the request, in US dollars. */
  costUsd: number;
}

/**
 * Asks the model one question. The answer comes with the model that served the request and the
 * price of the request, because a router picks the model, and an app that uses one wants to log
 * both. A reply without a price throws an infrastructure error: the provider left out its metadata,
 * which says nothing about the answer, so the trial ends in `error`, not `fail`, and the comparison
 * script fails for the case instead of counting a right answer as wrong.
 */
export async function ask(
  client: OpenAI,
  model: string,
  question: string,
  signal?: AbortSignal,
): Promise<Answer> {
  const completion = await client.chat.completions.create(
    {
      model,
      messages: [
        { role: 'system', content: PROMPT },
        { role: 'user', content: question },
      ],
    },
    { signal },
  );
  // OpenRouter adds the price to `usage`. The types of the SDK do not have it.
  const { usage } = completion;
  const costUsd = usage && 'cost' in usage ? usage.cost : undefined;
  if (typeof costUsd !== 'number') {
    throw infrastructureError(`The reply has no usage.cost: ${JSON.stringify(usage)}`);
  }
  const text = (completion.choices[0]?.message.content ?? '').trim();
  return { text, servedModel: completion.model, costUsd };
}
