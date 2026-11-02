import type OpenAI from 'openai';

// The order is the rule for a ticket that fits more than one category: the first one wins.
const CATEGORIES = ['billing', 'account', 'bug', 'other'] as const;

export type Category = (typeof CATEGORIES)[number];

export interface Classification {
  category: Category;
  /** One sentence, in English, that states each problem of the customer. */
  summary: string;
}

const PROMPT = [
  'You triage customer support tickets for a file-sharing app.',
  'Reply with JSON. "category" is one of:',
  '- billing: a charge, a refund, an invoice, a price or a payment method.',
  '- account: login, password, profile, team members or the plan.',
  '- bug: an error, a crash or a wrong result in the app.',
  '- other: praise, a feature request, a question about how to use the app, or anything else.',
  `Choose the category of the problem that the customer wants solved. When a ticket states two problems, or one problem fits two categories, use the first of these: ${CATEGORIES.join(', ')}.`,
  '"summary" is one sentence in English that states each problem of the customer in neutral words.',
  'Add nothing that the ticket does not say.',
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
