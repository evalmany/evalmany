import type OpenAI from 'openai';

export const CATEGORIES = ['billing', 'bug', 'account', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];

/** Asks the model for the category of a support ticket. Throws when the reply is not a category. */
export async function classify(client: OpenAI, model: string, ticket: string): Promise<Category> {
  const completion = await client.chat.completions.create({
    model,
    messages: [
      {
        role: 'system',
        content: `Reply with one word, the ticket category: ${CATEGORIES.join(', ')}.`,
      },
      { role: 'user', content: ticket },
    ],
  });
  const reply = completion.choices[0]?.message.content?.trim().toLowerCase();
  const category = CATEGORIES.find((c) => c === reply);
  if (!category) throw new Error(`The reply is not a category: ${JSON.stringify(reply)}`);
  return category;
}
