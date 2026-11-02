import { isInfrastructureError, type ModelMessage, type ModelRequest } from '@trialkit/core';
import OpenAI7 from 'openai';
import OpenAI6 from 'openai6';
import { describe, expect, it, vi } from 'vitest';
import { type OpenAIChatClient, type OpenAIModelOptions, openaiModel } from '../src/index.js';
import {
  chatCompletion,
  completionWithContent,
  fakeFetch,
  jsonResponse,
  onlyRequest,
} from './helpers.js';

interface Connection {
  apiKey?: string;
  baseURL?: string;
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

// The adapter takes the app's own client. Each test runs with the real SDK classes of both majors,
// so the structural client type is checked against them too, and the SDK builds every request.
const sdks: [name: string, major: number, connect: (connection: Connection) => OpenAIChatClient][] =
  [
    [
      'openai 7',
      7,
      (connection) => new OpenAI7({ apiKey: 'sk-test', maxRetries: 0, ...connection }),
    ],
    [
      'openai 6',
      6,
      (connection) => new OpenAI6({ apiKey: 'sk-test', maxRetries: 0, ...connection }),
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

describe.each(sdks)('openaiModel with %s', (_name, major, connect) => {
  it('runs on the SDK major that the table names', async () => {
    const { fetch, requests } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    await model.generate({ messages });

    const sdkVersion = onlyRequest(requests).headers.get('x-stainless-package-version');
    expect(sdkVersion?.split('.')[0]).toBe(String(major));
  });

  it('sends a Chat Completions request with the messages, temperature and token limit', async () => {
    const { fetch, requests } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    await model.generate({ messages, temperature: 0.2, maxOutputTokens: 300 });

    const request = onlyRequest(requests);
    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(request.headers.get('authorization')).toBe('Bearer sk-test');
    expect(request.body).toStrictEqual({
      model: 'gpt-5-mini',
      messages,
      temperature: 0.2,
      max_completion_tokens: 300,
    });
  });

  it('sends the model and the messages only when the request sets nothing else', async () => {
    const { fetch, requests } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    await model.generate({ messages });

    expect(onlyRequest(requests).body).toStrictEqual({ model: 'gpt-5-mini', messages });
  });

  it('sends temperature 0, which is a value and not an absent setting', async () => {
    const { fetch, requests } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    await model.generate({ messages, temperature: 0 });

    expect(onlyRequest(requests).body).toMatchObject({ temperature: 0 });
  });

  it('sends role and content of each message and nothing else', async () => {
    const { fetch, requests } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });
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
      model: 'gpt-5-mini',
      maxOutputTokensParam: 'max_tokens',
    });

    await model.generate({ messages, maxOutputTokens: 300 });

    expect(onlyRequest(requests).body).toStrictEqual({
      model: 'gpt-5-mini',
      messages,
      max_tokens: 300,
    });
  });

  it('asks for strict structured output and returns the parsed JSON next to the text', async () => {
    const content = '{"pass":true,"reason":"2 + 2 is 4"}';
    const { fetch, requests } = fakeFetch(() => jsonResponse(completionWithContent(content)));
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    const reply = await model.generate({ messages, jsonSchema: verdictSchema });

    expect(onlyRequest(requests).body).toStrictEqual({
      model: 'gpt-5-mini',
      messages,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'verdict', schema: verdictSchema.schema, strict: true },
      },
    });
    expect(reply).toStrictEqual({
      text: content,
      json: { pass: true, reason: '2 + 2 is 4' },
      model: 'gpt-5-mini-2026-10-01',
      usage: { inputTokens: 12, outputTokens: 5 },
    });
  });

  it('keeps the text and leaves json out when the structured reply is not JSON', async () => {
    const content = '```json\n{"pass":true}\n```';
    const { fetch } = fakeFetch(() => jsonResponse(completionWithContent(content)));
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    const reply = await model.generate({ messages, jsonSchema: verdictSchema });

    expect(reply.text).toBe(content);
    expect(reply).not.toHaveProperty('json');
  });

  it('returns a JSON value that is null as json, because it did parse', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(completionWithContent('null')));
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    const reply = await model.generate({ messages, jsonSchema: verdictSchema });

    expect(reply).toHaveProperty('json', null);
  });

  it('does not parse the text when the request has no JSON schema', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(completionWithContent('{"pass":true}')));
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    const reply = await model.generate({ messages });

    expect(reply.text).toBe('{"pass":true}');
    expect(reply).not.toHaveProperty('json');
  });

  it('returns empty text for a reply with null content, for example a refusal', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(completionWithContent(null)));
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    const reply = await model.generate({ messages, jsonSchema: verdictSchema });

    expect(reply.text).toBe('');
    expect(reply).not.toHaveProperty('json');
  });

  it('reports the model that answered, as the server names it', async () => {
    const { fetch } = fakeFetch(() =>
      jsonResponse(chatCompletion({ model: 'gpt-5-mini-snapshot' })),
    );
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    const reply = await model.generate({ messages });

    expect(reply.model).toBe('gpt-5-mini-snapshot');
  });

  it('maps prompt and completion tokens to input and output tokens', async () => {
    const { fetch } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    const reply = await model.generate({ messages });

    expect(reply.usage).toStrictEqual({ inputTokens: 12, outputTokens: 5 });
  });

  it('maps the usage fields that the server sends and leaves out the rest', async () => {
    const { fetch } = fakeFetch(() =>
      jsonResponse(chatCompletion({ usage: { prompt_tokens: 7 } })),
    );
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    const reply = await model.generate({ messages });

    expect(reply.usage).toStrictEqual({ inputTokens: 7 });
  });

  it('leaves usage out when the server sends none', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(chatCompletion({ usage: undefined })));
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    const reply = await model.generate({ messages });

    expect(reply).not.toHaveProperty('usage');
  });

  // Such a reply is no answer of the model: a trial that ends with it is in `error`, not in `fail`.
  it('throws an infrastructure error when the reply has no choices', async () => {
    const { fetch } = fakeFetch(() => jsonResponse(chatCompletion({ choices: [] })));
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    const error = await model.generate({ messages }).catch((thrown: unknown) => thrown);

    expect(isInfrastructureError(error)).toBe(true);
    expect((error as Error).message).toBe('openai:gpt-5-mini: the reply has no choices');
  });

  it('throws an infrastructure error when a server answers 200 with a body that is not a chat completion', async () => {
    const { fetch } = fakeFetch(
      () =>
        new Response('<html>Bad gateway</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    );
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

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
      const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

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
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    const error = await model.generate({ messages }).catch((thrown: unknown) => thrown);

    // The SDK wraps the error of `fetch`, with no status: the cause chain tells.
    expect(error).toBeInstanceOf(Error);
    expect(isInfrastructureError(error)).toBe(true);
  });

  it('gives the request to the SDK with the signal, and an abort reaches the HTTP call', async () => {
    const { fetch, requests } = fakeFetch(({ signal }) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      signal?.addEventListener('abort', () =>
        reject(new DOMException('The operation was aborted.', 'AbortError')),
      );
      return promise;
    });
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });
    const controller = new AbortController();

    const pending = model.generate({ messages }, controller.signal);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const { signal } = onlyRequest(requests);
    expect(signal?.aborted).toBe(false);
    controller.abort();

    await expect(pending).rejects.toThrow(/aborted/i);
    expect(signal?.aborted).toBe(true);
  });

  it('sends no request when the signal is already aborted', async () => {
    const { fetch, requests } = fakeFetch();
    const model = openaiModel({ client: connect({ fetch }), model: 'gpt-5-mini' });

    await expect(model.generate({ messages }, AbortSignal.abort())).rejects.toThrow(/aborted/i);

    expect(requests).toHaveLength(0);
  });

  it('names the client openai:<model> unless the options give an id', () => {
    const { fetch } = fakeFetch();
    const client = connect({ fetch });

    expect(openaiModel({ client, model: 'gpt-5-mini' }).id).toBe('openai:gpt-5-mini');
    expect(openaiModel({ client, model: 'gpt-5-mini', id: 'judge:gpt-5-mini' }).id).toBe(
      'judge:gpt-5-mini',
    );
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
        id: 'databricks:system.ai.claude-sonnet-4-5',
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
        id: 'openrouter:deepseek/deepseek-v4.1-flash',
      });

      await model.generate({ messages, jsonSchema: verdictSchema });

      const request = onlyRequest(requests);
      expect(request.url).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(request.body).toMatchObject({ model: 'deepseek/deepseek-v4.1-flash' });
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
    });
  });
});

describe('openaiModel with a hand-written client', () => {
  it('calls chat.completions.create with the body and the signal', async () => {
    const calls: { body: unknown; signal: AbortSignal | undefined }[] = [];
    const client: OpenAIChatClient = {
      chat: {
        completions: {
          async create(body, options) {
            calls.push({ body, signal: options?.signal });
            return { model: 'double-1', choices: [{ message: { content: 'hello' } }] };
          },
        },
      },
    };
    const model = openaiModel({ client, model: 'double' });
    const controller = new AbortController();
    const request: ModelRequest = { messages, temperature: 0 };

    const reply = await model.generate(request, controller.signal);

    expect(calls).toStrictEqual([
      { body: { model: 'double', messages, temperature: 0 }, signal: controller.signal },
    ]);
    expect(reply).toStrictEqual({ text: 'hello', model: 'double-1' });
  });
});

describe('openaiModel options', () => {
  const client: OpenAIChatClient = {
    chat: { completions: { create: async () => ({ model: 'double', choices: [] }) } },
  };

  it.each<[unknown, string]>([
    [{ model: '' }, 'model must be a non-empty string, got ""'],
    [{}, 'model must be a non-empty string, got undefined'],
    [{ model: 42 }, 'model must be a non-empty string, got 42'],
    [{ model: 'gpt-5-mini', id: '' }, 'id must be a non-empty string, got ""'],
    [{ model: 'gpt-5-mini', id: 7 }, 'id must be a non-empty string, got 7'],
  ])('rejects the options %j when it makes the model', (options, message) => {
    const make = () => openaiModel({ client, ...(options as object) } as OpenAIModelOptions);

    expect(make).toThrow(TypeError);
    expect(make).toThrow(`openaiModel: ${message}`);
  });
});
