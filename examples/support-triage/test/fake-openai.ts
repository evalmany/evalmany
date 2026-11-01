// A fake OpenAI-compatible backend: a real `OpenAI` client whose `fetch` never leaves the process.
// The app's request builder, the SDK and the reply parser all run; only the HTTP call is fake.
import OpenAI from 'openai';
import type { Fetch } from '../src/model.ts';

export interface FakeReply {
  /** The assistant message content; `null` for an empty reply. */
  content: string | null;
  usage?: { inputTokens: number; outputTokens: number };
  /** HTTP status. Default 200. Use 500 or 429 to test error handling. */
  status?: number;
}

export interface ChatRequestBody {
  model: string;
  messages: { role: string; content: string }[];
  [key: string]: unknown;
}

/** A `fetch` that answers each chat completion request with `respond(body)`. */
export function fakeFetch(respond: (body: ChatRequestBody) => FakeReply): Fetch {
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as ChatRequestBody;
    const { content, usage, status = 200 } = respond(body);
    const payload =
      status === 200
        ? {
            id: 'fake',
            object: 'chat.completion',
            created: 0,
            model: body.model,
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
            usage: {
              prompt_tokens: usage?.inputTokens ?? 0,
              completion_tokens: usage?.outputTokens ?? 0,
              total_tokens: (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0),
            },
          }
        : { error: { message: content ?? `fake error ${status}` } };
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
}

/** Builds a client that answers each chat completion request with `respond(body)`. */
export function fakeOpenAI(respond: (body: ChatRequestBody) => FakeReply): OpenAI {
  const fetch = fakeFetch(respond);
  return new OpenAI({ apiKey: 'fake', baseURL: 'http://fake.invalid/v1', fetch, maxRetries: 0 });
}
