// Fixed chat text for the local server. These strings are the whole assistant reply.
// They are not the output of a hosted model.

/** The prompt whose two replies show recording order and the 404 for a third call. */
export const CYCLE_PROMPT = 'cycle';

/** A second prompt, so its replies keep their own count. */
export const OTHER_PROMPT = 'other';

/** A prompt the recording never sends. Replay answers 404. */
export const MISSING_PROMPT = 'missing';

export const CYCLE_REPLIES = ['recorded-cycle-1', 'recorded-cycle-2'] as const;

export const OTHER_REPLIES = ['recorded-other-1', 'recorded-other-2'] as const;

/** The model field the client sends. It names no hosted model. */
export const MODEL = 'local-reply';

/** The last user message in a chat-completions body, when that body has one. */
export function userPrompt(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const { messages } = body;
  if (!Array.isArray(messages)) return undefined;
  let prompt: string | undefined;
  for (const message of messages) {
    if (!isRecord(message)) continue;
    const { role, content } = message;
    if (role === 'user' && typeof content === 'string') prompt = content;
  }
  return prompt;
}

/** The `model` string of a chat-completions body. */
export function modelName(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const { model } = body;
  return typeof model === 'string' && model !== '' ? model : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
