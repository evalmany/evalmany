import type OpenAI from 'openai';
import type { Config } from './db.ts';

/** The reply of the model: a JSON object in the shape of the response schema of the config. */
export type Reply = Record<string, unknown>;

/**
 * Asks the model about a support ticket. The config decides the whole request (the model, the
 * effort, both prompts and the response schema); the ticket only fills `{{ticket}}` in the first
 * prompt. The app calls it with `readConfig(PRODUCTION)`. A reply that is not a JSON object throws,
 * because the app must not guess. In an eval, the trial then ends in `fail`, not in `error`: the
 * reply is what the eval measures. A server error ends it in `error`.
 */
export async function classify(
  client: OpenAI,
  config: Config,
  ticket: string,
  signal?: AbortSignal,
): Promise<Reply> {
  const completion = await client.chat.completions.create(
    {
      model: config.model,
      reasoning_effort: config.effort,
      messages: [
        { role: 'system', content: config.systemPrompt },
        // A function: a string would read `$&` in the ticket as a replacement pattern.
        { role: 'user', content: config.firstPrompt.replace('{{ticket}}', () => ticket) },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'reply', strict: true, schema: config.responseSchema },
      },
    },
    { signal },
  );
  return parseReply(completion.choices[0]?.message.content ?? '');
}

function parseReply(text: string): Reply {
  try {
    const reply: unknown = JSON.parse(text);
    if (typeof reply === 'object' && reply !== null && !Array.isArray(reply)) return reply as Reply;
  } catch {
    // The reply is not JSON. The error below shows it.
  }
  throw new Error(`The reply is not a JSON object: ${JSON.stringify(text)}`);
}
