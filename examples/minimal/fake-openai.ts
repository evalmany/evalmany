import OpenAI from 'openai';

/**
 * A real `OpenAI` client whose `fetch` never leaves the process. The SDK and the app code run;
 * only the network is fake. `answer` gets the last message of the request and returns the reply.
 */
export function fakeOpenAI(answer: (message: string) => string): OpenAI {
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body));
    const message = { role: 'assistant', content: answer(messages.at(-1).content) };
    return Response.json({
      id: 'fake',
      object: 'chat.completion',
      created: 0,
      model: 'fake',
      choices: [{ index: 0, finish_reason: 'stop', message }],
    });
  };
  return new OpenAI({ apiKey: 'fake', baseURL: 'http://fake.invalid/v1', fetch, maxRetries: 0 });
}
