import { readFileSync } from 'node:fs';
import {
  type DecisionRequest,
  defineEval,
  isInfrastructureError,
  type ModelClient,
  type ModelRequest,
  runEval,
  type TokenUsage,
} from '@trialkit/core';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { rubricJudge } from '../src/index.js';
import { type OpenaiCompatibleOptions, openaiCompatible } from '../src/openai.js';
import type { VisionPart, VisionRequest } from '../src/vision.js';
import { fakeFetch, jsonResponse, onlyRequest } from './fake-fetch.js';

type Models = OpenaiCompatibleOptions['models'];
type ImageFixture = { type: 'image'; mediaType: 'image/png' | 'image/jpeg'; base64: string };
type VisionFixture = Omit<VisionRequest, 'parts'> & {
  parts: readonly (Extract<VisionPart, { type: 'text' }> | ImageFixture)[];
};

type WireCase = {
  id: string;
  path: string;
  request: unknown;
  response: unknown;
  reply: unknown;
} & (
  | { port: 'model'; input: ModelRequest }
  | { port: 'decisions'; input: DecisionRequest }
  | { port: 'vision'; input: VisionFixture }
  | { port: 'embedding'; input: readonly string[] }
);

const fixture: {
  connection: Omit<OpenaiCompatibleOptions, 'models' | 'fetch'>;
  models: Required<Models>;
  creation: { id: string; models: Models; ports?: string[]; error?: string }[];
  method: string;
  requestHeaders: Record<string, string>;
  wire: WireCase[];
  connectionErrors: {
    id: string;
    overrides: object;
    option: string;
    error: string;
    redacts?: string[];
  }[];
  validBaseUrls: string[];
  chatReplyErrors: { id: string; response: unknown; error: string; usage?: TokenUsage }[];
  cancellation: { message: string; ports: WireCase['port'][] };
  invalidVisionParts: { id: string; part: VisionFixture['parts'][number]; error: string }[];
} = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/openai-compatible.json', import.meta.url), 'utf8'),
);
const visionCase = fixture.wire.find((row) => row.port === 'vision');
if (!visionCase) throw new Error('Expected a vision wire case');
const visionInput = visionCase.input;

function visionRequest(input: VisionFixture): VisionRequest {
  return {
    ...input,
    parts: input.parts.map((part) => {
      if (part.type === 'text') return part;
      const { mediaType, base64 } = part;
      return { type: 'image', mediaType, bytes: Buffer.from(base64, 'base64') };
    }),
  };
}

it.each(fixture.creation)('validates factory creation: $id', ({ models, ports, error }) => {
  const transport = fakeFetch();
  const create = () => openaiCompatible({ ...fixture.connection, fetch: transport.fetch, models });
  if (error) expect(create).toThrow(new TypeError(`openaiCompatible: ${error}`));
  else expect(Object.keys(create()).sort()).toStrictEqual(ports?.toSorted());
  expect(transport.requests).toEqual([]);
});

it.each(fixture.validBaseUrls)('accepts a usable base URL: %s', async (baseURL) => {
  const transport = fakeFetch(() => jsonResponse(fixture.wire[0]?.response));
  const { model } = openaiCompatible({
    ...fixture.connection,
    baseURL,
    models: { text: 'm' },
    fetch: transport.fetch,
  });
  await model.generate({ messages: [] });
  expect(onlyRequest(transport.requests).url).toBe(
    `${new URL(baseURL).href.replace(/\/+$/u, '')}/chat/completions`,
  );
});

it.each(fixture.wire)('uses one connection for $port', async (row) => {
  const transport = fakeFetch(() => jsonResponse(row.response));
  const { models, connection, method, requestHeaders } = fixture;
  const ports = openaiCompatible({ ...connection, models, fetch: transport.fetch });
  expect(transport.requests).toEqual([]);
  expect(Object.keys(ports).sort()).toEqual(['decisions', 'embedding', 'model', 'vision']);
  expect(ports[row.port].id).toBe(row.id);
  let reply: unknown;
  switch (row.port) {
    case 'model':
      reply = await ports.model.generate(row.input);
      break;
    case 'decisions':
      reply = await ports.decisions.decide(row.input);
      break;
    case 'vision':
      reply = await ports.vision.generate(visionRequest(row.input));
      break;
    case 'embedding':
      reply = await ports.embedding.embed(row.input);
      break;
  }
  expect(reply).toStrictEqual(row.reply);
  const request = onlyRequest(transport.requests);
  expect(request.method).toBe(method);
  expect(request.url).toBe(`${connection.baseURL.replace(/\/+$/u, '')}${row.path}`);
  expect(Object.fromEntries(request.headers)).toStrictEqual(requestHeaders);
  expect(request.body).toStrictEqual(row.request);
});

for (const port of ['model', 'vision'] as const) {
  it.each(fixture.chatReplyErrors)(`${port} rejects a Chat reply: $id`, async (row) => {
    const transport = fakeFetch(() => jsonResponse(row.response));
    const { model, vision } = openaiCompatible({
      ...fixture.connection,
      models: fixture.models,
      fetch: transport.fetch,
    });
    const reply =
      port === 'model'
        ? model.generate({ messages: [] })
        : vision.generate(visionRequest(visionInput));
    const error = await reply.catch((cause: unknown) => cause);
    expect(isInfrastructureError(error)).toBe(true);
    expect(error).toHaveProperty('message', expect.stringContaining(row.error));
    if (row.usage) expect(error).toHaveProperty('usage', row.usage);
    onlyRequest(transport.requests);
  });
}

it.each(fixture.invalidVisionParts)('rejects a vision part: $id', async (row) => {
  const transport = fakeFetch();
  const { vision } = openaiCompatible({
    ...fixture.connection,
    models: { vision: 'm' },
    fetch: transport.fetch,
  });
  const request = visionRequest({ ...visionInput, parts: [row.part] });
  await expect(vision.generate(request)).rejects.toThrow(TypeError);
  await expect(vision.generate(request)).rejects.toThrow(row.error);
  expect(transport.requests).toEqual([]);
});

it('encodes a large image view without including bytes outside it or changing it', async () => {
  const transport = fakeFetch(() => jsonResponse(visionCase.response));
  const { vision } = openaiCompatible({
    ...fixture.connection,
    models: { vision: 'm' },
    fetch: transport.fetch,
  });
  const buffer = Buffer.alloc(90_000, 255);
  const bytes = buffer.subarray(1, -1);
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  bytes.set(Buffer.from(png, 'base64'));
  const expectedBase64 = bytes.toString('base64');
  await vision.generate({
    ...visionRequest(visionInput),
    parts: [{ type: 'image', mediaType: 'image/png', bytes }],
  });
  expect(onlyRequest(transport.requests).body).toMatchObject({
    messages: [
      expect.objectContaining({ role: 'system' }),
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:image/png;base64,${expectedBase64}` } },
        ],
      },
    ],
  });
  expect(bytes.toString('base64')).toBe(expectedBase64);
});

it('copies shared headers at creation', async () => {
  const transport = fakeFetch();
  const headers = { 'X-Project': 'first' };
  const { model } = openaiCompatible({
    ...fixture.connection,
    models: { text: 'm' },
    headers,
    fetch: transport.fetch,
  });
  headers['X-Project'] = 'second';
  await model.generate({ messages: [] });
  expect(onlyRequest(transport.requests).headers.get('x-project')).toBe('first');
});

it.each([
  ...fixture.connectionErrors,
  {
    id: 'url-object',
    overrides: { baseURL: new URL('https://user:url-object-secret@gateway.example.test/v1') },
    option: 'baseURL',
    error: 'a redacted URL',
    redacts: ['url-object-secret'],
  },
  {
    id: 'whatwg-rejects-numeric-root-label',
    overrides: { baseURL: 'https://gateway.123./path-secret' },
    option: 'baseURL',
    error: 'a redacted URL',
    redacts: ['path-secret'],
  },
  { id: 'bad-fetch', overrides: { fetch: false }, option: 'fetch', error: 'false' },
  {
    id: 'duplicate-header',
    overrides: { headers: { 'X-One': '1', 'x-one': '2' } },
    option: 'headers',
    error: 'x-one',
  },
  {
    id: 'newline-in-header',
    overrides: { headers: { 'X-One': 'line\nbreak' } },
    option: 'headers',
    error: 'X-One',
  },
  {
    id: 'non-ascii-header',
    overrides: { headers: { 'X-\u212a': '1' } },
    option: 'headers',
    error: 'valid HTTP field',
  },
  { id: 'unknown-option', overrides: { typo: true }, option: 'typo', error: 'not an option' },
])('rejects a bad connection option as misuse at creation: $id', async (row) => {
  const transport = fakeFetch();
  const create = () =>
    openaiCompatible({
      ...fixture.connection,
      models: fixture.models,
      fetch: transport.fetch,
      ...row.overrides,
    });
  const score = vi.fn();
  const run = await runEval(
    defineEval({
      name: 'provider-setup',
      dataset: { cases: [{ id: 'setup', input: '' }] },
      task: create,
      scorers: [{ name: 'unreached', version: '1', score }],
    }),
  );
  const trial = run.cases[0]?.trials[0];
  expect(trial).toMatchObject({
    outcome: 'error',
    errorClass: 'misuse',
    error: { name: 'TypeError' },
  });
  const message = trial?.error?.message;
  expect(message).toContain(row.option);
  expect(message).toContain(row.error);
  for (const secret of row.redacts ?? []) expect(message).not.toContain(secret);
  expect(message).not.toContain(fixture.connection.apiKey);
  expect(transport.requests).toEqual([]);
  expect(score).not.toHaveBeenCalled();
});

it('redacts a base URL even when malformed userinfo prevents parsing it', () => {
  const create = () =>
    openaiCompatible({
      ...fixture.connection,
      baseURL: 'https:////user:dummy-password@gateway.example.test/v1',
      models: { text: 'm' },
    });
  expect(create).toThrow(
    'openaiCompatible: baseURL must be an HTTP(S) URL with a host and without credentials, query or fragment, got a redacted URL',
  );
});

it('keeps chat response status and provider diagnostics', async () => {
  const transport = fakeFetch(() =>
    jsonResponse({ error: { type: 'invalid_request', message: 'Unsupported vision model' } }, 400),
  );
  const { vision } = openaiCompatible({
    ...fixture.connection,
    models: { vision: 'm' },
    fetch: transport.fetch,
  });
  const error = await vision.generate(visionRequest(visionInput)).catch((cause: unknown) => cause);
  expect(isInfrastructureError(error)).toBe(true);
  expect(error).toHaveProperty(
    'message',
    'gateway:m: HTTP 400 invalid_request: Unsupported vision model',
  );
  onlyRequest(transport.requests);
});

it.each(fixture.cancellation.ports)('propagates caller cancellation from %s', async (port) => {
  const transport = fakeFetch(() => new Response(new ReadableStream()));
  const { model, decisions, vision, embedding } = openaiCompatible({
    ...fixture.connection,
    models: fixture.models,
    fetch: transport.fetch,
  });
  const controller = new AbortController();
  const { signal } = controller;
  const reply = {
    model: () => model.generate({ messages: [] }, signal),
    decisions: () => decisions.decide({ state: 'input', questions: [] }, signal),
    vision: () => vision.generate(visionRequest(visionInput), signal),
    embedding: () => embedding.embed(['input'], signal),
  }[port]();
  const request = onlyRequest(transport.requests);
  const reason = new SyntaxError(fixture.cancellation.message);
  controller.abort(reason);
  await expect(reply).rejects.toBe(reason);
  expect(request.signal?.aborted).toBe(true);
});

it.each(['text', 'vision', 'decisions'] as const)(
  'discards a %s reply when abort races JSON completion',
  async (port) => {
    const controller = new AbortController();
    const reason = new SyntaxError('caller aborted');
    const readModel = vi.fn(() => 'late');
    const response = Object.assign(jsonResponse({}), {
      async json() {
        // Let the HTTP transport finish before aborting, but abort before the port validates the reply.
        queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => controller.abort(reason))));
        return {
          get model() {
            return readModel();
          },
          choices: [{ message: { content: 'late reply' }, finish_reason: 'stop' }],
          answers: [],
        };
      },
    });
    const transport = fakeFetch(() => response);
    const { model, vision, decisions } = openaiCompatible({
      ...fixture.connection,
      models: fixture.models,
      fetch: transport.fetch,
    });
    const { signal } = controller;
    const reply = {
      text: () => model.generate({ messages: [] }, signal),
      vision: () => vision.generate(visionRequest(visionInput), signal),
      decisions: () => decisions.decide({ state: 'input', questions: [] }, signal),
    }[port]();
    await expect(reply).rejects.toBe(reason);
    expect(readModel).not.toHaveBeenCalled();
  },
);

it('uses a base URL accepted and normalized by the Fetch URL parser', async () => {
  const transport = fakeFetch();
  const { model } = openaiCompatible({
    ...fixture.connection,
    baseURL: 'https://%67ateway.example.test:/v1',
    models: fixture.models,
    fetch: transport.fetch,
  });
  await model.generate({ messages: [] });
  expect(onlyRequest(transport.requests).url).toBe(
    'https://gateway.example.test/v1/chat/completions',
  );
});

it('accepts a class instance for the connection options', async () => {
  const transport = fakeFetch();
  class Settings {
    baseURL = fixture.connection.baseURL;
    apiKey = fixture.connection.apiKey;
    models = { text: 'm' };
    fetch = transport.fetch;
  }
  const { model } = openaiCompatible(new Settings());
  expect(model.id).toBe('gateway:m');
  await expect(model.generate({ messages: [] })).resolves.toHaveProperty('text', 'ok');
});

it('uses the shared deadline for Chat, including the response body', async () => {
  vi.useFakeTimers();
  try {
    const transport = fakeFetch(() => new Response(new ReadableStream()));
    const { vision } = openaiCompatible({
      ...fixture.connection,
      models: { vision: 'm' },
      fetch: transport.fetch,
      requestTimeoutMs: 7,
    });
    const rejected = vision.generate(visionRequest(visionInput)).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(7);
    expect(await rejected).toHaveProperty('message', 'gateway:m: no reply in 7 ms');
    expect(onlyRequest(transport.requests).signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('infers the model port and omits unconfigured ports without generic arguments', () => {
  const transport = fakeFetch();
  const ports = openaiCompatible({
    ...fixture.connection,
    models: { text: 'm' },
    fetch: transport.fetch,
  });
  expectTypeOf(ports.model).toEqualTypeOf<ModelClient>();
  expectTypeOf<keyof typeof ports>().toEqualTypeOf<'model'>();
  expect(Object.keys(ports)).toStrictEqual(['model']);
  const definition = defineEval({
    name: 'greeting',
    dataset: { cases: [{ id: 'hello', input: { text: 'Hello.' } }] },
    task: ({ text }) => text,
    scorers: [rubricJudge({ ...ports, rubric: 'Is it a greeting?' })],
  });
  expectTypeOf(definition.task).parameter(0).toEqualTypeOf<{ text: string }>();
});
