import type OpenAI from 'openai';

export const CATEGORIES = ['billing', 'account', 'bug', 'feature_request', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Triage {
  category: Category;
  /** 1 = urgent (outage, security, data loss) … 4 = low (question, idea). */
  priority: 1 | 2 | 3 | 4;
  summary: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/** The prompt is versioned data: change `version` when you change `system`. Evals record both. */
export const TRIAGE_PROMPT = {
  id: 'triage',
  version: '4',
  system: [
    'You triage customer support tickets for a SaaS invoicing product.',
    'Categories: billing (charges, refunds, invoices, plans), account (login, access, profile, deletion),',
    'bug (the product behaves wrongly), feature_request (asks for something new), other.',
    'A product feature that stops working or shows wrong data is a bug, also when it is about invoices',
    '(for example, invoices that are not sent, or wrong totals). Billing is about what the customer pays us.',
    'Priority: 1 = outage, security issue or data loss; 2 = a customer is blocked or charged wrongly;',
    '3 = degraded but a workaround exists; 4 = question or idea.',
    'Summarize the ticket in at most 12 words. State only what the ticket says: add no cause,',
    'no conclusion and no number of your own.',
  ].join('\n'),
} as const;

const TRIAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['category', 'priority', 'summary'],
  properties: {
    category: { type: 'string', enum: CATEGORIES },
    priority: { type: 'integer', enum: [1, 2, 3, 4] },
    summary: { type: 'string' },
  },
} as const;

/** The exact request that production sends. */
export function triageRequest(ticket: string, model: string) {
  return {
    model,
    temperature: 0,
    messages: [
      { role: 'system' as const, content: TRIAGE_PROMPT.system },
      { role: 'user' as const, content: ticket },
    ],
    response_format: {
      type: 'json_schema' as const,
      json_schema: { name: 'triage', strict: true, schema: TRIAGE_SCHEMA },
    },
  };
}

/**
 * Strict parse: a reply that is not a valid triage throws, because the app must not guess. In an eval
 * the trial then ends in `fail`, not in `error`: the reply is what the eval measures, so it counts
 * against the pass rate. A server error or a timeout ends it in `error`.
 */
export function parseTriage(content: string | null | undefined): Triage {
  if (!content) throw new Error('triage: empty model reply');
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new Error(`triage: reply is not JSON: ${content.slice(0, 80)}`);
  }
  if (typeof value !== 'object' || value === null)
    throw new Error('triage: reply is not an object');
  const { category, priority, summary } = value as Record<string, unknown>;
  if (!CATEGORIES.includes(category as Category))
    throw new Error(`triage: unknown category ${String(category)}`);
  if (![1, 2, 3, 4].includes(priority as number))
    throw new Error(`triage: invalid priority ${String(priority)}`);
  if (typeof summary !== 'string') throw new Error('triage: summary is not a string');
  return { category: category as Category, priority: priority as Triage['priority'], summary };
}

export interface TriageOptions {
  client: OpenAI;
  model: string;
  signal?: AbortSignal;
}

/** Triages one ticket. Production code and the eval call this same function. */
export async function triageTicket(
  ticket: string,
  { client, model, signal }: TriageOptions,
): Promise<{ triage: Triage; usage: TokenUsage }> {
  const completion = await client.chat.completions.create(triageRequest(ticket, model), { signal });
  return {
    triage: parseTriage(completion.choices[0]?.message.content),
    usage: {
      inputTokens: completion.usage?.prompt_tokens ?? 0,
      outputTokens: completion.usage?.completion_tokens ?? 0,
    },
  };
}
