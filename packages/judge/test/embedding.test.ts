import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  defineEval,
  type EvalDefinition,
  infrastructureError,
  isInfrastructureError,
  runEval,
  type TokenUsage,
} from '@evalmany/core';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { embeddingSimilarity, openaiEmbedding } from '../src/embedding.js';
import { aCase, fakeContext, rejection } from './helpers.js';

interface ReplyRow {
  id: string;
  status?: number;
  body?: unknown;
  bodyText?: string;
  vectors?: number[][];
  usage?: TokenUsage;
  error?: string;
}

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/embeddings.json', import.meta.url), 'utf8'),
) as {
  replies: ReplyRow[];
  scores: {
    id: string;
    vectors: number[][];
    threshold: number;
    value?: number;
    pass?: boolean;
    error?: string;
  }[];
};
const connection = {
  baseURL: 'https://example.invalid/api/v1/',
  model: 'fake',
  apiKey: 'fake-key',
};
const evalCase = aCase('case', 'input', 'expected');
const texts = ['actual', 'expected'];

it.each(fixture.replies)('parses wire case $id', async (row) => {
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () =>
      new Response(row.bodyText ?? JSON.stringify(row.body), { status: row.status ?? 200 }),
  );
  const model = openaiEmbedding({ ...connection, fetch });
  expect(model.id).toBe('openai:fake');
  const result = model.embed(texts);
  if (row.error) {
    const error = await rejection(result);
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toContain(row.error);
    expect(Reflect.get(error, 'usage')).toEqual(row.usage);
  } else {
    expect(await result).toEqual({ vectors: row.vectors, ...(row.usage && { usage: row.usage }) });
  }
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, request] = fetch.mock.calls[0] ?? [];
  expect(url).toBe('https://example.invalid/api/v1/embeddings');
  expect(request).toMatchObject({
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: 'Bearer fake-key', 'Content-Type': 'application/json' },
  });
  expect(JSON.parse(String(request?.body))).toEqual({
    model: 'fake',
    input: texts,
    encoding_format: 'float',
  });
});

it.each(fixture.scores)('scores $id in one call', async (row) => {
  const ctx = fakeContext();
  const embed = vi.fn(async (_texts: readonly string[], _signal?: AbortSignal) => ({
    vectors: row.vectors,
  }));
  const judge = embeddingSimilarity({ threshold: row.threshold, model: { id: 'app:test', embed } });
  const result = Promise.resolve(judge.score({ evalCase, output: 'actual', ctx }));
  if (row.error) {
    const error = await rejection(result);
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toContain(row.error);
  } else {
    expect(await result).toMatchObject({
      value: expect.closeTo(row.value ?? NaN, 12),
      pass: row.pass,
    });
  }
  expect(embed).toHaveBeenCalledExactlyOnceWith(texts, ctx.signal);
  expect(ctx.usage).toEqual([]);
});

it('accounts for an embedding reply that arrives after abort without scoring it', async () => {
  const controller = new AbortController();
  const reason = new Error('cancel grading');
  const ctx = { ...fakeContext(), signal: controller.signal };
  const judge = embeddingSimilarity({
    threshold: 0.5,
    model: {
      id: 'fake:embedding',
      async embed() {
        controller.abort(reason);
        return { vectors: [[1], [1]], usage: { inputTokens: 7 } };
      },
    },
  });
  await expect(judge.score({ evalCase, output: 'actual', ctx })).rejects.toBe(reason);
  expect(ctx.usage).toEqual([{ inputTokens: 7 }]);
});

it.each([false, true])(
  'charges usage and stops the next case (malformed=%s)',
  async (malformed) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        data: malformed
          ? []
          : [
              { index: 0, embedding: [1] },
              { index: 1, embedding: [1] },
            ],
        usage: { prompt_tokens: 7, total_tokens: 7 },
      }),
    );
    const model = openaiEmbedding({ ...connection, fetch });
    const definition = defineEval({
      name: 'embeddings',
      dataset: {
        cases: ['first', 'second'].map((id) => aCase(id, { answer: 'out' }, { reference: 'want' })),
      },
      task(input) {
        expectTypeOf(input).toEqualTypeOf<{ answer: string }>();
        return { text: input.answer };
      },
      scorers: [
        embeddingSimilarity({
          model,
          threshold: 0.75,
          name: 'meaning',
          output: (output: { text: string }) => output.text,
          expected: (expected) => expected.reference,
        }),
      ],
    });
    expectTypeOf(definition).toEqualTypeOf<
      EvalDefinition<{ answer: string }, { text: string }, { reference: string }>
    >();
    const result = await runEval(definition, { tokenBudget: 7 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).input).toEqual(['out', 'want']);
    expect(result.cases.map(({ outcome }) => outcome)).toEqual([
      malformed ? 'error' : 'pass',
      'skip',
    ]);
    expect(result.summary).toMatchObject({
      stoppedBy: 'tokenBudget',
      usage: { inputTokens: 7, outputTokens: 0 },
    });
    expect(result.cases[0]?.trials[0]).toMatchObject(
      malformed
        ? { errorClass: 'infrastructure', scores: [] }
        : { scores: [{ name: 'meaning', value: 1, pass: true }] },
    );
  },
);

it.each([
  { output: '', expected: 'reference', field: 'output' },
  { output: 'actual', expected: '', field: 'expected' },
  { output: 'actual', expected: undefined, field: 'expected' },
  { output: 3, expected: 'reference', field: 'output' },
  { output: '🦎'.repeat(32_768), expected: 'reference', field: '65,536' },
])('classifies invalid text as misuse ($field)', async ({ output, expected, field }) => {
  const embed = vi.fn();
  const run = await runEval(
    defineEval({
      name: 'embedding-misuse',
      dataset: { cases: [aCase('case', 1, expected)] },
      task: () => output,
      scorers: [embeddingSimilarity({ threshold: 0, model: { id: 'app:test', embed } })],
    }),
  );
  expect(embed).not.toHaveBeenCalled();
  expect(run.cases[0]?.trials[0]).toMatchObject({
    outcome: 'error',
    errorClass: 'misuse',
    scores: [],
  });
  expect(run.cases[0]?.trials[0]?.error?.message).toContain(field);
});

it.each([undefined, NaN, Infinity, -0.01, 1.01, '0.5'])(
  'requires a valid threshold (%s)',
  (threshold) => {
    const make = embeddingSimilarity as (options: unknown) => unknown;
    expect(() => make({ threshold, model: { id: 'app:test', embed: vi.fn() } })).toThrow(
      /threshold.*got/,
    );
  },
);

it('cancels a stalled fetch and never starts a pre-aborted call', async () => {
  const controller = new AbortController();
  const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
  const client = openaiEmbedding({ ...connection, fetch });
  const pending = client.embed(texts, controller.signal);
  controller.abort(new Error('cancelled by caller'));
  await expect(pending).rejects.toBe(controller.signal.reason);
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await expect(client.embed(texts, controller.signal)).rejects.toBe(controller.signal.reason);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('records an error for an invalid app usage report without charging it', async () => {
  const ctx = fakeContext();
  const judge = embeddingSimilarity({
    threshold: 0,
    model: {
      id: 'app:test',
      async embed() {
        return { vectors: [[1], [1]], usage: { inputTokens: -1 } };
      },
    },
  });
  const error = await rejection(Promise.resolve(judge.score({ evalCase, output: 'actual', ctx })));
  expect(isInfrastructureError(error)).toBe(true);
  expect(error.message).toContain('invalid usage');
  expect(ctx.usage).toEqual([]);
});

it.each([
  { key: 'baseURL', value: 'https://user:secret@example.invalid' },
  { key: 'baseURL', value: 'https://example.invalid/path?' },
  { key: 'model', value: ' ' },
  { key: 'apiKey', value: 'secret\n' },
  { key: 'requestTimeoutMs', value: 0 },
  { key: 'fetch', value: null },
])('rejects $key before transport and redacts secrets', ({ key, value }) => {
  const make = openaiEmbedding as (options: unknown) => unknown;
  expect(() => make({ ...connection, [key]: value })).toThrow(new RegExp(`${key}.*got`));
  expect(() => make({ ...connection, [key]: value })).not.toThrow(/secret/);
});

it.each(['https://%67ateway.example.test/v1', 'https://gateway.example.test:/v1'])(
  'preserves standalone embedding compatibility with %s',
  (baseURL) => {
    expect(openaiEmbedding({ ...connection, baseURL, fetch: vi.fn() }).id).toBe(
      `openai:${connection.model}`,
    );
  },
);

it('only accepts capped batches before sending', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = openaiEmbedding({ ...connection, fetch });
  await expect(client.embed([])).rejects.toThrow(/1 to 256/);
  await expect(client.embed(new Array<string>(257).fill('x'))).rejects.toThrow(/1 to 256/);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { count: 2, dimensions: 8193, error: /dimensions/ },
  { count: 33, dimensions: 8192, error: /262,144 coordinates/ },
])(
  'bounds vector work for $count x $dimensions coordinates',
  async ({ count, dimensions, error }) => {
    const embedding = new Array<number>(dimensions).fill(1);
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ data: Array.from({ length: count }, (_, index) => ({ index, embedding })) }),
    );
    const client = openaiEmbedding({ ...connection, fetch });
    await expect(client.embed(new Array<string>(count).fill('x'))).rejects.toThrow(error);
  },
);

it.each([false, true])('rejects an oversized success body (deadline reached: %s)', async (late) => {
  const timeout = 120_000;
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      if (late) clock.mockReturnValue(timeout);
      return new Response(new Uint8Array(8 * 1024 * 1024 + 1));
    });
    const client = openaiEmbedding({ ...connection, fetch, requestTimeoutMs: timeout });
    const error = await rejection(client.embed(texts));
    const size = 'the reply exceeds 8388608 bytes';
    if (late) {
      expect(error.message).toContain(`no reply in ${timeout} ms`);
      expect(error).toHaveProperty('cause.message', expect.stringContaining(size));
    } else {
      expect(error.message).toContain(size);
    }
  } finally {
    clock.mockRestore();
  }
});

it.each(['getter', 'iteration', 'usage'])(
  'classifies a throwing reply %s as infrastructure',
  async (kind) => {
    const cause =
      kind === 'iteration'
        ? new TypeError('provider field unreadable')
        : infrastructureError('provider field unreadable');
    const vectors = [[1], [1]];
    const reply = { vectors, usage: { inputTokens: 7 } };
    const field = kind === 'usage' ? 'usage' : 'vectors';
    const target = kind === 'iteration' ? (vectors[0] as number[]) : reply;
    Object.defineProperty(target, kind === 'iteration' ? Symbol.iterator : field, {
      get() {
        throw cause;
      },
    });
    const ctx = fakeContext();
    const judge = embeddingSimilarity({
      threshold: 0,
      model: {
        id: 'app:test',
        async embed() {
          return reply;
        },
      },
    });
    const error = await rejection(
      Promise.resolve(judge.score({ evalCase, output: 'actual', ctx })),
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(error).not.toBe(cause);
    expect(error.message).toContain(field);
    expect(error.message).not.toContain(cause.message);
    expect(error.cause).toBe(cause);
    expect(ctx.usage).toEqual(kind === 'usage' ? [] : [{ inputTokens: 7 }]);
  },
);

it('uses the validated coordinate snapshot without re-reading provider data', async () => {
  const coordinate = vi.fn().mockReturnValueOnce(1).mockReturnValue(0);
  const left = [1];
  Object.defineProperty(left, '0', { get: coordinate });
  const judge = embeddingSimilarity({
    threshold: 1,
    model: {
      id: 'app:test',
      async embed() {
        return { vectors: [left, [1]] };
      },
    },
  });
  await expect(
    Promise.resolve(judge.score({ evalCase, output: 'actual', ctx: fakeContext() })),
  ).resolves.toEqual({ value: 1, pass: true });
  expect(coordinate).toHaveBeenCalledTimes(1);
});

it.each(['same', 'cross'])('never inspects a rejected %s-realm picker promise', async (realm) => {
  const promise: Promise<string> =
    realm === 'same'
      ? Promise.reject(new Error('picker rejected'))
      : runInNewContext("Promise.reject(new Error('picker rejected'))");
  // The test owns the rejection. The scorer must only reject the result's type.
  void promise.catch(() => {});
  const then = vi.fn(() => {
    throw new Error('the picker return value was inspected');
  });
  void Object.defineProperty(promise, 'then', { get: then });
  const embed = vi.fn();
  const judge = embeddingSimilarity({
    model: { id: 'app:test', embed },
    threshold: 0,
    output: (() => promise) as unknown as () => string,
  });
  const run = await runEval(
    defineEval({
      name: 'embedding-picker',
      dataset: { cases: [evalCase] },
      task: () => 'actual',
      scorers: [judge],
    }),
  );
  expect(run.cases[0]?.trials[0]).toMatchObject({
    errorClass: 'misuse',
    error: { message: expect.stringContaining('output must be a nonempty string') },
  });
  expect(embed).not.toHaveBeenCalled();
  expect(then).not.toHaveBeenCalled();
});

it.each([200, 401])('does not await stream cleanup after the HTTP %s byte cap', async (status) => {
  const cleanup = Promise.withResolvers<void>();
  const cancel = vi.fn(() => cleanup.promise);
  const cap = status === 200 ? 8 * 1024 * 1024 : 64 * 1024;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(cap + 1));
    },
    cancel,
  });
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(body, { status }));
  const model = openaiEmbedding({ ...connection, fetch, requestTimeoutMs: 100 });
  try {
    const error = await rejection(model.embed(texts));
    expect(error.message).toContain(status === 200 ? 'reply exceeds' : 'HTTP 401');
    expect(isInfrastructureError(error)).toBe(true);
    expect(fetch.mock.calls[0]?.[1]?.signal?.reason).toBe(error);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  } finally {
    cleanup.resolve();
  }
});
