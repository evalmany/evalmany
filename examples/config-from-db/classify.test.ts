// `classify` builds its request from the config and the ticket, and from nothing else. The test gives
// the real SDK client a fake `fetch`, so no call leaves this process.
import OpenAI from 'openai';
import { expect, it } from 'vitest';
import { classify } from './src/classify.ts';
import type { Config } from './src/db.ts';

const config: Config = {
  model: 'some/model',
  effort: 'high',
  systemPrompt: 'Be brief.',
  firstPrompt: 'Ticket: {{ticket}} (end)',
  responseSchema: { type: 'object', properties: { category: { type: 'string' } } },
};

/** A client whose model replies with `content`, and the bodies of the requests that it sent. */
function fakeClient(content: string) {
  const requests: unknown[] = [];
  const client = new OpenAI({
    apiKey: 'test',
    baseURL: 'https://model.test/v1',
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({
        id: 'reply-1',
        object: 'chat.completion',
        created: 0,
        model: config.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
      });
    },
  });
  return { client, requests };
}

it('sends a request that the config and the ticket decide, and returns the reply', async () => {
  const { client, requests } = fakeClient('{"category":"bug"}');

  expect(await classify(client, config, 'It crashed.')).toEqual({ category: 'bug' });

  expect(requests).toEqual([
    {
      model: 'some/model',
      reasoning_effort: 'high',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Ticket: It crashed. (end)' },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'reply', strict: true, schema: config.responseSchema },
      },
    },
  ]);
});

it('sends a ticket as it is, also when it looks like a replacement pattern', async () => {
  const { client, requests } = fakeClient('{"category":"billing"}');

  await classify(client, config, "You took $& and $' from me.");

  expect(requests).toMatchObject([
    { messages: [{}, { content: "Ticket: You took $& and $' from me. (end)" }] },
  ]);
});

it.each(['', 'not JSON', '"billing"', '["billing"]', 'null'])(
  'throws a reply that is not a JSON object (%j), so that the trial fails',
  async (content) => {
    const { client } = fakeClient(content);

    await expect(classify(client, config, 'Hello')).rejects.toThrow(
      `The reply is not a JSON object: ${JSON.stringify(content)}`,
    );
  },
);
