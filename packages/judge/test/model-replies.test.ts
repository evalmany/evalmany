import { readFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import {
  isInfrastructureError,
  type ModelClient,
  type ModelReply,
  type ModelRequest,
} from '@evalmany/core';
import Anthropic0 from 'anthropic0';
import Anthropic0Min from 'anthropic0-min';
import Anthropic1Min from 'anthropic1-min';
import OpenAI from 'openai';
import OpenAI4Min, { type ClientOptions as OpenAI4Options } from 'openai4-min';
import OpenAI4ResponsesMin from 'openai4-responses-min';
import OpenAI5Min from 'openai5-min';
import OpenAI6 from 'openai6';
import OpenAI6Min from 'openai6-min';
import OpenAI7Min from 'openai7-min';
import { describe, expect, it } from 'vitest';
import { type AnthropicClient, anthropicModel } from '../src/anthropic.js';
import { rubricJudge } from '../src/index.js';
import { type OpenaiChatClient, type OpenaiModelOptions, openaiModel } from '../src/openai.js';
import { fakeFetch, onlyRequest } from './fake-fetch.js';
import { aCase, fakeContext } from './helpers.js';

interface Row {
  id: string;
  status: number;
  headers: Record<string, string>;
  body?: unknown;
  bodyText?: string;
  reply?: ModelReply;
  error?: string;
}
type FixtureRows = Record<'chat' | 'responses' | 'anthropic', Row[]>;
function validateRows(fixture: FixtureRows): FixtureRows {
  for (const section of Object.values(fixture)) {
    for (const row of section) {
      const hasBody = Object.hasOwn(row, 'body');
      const hasText = Object.hasOwn(row, 'bodyText');
      if (hasBody === hasText || (hasText && typeof row.bodyText !== 'string')) {
        throw new Error(`fixture ${row.id}: provide exactly one of body or bodyText`);
      }
    }
  }
  return fixture;
}
const rows = validateRows(
  JSON.parse(
    readFileSync(new URL('../../../spec/fixtures/model-replies.json', import.meta.url), 'utf8'),
  ) as FixtureRows,
);
const jsonSchema = {
  name: 'verdict',
  schema: { type: 'object', properties: {}, additionalProperties: false },
};
type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const request: ModelRequest = { messages: [{ role: 'user', content: 'Grade.' }], jsonSchema };

const openaiSdks: [string, (fetch: Fetch) => OpenaiChatClient, boolean][] = [
  [
    '4.55.0',
    (fetch) =>
      new OpenAI4Min({
        apiKey: 'test',
        maxRetries: 0,
        fetch: fetch as unknown as OpenAI4Options['fetch'],
      }),
    false,
  ],
  [
    '4.87.0',
    (fetch) =>
      new OpenAI4ResponsesMin({
        apiKey: 'test',
        maxRetries: 0,
        fetch: fetch as unknown as OpenAI4Options['fetch'],
      }),
    true,
  ],
  ['5.0.0', (fetch) => new OpenAI5Min({ apiKey: 'test', maxRetries: 0, fetch }), true],
  ['6.0.0', (fetch) => new OpenAI6Min({ apiKey: 'test', maxRetries: 0, fetch }), true],
  ['6 current', (fetch) => new OpenAI6({ apiKey: 'test', maxRetries: 0, fetch }), true],
  ['7.0.0', (fetch) => new OpenAI7Min({ apiKey: 'test', maxRetries: 0, fetch }), true],
  ['7 current', (fetch) => new OpenAI({ apiKey: 'test', maxRetries: 0, fetch }), true],
];
const anthropicSdks: [string, (fetch: Fetch) => AnthropicClient][] = [
  ['0.91.1', (fetch) => new Anthropic0Min({ apiKey: 'test', maxRetries: 0, fetch })],
  ['0 current', (fetch) => new Anthropic0({ apiKey: 'test', maxRetries: 0, fetch })],
  ['1.0.0', (fetch) => new Anthropic1Min({ apiKey: 'test', maxRetries: 0, fetch })],
  ['1 current', (fetch) => new Anthropic({ apiKey: 'test', maxRetries: 0, fetch })],
];

async function replay(row: Row, make: (fetch: Fetch) => ModelClient): Promise<void> {
  const { fetch } = fakeFetch(
    () =>
      new Response(row.bodyText ?? JSON.stringify(row.body), {
        status: row.status,
        headers: row.headers,
      }),
  );
  const model = make(fetch);
  if (row.error !== undefined) {
    const error = await model.generate(request).catch((cause: unknown) => cause);
    expect(isInfrastructureError(error)).toBe(true);
    expect((error as Error).message).toContain(row.error);
  } else {
    expect(await model.generate(request)).toStrictEqual(row.reply);
  }
}

it.each([
  { id: 'both', status: 200, headers: {}, body: {}, bodyText: '{}' },
  { id: 'neither', status: 200, headers: {} },
])('rejects a fixture row with $id body forms', (row) => {
  expect(() => validateRows({ ...rows, anthropic: [row] })).toThrow(
    `fixture ${row.id}: provide exactly one of body or bodyText`,
  );
});

describe.each(openaiSdks)('OpenAI SDK %s', (_name, connect, responses) => {
  it.each(rows.chat)('replays Chat $id', (row) =>
    replay(row, (fetch) => openaiModel({ client: connect(fetch), model: 'm' })),
  );
  if (responses) {
    it.each(rows.responses)('replays Responses $id', (row) =>
      replay(row, (fetch) => openaiModel({ client: connect(fetch), model: 'm', api: 'responses' })),
    );
  }
});

describe.each(anthropicSdks)('Anthropic SDK %s', (_name, connect) => {
  it.each(rows.anthropic)('replays Messages $id', (row) =>
    replay(row, (fetch) => anthropicModel({ client: connect(fetch), model: 'm' })),
  );
});

describe('Responses request', () => {
  it('always disables storage and maps messages and settings', async () => {
    const { fetch, requests } = fakeFetch(
      () =>
        new Response(JSON.stringify(rows.responses[0]?.body), {
          headers: { 'content-type': 'application/json' },
        }),
    );
    const model = openaiModel({
      client: new OpenAI({ apiKey: 'test', fetch }),
      model: 'm',
      api: 'responses',
    });
    const messages = [
      { role: 'system', content: 'Grade.' },
      { role: 'user', content: 'Hello.' },
    ] as const;
    await model.generate({ messages, jsonSchema, maxOutputTokens: 40, temperature: 0 });
    expect(onlyRequest(requests).url).toBe('https://api.openai.com/v1/responses');
    expect(onlyRequest(requests).body).toStrictEqual({
      model: 'm',
      input: messages,
      store: false,
      max_output_tokens: 40,
      temperature: 0,
      text: {
        format: {
          type: 'json_schema',
          name: jsonSchema.name,
          schema: jsonSchema.schema,
          strict: true,
        },
      },
    });
  });
  it('omits optional settings and does not parse JSON when no schema was requested', async () => {
    const { fetch, requests } = fakeFetch(
      () =>
        new Response(JSON.stringify(rows.responses[0]?.body), {
          headers: { 'content-type': 'application/json' },
        }),
    );
    const model = openaiModel({
      client: new OpenAI({ apiKey: 'test', fetch }),
      model: 'm',
      api: 'responses',
    });
    const reply = await model.generate({ messages: request.messages });
    expect(onlyRequest(requests).body).toStrictEqual({
      model: 'm',
      input: request.messages,
      store: false,
    });
    expect(reply).not.toHaveProperty('json');
  });
  it('refuses old clients, incompatible settings and unknown API values at creation', () => {
    const { fetch } = fakeFetch();
    const old = openaiSdks[0]?.[1](fetch);
    if (!old) throw new Error('missing SDK');
    expect(() => openaiModel({ client: old, model: 'm', api: 'responses' })).toThrow(
      'needs openai 4.87.0 or later',
    );
    expect(() =>
      openaiModel({
        client: old,
        model: 'm',
        api: 'responses',
        maxOutputTokensParam: 'max_tokens',
      }),
    ).toThrow('maxOutputTokensParam');
    expect(() =>
      openaiModel({ client: old, model: 'm', api: 'other' } as unknown as OpenaiModelOptions),
    ).toThrow('api');
  });
});

describe('Anthropic request', () => {
  it('joins leading system messages and maps the rest with JSON', async () => {
    const { fetch, requests } = fakeFetch(
      () =>
        new Response(JSON.stringify(rows.anthropic[0]?.body), {
          headers: { 'content-type': 'application/json' },
        }),
    );
    const model = anthropicModel({ client: new Anthropic({ apiKey: 'test', fetch }), model: 'm' });
    const messages = [
      { role: 'system', content: 'One' },
      { role: 'system', content: 'Two' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
    ] as const;
    await model.generate({ messages, jsonSchema, maxOutputTokens: 20 });
    expect(onlyRequest(requests).url).toBe('https://api.anthropic.com/v1/messages');
    expect(onlyRequest(requests).headers.get('anthropic-version')).toBe('2026-10-21');
    expect(onlyRequest(requests).body).toStrictEqual({
      model: 'm',
      system: 'One\n\nTwo',
      messages: messages.slice(2),
      max_tokens: 20,
      output_config: { format: { type: 'json_schema', schema: jsonSchema.schema } },
    });
    expect(model.id).toBe('anthropic:m');
  });
  it.each(anthropicSdks)('refuses temperature before calling SDK %s', async (_name, connect) => {
    const { fetch, requests } = fakeFetch();
    const model = anthropicModel({ client: connect(fetch), model: 'm' });
    for (const temperature of [0, 0.7]) {
      const error = await model
        .generate({ messages: [], temperature })
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toContain(`refuses temperature, got ${temperature}`);
      const judge = rubricJudge({ model, rubric: 'r', temperature });
      const wrapped = await Promise.resolve(
        judge.score({ evalCase: aCase('c', 'q'), output: 'a', ctx: fakeContext() }),
      ).catch((cause: unknown) => cause);
      expect(isInfrastructureError(wrapped)).toBe(true);
      expect((wrapped as Error).cause).toBeInstanceOf(TypeError);
    }
    expect(requests).toEqual([]);
  });
  it('defaults the token limit, leaves optional settings out and rejects a late system message', async () => {
    const { fetch, requests } = fakeFetch(
      () =>
        new Response(JSON.stringify(rows.anthropic[0]?.body), {
          headers: { 'content-type': 'application/json' },
        }),
    );
    const model = anthropicModel({
      client: new Anthropic({ apiKey: 'test', fetch }),
      model: 'm',
      id: 'bedrock:m',
    });
    await model.generate({ messages: [{ role: 'user', content: 'Hi' }] });
    expect(onlyRequest(requests).body).toStrictEqual({
      model: 'm',
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: 4096,
    });
    expect(model.id).toBe('bedrock:m');
    const error = await model
      .generate({
        messages: [
          { role: 'user', content: 'Hi' },
          { role: 'system', content: 'late' },
        ],
      })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain('system messages must precede');
    expect(requests).toHaveLength(1);
  });
  it.each([
    [{ model: '' }, 'model must be a non-empty string, got ""'],
    [{ model: 'm', id: '' }, 'id must be a non-empty string, got ""'],
  ])('rejects invalid options %j before a call', (options, reason) => {
    const { fetch } = fakeFetch();
    const client = new Anthropic({ apiKey: 'test', fetch });
    expect(() => anthropicModel({ client, ...options })).toThrow(reason);
  });
  it('rejects a client without messages.create before a call', () => {
    expect(() => anthropicModel({ client: {} as AnthropicClient, model: 'm' })).toThrow(
      'anthropicModel: client must have messages.create, got {}',
    );
  });
});

it.each(['responses', 'anthropic'] as const)(
  'forwards the abort signal to %s',
  async (provider) => {
    const reached = Promise.withResolvers<void>();
    const { fetch, requests } = fakeFetch(({ signal }) => {
      reached.resolve();
      const { promise, reject } = Promise.withResolvers<Response>();
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      return promise;
    });
    const model =
      provider === 'responses'
        ? openaiModel({
            client: new OpenAI({ apiKey: 'test', maxRetries: 0, fetch }),
            model: 'm',
            api: 'responses',
          })
        : anthropicModel({
            client: new Anthropic({ apiKey: 'test', maxRetries: 0, fetch }),
            model: 'm',
          });
    const controller = new AbortController();
    const pending = model.generate(request, controller.signal).catch((cause: unknown) => cause);
    await reached.promise;
    expect(onlyRequest(requests).signal?.aborted).toBe(false);
    controller.abort();
    expect(isInfrastructureError(await pending)).toBe(true);
    expect(onlyRequest(requests).signal?.aborted).toBe(true);
  },
);
