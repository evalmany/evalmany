import { isInfrastructureError, type ModelMessage, type ModelRequest } from '@evalmany/core';
import OpenAI7 from 'openai';
import OpenAI4Min, { type ClientOptions as OpenAI4Options } from 'openai4-min';
import OpenAI5Min from 'openai5-min';
import OpenAI6 from 'openai6';
import OpenAI6Min from 'openai6-min';
import OpenAI7Min from 'openai7-min';
import { describe, expect, it } from 'vitest';
import { type OpenaiChatClient, type OpenaiModelOptions, openaiModel } from '../src/openai.js';
import {
  chatCompletion,
  completionWithContent,
  fakeFetch,
  jsonResponse,
  onlyRequest,
} from './fake-fetch.js';

interface Connection {
  apiKey?: string;
  baseURL?: string;
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

// The adapter takes the app's own client. The real SDK classes build every request; the return type
// also checks each installed major and floor against the structural client type.
const sdks: [name: string, connect: (connection: Connection) => OpenaiChatClient][] = [
  ['openai 7', (connection) => new OpenAI7({ apiKey: 'sk-test', maxRetries: 0, ...connection })],
  ['openai 6', (connection) => new OpenAI6({ apiKey: 'sk-test', maxRetries: 0, ...connection })],
  [
    'openai 7.0.0',
    (connection) => new OpenAI7Min({ apiKey: 'sk-test', maxRetries: 0, ...connection }),
  ],
  [
    'openai 6.0.0',
    (connection) => new OpenAI6Min({ apiKey: 'sk-test', maxRetries: 0, ...connection }),
  ],
  [
    'openai 5.0.0',
    (connection) => new OpenAI5Min({ apiKey: 'sk-test', maxRetries: 0, ...connection }),
  ],
  [
    'openai 4.55.0',
    (connection) =>
      new OpenAI4Min({
        apiKey: 'sk-test',
        maxRetries: 0,
        ...connection,
        // OpenAI 4 types its injected fetch as node-fetch; the fake uses web Fetch objects.
        fetch: connection.fetch as unknown as OpenAI4Options['fetch'],
      }),
  ],
];

const messages: ModelMessage[] = [
  { role: 'system', content: 'Grade the answer.' },
  { role: 'user', content: 'Is 2 + 2 equal to 4?' },
];
const verdictSchema = {
  name: 'verdict',
  schema: {
    type: 'object',
    properties: { pass: { type: 'boolean' }, reason: { type: 'string' } },
    required: ['pass', 'reason'],
    additionalProperties: false,
  },
};

describe.each(sdks)('openaiModel with %s', (_name, connect) => {
  it('sends a Chat Completions request with the messages, temperature and token limit', async () => {
    const { fetch, requests } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    await model.generate({ messages, temperature: 0.2, maxOutputTokens: 300 });

    const request = onlyRequest(requests);
    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(request.headers.get('authorization')).toBe('Bearer sk-test');
    expect(request.body).toStrictEqual({
      model: 'z-ai/glm-5.3-flash',
      messages,
      temperature: 0.2,
      max_completion_tokens: 300,
    });
  });

  it('sends the model and the messages only when the request sets nothing else', async () => {
    const { fetch, requests } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    await model.generate({ messages });

    expect(onlyRequest(requests).body).toStrictEqual({ model: 'z-ai/glm-5.3-flash', messages });
  });

  it('sends temperature 0, which is a value and not an absent setting', async () => {
    const { fetch, requests } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    await model.generate({ messages, temperature: 0 });

    expect(onlyRequest(requests).body).toMatchObject({ temperature: 0 });
  });

  it('sends role and content of each message and nothing else', async () => {
    const { fetch, requests } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });
    const withExtra = { role: 'user', content: 'hi', name: 'extra' } as const;

    await model.generate({ messages: [withExtra] });

    expect(onlyRequest(requests).body).toMatchObject({
      messages: [{ role: 'user', content: 'hi' }],
    });
  });

  it('uses max_tokens when the options ask for it', async () => {
    const { fetch, requests } = fakeFetch();
    const model = openaiModel({
      client: connect({ fetch }),
      model: 'z-ai/glm-5.3-flash',
      maxOutputTokensParam: 'max_tokens',
    });

    await model.generate({ messages, maxOutputTokens: 300 });

    expect(onlyRequest(requests).body).toStrictEqual({
      model: 'z-ai/glm-5.3-flash',
      messages,
      max_tokens: 300,
    });
  });

  it('asks for strict structured output and returns the parsed JSON next to the text', async () => {
    const content = '{"pass":true,"reason":"2 + 2 is 4"}';
    const { fetch, requests } = fakeFetch(() => jsonResponse(completionWithContent(content)));
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    const reply = await model.generate({ messages, jsonSchema: verdictSchema });

    expect(onlyRequest(requests).body).toStrictEqual({
      model: 'z-ai/glm-5.3-flash',
      messages,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'verdict', schema: verdictSchema.schema, strict: true },
      },
    });
    expect(reply).toStrictEqual({
      text: content,
      json: { pass: true, reason: '2 + 2 is 4' },
      model: 'z-ai/glm-5.3-flash-2026-10-01',
      usage: { inputTokens: 12, outputTokens: 5 },
    });
  });

  it('keeps the text and leaves json out when the structured reply is not JSON', async () => {
    const content = '```json\n{"pass":true}\n```';
    const { fetch } = fakeFetch(() => jsonResponse(completionWithContent(content)));
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    const reply = await model.generate({ messages, jsonSchema: verdictSchema });

    expect(reply.text).toBe(content);
    expect(reply).not.toHaveProperty('json');
  });

  it('returns a JSON value that is null as json, because it did parse', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(completionWithContent('null')));
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    const reply = await model.generate({ messages, jsonSchema: verdictSchema });

    expect(reply).toHaveProperty('json', null);
  });

  it('does not parse the text when the request has no JSON schema', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(completionWithContent('{"pass":true}')));
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    const reply = await model.generate({ messages });

    expect(reply.text).toBe('{"pass":true}');
    expect(reply).not.toHaveProperty('json');
  });

  it('rejects an empty reply with a diagnostic instead of returning empty text', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(completionWithContent(null)));
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    await expect(model.generate({ messages, jsonSchema: verdictSchema })).rejects.toThrow(
      'the reply has no text content',
    );
  });

  it('reports the model that answered, as the server names it', async () => {
    const { fetch } = fakeFetch(() =>
      jsonResponse(chatCompletion({ model: 'z-ai/glm-5.3-flash-snapshot' })),
    );
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    const reply = await model.generate({ messages });

    expect(reply.model).toBe('z-ai/glm-5.3-flash-snapshot');
  });

  it('maps prompt and completion tokens to input and output tokens', async () => {
    const { fetch } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    const reply = await model.generate({ messages });

    expect(reply.usage).toStrictEqual({ inputTokens: 12, outputTokens: 5 });
  });

  it('retains cached and reasoning tokens and provider cost', async () => {
    const { fetch } = fakeFetch(() =>
      jsonResponse(
        chatCompletion({
          usage: {
            prompt_tokens: 120,
            completion_tokens: 30,
            cost: 0.0004,
            prompt_tokens_details: { cached_tokens: 64 },
            completion_tokens_details: { reasoning_tokens: 20 },
          },
        }),
      ),
    );
    const reply = await openaiModel({
      client: connect({ fetch }),
      model: 'z-ai/glm-5.3-flash',
    }).generate({
      messages,
    });
    expect(reply.usage).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      cachedInputTokens: 64,
      reasoningTokens: 20,
      cost: 0.0004,
    });
  });

  it('maps the usage fields that the server sends and leaves out the rest', async () => {
    const { fetch } = fakeFetch(() =>
      jsonResponse(chatCompletion({ usage: { prompt_tokens: 7 } })),
    );
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    const reply = await model.generate({ messages });

    expect(reply.usage).toStrictEqual({ inputTokens: 7 });
  });

  it('leaves usage out when the server sends none', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(chatCompletion({ usage: undefined })));
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    const reply = await model.generate({ messages });

    expect(reply).not.toHaveProperty('usage');
  });

  // Such a reply is no answer of the model: a trial that ends with it is in `error`, not in `fail`.
  it('throws an infrastructure error when the reply has no choices', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(chatCompletion({ choices: [] })));
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    const error = await model.generate({ messages }).catch((thrown: unknown) => thrown);

    expect(isInfrastructureError(error)).toBe(true);
    expect((error as Error).message).toBe('openai:z-ai/glm-5.3-flash: the reply has no choices');
  });

  it('throws an infrastructure error when a server answers 200 with a body that is not a chat completion', async () => {
    const { fetch } = fakeFetch(
      () =>
        new Response('<html>Bad gateway</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    );
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    const error = await model.generate({ messages }).catch((thrown: unknown) => thrown);

    expect(isInfrastructureError(error)).toBe(true);
    expect((error as Error).message).toContain('the reply has no choices');
  });

  // Core sorts a thrown value by its structure: an HTTP status of 400 or more, or a network error.
  it.each([
    [500, 'The server had an error'],
    [429, 'Rate limit reached'],
    [401, 'Incorrect API key'],
  ])(
    'lets an SDK error for the status %i through, so that the trial ends in error',
    async (status, text) => {
      const { fetch } = fakeFetch(() =>
        jsonResponse({ error: { message: text, type: 'error' } }, status),
      );
      const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

      const error = await model.generate({ messages }).catch((thrown: unknown) => thrown);

      expect(error).toMatchObject({ status });
      expect(isInfrastructureError(error)).toBe(true);
    },
  );

  it('lets a connection error through, so that the trial ends in error', async () => {
    const down = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8787'), {
        code: 'ECONNREFUSED',
      }),
    });
    const { fetch } = fakeFetch(() => Promise.reject(down));
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    const error = await model.generate({ messages }).catch((thrown: unknown) => thrown);

    // The SDK wraps the error of `fetch`, with no status: the cause chain tells.
    expect(error).toBeInstanceOf(Error);
    expect(isInfrastructureError(error)).toBe(true);
  });

  it('gives the request to the SDK with the signal, and an abort reaches the HTTP call', async () => {
    const { promise: started, resolve: requestStarted } = Promise.withResolvers<void>();
    const { fetch, requests } = fakeFetch(({ signal }) => {
      requestStarted();
      const { promise, reject } = Promise.withResolvers<Response>();
      signal?.addEventListener('abort', () =>
        reject(new DOMException('The operation was aborted.', 'AbortError')),
      );
      return promise;
    });
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });
    const controller = new AbortController();

    const pending = model.generate({ messages }, controller.signal);
    try {
      await Promise.race([
        started,
        pending.then(() => {
          throw new Error('the model completed before starting the request');
        }),
      ]);
      expect(requests).toHaveLength(1);
      const { signal: requestSignal } = onlyRequest(requests);
      expect(requestSignal?.aborted).toBe(false);
      controller.abort();

      await expect(pending).rejects.toThrow(/aborted/i);
      expect(requestSignal?.aborted).toBe(true);
    } finally {
      controller.abort();
    }
  });

  it('sends no request when the signal is already aborted', async () => {
    const { fetch, requests } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' });

    await expect(model.generate({ messages }, AbortSignal.abort())).rejects.toThrow(/aborted/i);

    expect(requests).toHaveLength(0);
  });

  describe('the id', () => {
    it('is openai:<model> for the default server of the SDK', () => {
      const { fetch } = fakeFetch();

      expect(openaiModel({ client: connect({ fetch }), model: 'z-ai/glm-5.3-flash' }).id).toBe(
        'openai:z-ai/glm-5.3-flash',
      );
    });

    // The server is the host of the baseURL: a known server by its name, else the first label.
    it.each([
      ['https://api.openai.com/v1', 'openai'],
      ['https://eu.api.openai.com/v1', 'openai'],
      ['https://openrouter.ai/api/v1', 'openrouter'],
      ['https://OpenRouter.AI/api/v1', 'openrouter'],
      ['https://adb-1234567890123456.7.azuredatabricks.net/ai-gateway/mlflow/v1', 'databricks'],
      ['https://dbc-a1b2c3d4-e5f6.cloud.databricks.com/ai-gateway/mlflow/v1', 'databricks'],
      ['https://my-workspace.gcp.databricks.com/ai-gateway/mlflow/v1', 'databricks'],
      ['http://localhost:8000/v1', 'localhost'],
      ['https://llm.internal.example.com/v1', 'llm'],
      // A name that only ends like a known domain is another server.
      ['https://notopenrouter.ai/v1', 'notopenrouter'],
      ['https://mydatabricks.com/v1', 'mydatabricks'],
    ])('names a model on %s after the server %s', (baseURL, server) => {
      const { fetch } = fakeFetch();

      const model = openaiModel({ client: connect({ baseURL, fetch }), model: 'm' });

      expect(model.id).toBe(`${server}:m`);
    });

    it('is the id of the options when they have one, whatever the server is', () => {
      const { fetch } = fakeFetch();
      const client = connect({ baseURL: 'https://openrouter.ai/api/v1', fetch });

      expect(
        openaiModel({ client, model: 'z-ai/glm-5.3-flash', id: 'judge:z-ai/glm-5.3-flash' }).id,
      ).toBe('judge:z-ai/glm-5.3-flash');
    });
  });

  describe('servers with a base URL', () => {
    it('sends to Databricks Unity Gateway at <host>/ai-gateway/mlflow/v1/chat/completions', async () => {
      const host = 'https://adb-1234567890123456.7.azuredatabricks.net';
      const { fetch, requests } = fakeFetch();
      const model = openaiModel({
        client: connect({
          apiKey: 'dapi-test-token',
          baseURL: `${host}/ai-gateway/mlflow/v1`,
          fetch,
        }),
        model: 'system.ai.claude-sonnet-4-5',
        maxOutputTokensParam: 'max_tokens',
      });

      const reply = await model.generate({ messages, maxOutputTokens: 256 });

      const request = onlyRequest(requests);
      expect(request.url).toBe(`${host}/ai-gateway/mlflow/v1/chat/completions`);
      expect(request.headers.get('authorization')).toBe('Bearer dapi-test-token');
      expect(request.body).toStrictEqual({
        model: 'system.ai.claude-sonnet-4-5',
        messages,
        max_tokens: 256,
      });
      expect(model.id).toBe('databricks:system.ai.claude-sonnet-4-5');
      expect(reply.text).toBe('ok');
    });

    it('sends to OpenRouter at https://openrouter.ai/api/v1/chat/completions', async () => {
      const { fetch, requests } = fakeFetch();
      const model = openaiModel({
        client: connect({ apiKey: 'sk-or-test', baseURL: 'https://openrouter.ai/api/v1', fetch }),
        model: 'deepseek/deepseek-v4.1-flash',
      });

      await model.generate({ messages, jsonSchema: verdictSchema });

      const request = onlyRequest(requests);
      expect(request.url).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(request.body).toMatchObject({ model: 'deepseek/deepseek-v4.1-flash' });
      expect(model.id).toBe('openrouter:deepseek/deepseek-v4.1-flash');
    });

    it('sends to a vLLM server at http://localhost:8000/v1/chat/completions', async () => {
      const { fetch, requests } = fakeFetch();
      const model = openaiModel({
        client: connect({ apiKey: 'token-abc123', baseURL: 'http://localhost:8000/v1', fetch }),
        model: 'NousResearch/Meta-Llama-3-8B-Instruct',
        id: 'vllm:NousResearch/Meta-Llama-3-8B-Instruct',
      });

      await model.generate({ messages });

      expect(onlyRequest(requests).url).toBe('http://localhost:8000/v1/chat/completions');
      expect(model.id).toBe('vllm:NousResearch/Meta-Llama-3-8B-Instruct');
    });
  });
});

describe('openaiModel with a hand-written client', () => {
  const double = (calls: { body: unknown; signal: AbortSignal | undefined }[] = []) =>
    ({
      chat: {
        completions: {
          async create(body, options) {
            calls.push({ body, signal: options?.signal });
            return {
              model: 'double-1',
              choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }],
            };
          },
        },
      },
    }) satisfies OpenaiChatClient;

  it('calls chat.completions.create with the body and the signal', async () => {
    const calls: { body: unknown; signal: AbortSignal | undefined }[] = [];
    const model = openaiModel({ client: double(calls), model: 'double' });
    const controller = new AbortController();
    const request: ModelRequest = { messages, temperature: 0 };

    const reply = await model.generate(request, controller.signal);

    expect(calls).toStrictEqual([
      { body: { model: 'double', messages, temperature: 0 }, signal: controller.signal },
    ]);
    expect(reply).toStrictEqual({ text: 'hello', model: 'double-1' });
  });

  it.each(['chat', 'responses'] as const)(
    'preserves a SyntaxError caller abort with %s',
    async (api) => {
      const { promise, reject } = Promise.withResolvers<never>();
      const controller = new AbortController();
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
        once: true,
      });
      const client: OpenaiChatClient = {
        chat: { completions: { create: () => promise } },
        responses: { create: () => promise },
      };
      const model = openaiModel({ client, model: 'double', api });
      const pending = model.generate({ messages }, controller.signal);
      const reason = new SyntaxError('caller parse failed');
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    },
  );

  it.each(['chat', 'responses'] as const)(
    'discards an SDK %s reply that arrives after abort',
    async (api) => {
      const { promise, resolve } = Promise.withResolvers<{
        model: string;
        choices: [{ message: { content: string }; finish_reason: string }];
        status: string;
        output: { type: string; content: { type: string; text: string }[] }[];
      }>();
      const client: OpenaiChatClient = {
        chat: { completions: { create: () => promise } },
        responses: { create: () => promise },
      };
      const model = openaiModel({ client, model: 'double', api });
      const controller = new AbortController();
      const pending = model.generate({ messages }, controller.signal);
      const reason = new SyntaxError('caller aborted');
      controller.abort(reason);
      let readModel = false;
      resolve({
        get model() {
          readModel = true;
          return 'late';
        },
        choices: [{ message: { content: 'late answer' }, finish_reason: 'stop' }],
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'late answer' }] }],
      });
      await expect(pending).rejects.toBe(reason);
      expect(readModel).toBe(false);
    },
  );

  it('is named openai:<model> when the client has no baseURL', () => {
    expect(openaiModel({ client: double(), model: 'double' }).id).toBe('openai:double');
  });

  it('is named after the baseURL that the client has', () => {
    const client = { ...double(), baseURL: 'https://openrouter.ai/api/v1' };

    expect(openaiModel({ client, model: 'double' }).id).toBe('openrouter:double');
  });

  // A string with no host would give an id such as `:double`. The error says to fix it or to set id.
  it.each([
    ['', '""'],
    ['localhost:8000/v1', 'a redacted URL'],
    ['not a url', 'a redacted URL'],
  ])('rejects the baseURL %j', (baseURL, shown) => {
    const client = { ...double(), baseURL };
    const make = () => openaiModel({ client, model: 'double' });

    expect(make).toThrow(TypeError);
    expect(make).toThrow(
      `openaiModel: the baseURL of the client must be a URL with a host, got ${shown}. Fix it, or set id`,
    );
  });

  it('does not read the baseURL when the options have an id', () => {
    const client = { ...double(), baseURL: 'not a url' };

    expect(openaiModel({ client, model: 'double', id: 'mine:double' }).id).toBe('mine:double');
  });
});

describe('openaiModel options', () => {
  const client: OpenaiChatClient = {
    chat: { completions: { create: async () => ({ model: 'double', choices: [] }) } },
  };

  it.each<[unknown, string]>([
    [{ model: '' }, 'model must be a non-empty string, got ""'],
    [{}, 'model must be a non-empty string, got undefined'],
    [{ model: 42 }, 'model must be a non-empty string, got 42'],
    [{ model: 'z-ai/glm-5.3-flash', id: '' }, 'id must be a non-empty string, got ""'],
    [{ model: 'z-ai/glm-5.3-flash', id: 7 }, 'id must be a non-empty string, got 7'],
  ])('rejects the options %j when it makes the model', (options, message) => {
    const make = () => openaiModel({ client, ...(options as object) } as OpenaiModelOptions);

    expect(make).toThrow(TypeError);
    expect(make).toThrow(`openaiModel: ${message}`);
  });
});
