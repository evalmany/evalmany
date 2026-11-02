import type OpenAI from 'openai';

const CATEGORIES = ['billing', 'bug', 'account', 'other'] as const;

export interface Classification {
  category: (typeof CATEGORIES)[number];
  /** One sentence that states the problem of the customer. */
  summary: string;
}

const PROMPT = [
  'You triage customer support tickets.',
  `Reply with JSON. "category" is one of: ${CATEGORIES.join(', ')}.`,
  '"summary" is one sentence that states the problem of the customer.',
  'Use only facts that the ticket states. Add no cause, no number and no promise.',
].join('\n');

const SCHEMA = {
  type: 'object',
  properties: { category: { type: 'string', enum: CATEGORIES }, summary: { type: 'string' } },
  required: ['category', 'summary'],
  additionalProperties: false,
};

/**
 * Asks the model for the category of a support ticket and a one-sentence summary of it. A reply that
 * is not a classification throws, because the app must not guess. In an eval, the trial then ends in
 * `fail`, not in `error`: the reply is what the eval measures. A server error ends it in `error`.
 */
export async function classify(
  client: OpenAI,
  model: string,
  ticket: string,
  signal?: AbortSignal,
): Promise<Classification> {
  const completion = await client.chat.completions.create(
    {
      model,
      messages: [
        { role: 'system', content: PROMPT },
        { role: 'user', content: ticket },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'classification', strict: true, schema: SCHEMA },
      },
    },
    { signal },
  );
  const reply = completion.choices[0]?.message.content ?? '';
  try {
    const { category, summary } = JSON.parse(reply);
    if (CATEGORIES.includes(category) && typeof summary === 'string') return { category, summary };
  } catch {
    // The reply is not JSON. The error below shows it.
  }
  throw new Error(`The reply is not a classification: ${JSON.stringify(reply)}`);
}
