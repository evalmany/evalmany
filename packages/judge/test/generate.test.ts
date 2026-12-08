import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  casesFromRows,
  type EvalCase,
  fromFunction,
  isInfrastructureError,
  type ModelClient,
  type ModelReply,
  type TokenUsage,
} from '@trialkit/core';
import { canonicalJson } from '@trialkit/core/util';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { type GenerateCasesOptions, generateCases } from '../src/generate.js';
import { casesV1 } from '../src/generation-templates.js';
import { fakeModel, rejection } from './helpers.js';

const SOURCE = { description: 'Short support tickets.' };
const envelopes = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/text-reply-envelopes.json', import.meta.url),
    'utf8',
  ),
) as { id: string; fields: Record<string, unknown>; valid: boolean }[];
const usageCases = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/custom-model-usage.json', import.meta.url), 'utf8'),
) as { id: string; raw?: unknown; counts?: unknown; outcome: string; draft?: TokenUsage }[];

/** A reply with `count` cases that have the inputs `n 1` to `n <count>`. */
function cases(count: number, name = 'n'): { cases: { input: string; expected: null }[] } {
  return {
    cases: Array.from({ length: count }, (_, index) => ({
      input: `${name} ${index + 1}`,
      expected: null,
    })),
  };
}

const replyOf = (count: number): string => JSON.stringify(cases(count));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('what a call asks and gives', () => {
  it('calls the model once and returns the rows with their provenance', async () => {
    const model = fakeModel([replyOf(3)], 'fake:cases');

    const result = await generateCases({ model, source: SOURCE, count: 3, seed: 5 });

    expect(model.requests).toHaveLength(1);
    expect(result.rows).toHaveLength(3);
    expect(result.rows.length + result.discarded).toBe(3);
    for (const row of result.rows) {
      expect(row.tags).toEqual(['generated']);
      expect(row.metadata).toMatchObject({
        generated: true,
        'generation.model': 'fake:cases',
        'generation.replyModel': 'fake-model-1',
        'generation.template': 'cases@1',
        'generation.seed': 5,
      });
      expect(Object.keys(row.metadata ?? {}).sort()).toEqual([
        'generated',
        'generation.model',
        'generation.promptHash',
        'generation.replyModel',
        'generation.seed',
        'generation.sourceHash',
        'generation.template',
      ]);
    }
  });

  it('makes the id of a row from the SHA-256 of the canonical JSON of its input', async () => {
    const input = { b: [1, 'two'], a: null };
    const model = fakeModel([JSON.stringify({ cases: [{ input, expected: 'x' }] })]);

    const { rows } = await generateCases({ model, source: SOURCE, count: 1 });

    const expected = createHash('sha256').update(canonicalJson(input), 'utf8').digest('hex');
    expect(rows[0]?.id).toBe(`generated-${expected}`);
    expect(canonicalJson(input)).toBe('{"a":null,"b":[1,"two"]}');
  });

  it('gives rows that casesFromRows accepts, with unique ids', async () => {
    const model = fakeModel([replyOf(20)]);

    const { rows } = await generateCases({ model, source: SOURCE, count: 20 });

    expect(casesFromRows(rows, { source: 'rows' })).toEqual(rows);
    expect(new Set(rows.map(({ id }) => id)).size).toBe(20);
  });

  it('gives each row a metadata object of its own', async () => {
    const model = fakeModel([replyOf(2)]);

    const { rows } = await generateCases({ model, source: SOURCE, count: 2 });
    const [first, second] = rows;
    if (first?.metadata) first.metadata['generation.model'] = 'changed';

    expect(second?.metadata?.['generation.model']).toBe('fake:judge');
  });

  it('records the same hashes for the same request, and other hashes for another one', async () => {
    const hashes = async (options: Partial<GenerateCasesOptions>) => {
      const model = fakeModel([replyOf(1)]);
      const { rows } = await generateCases({ model, source: SOURCE, count: 1, ...options });
      const metadata = rows[0]?.metadata ?? {};
      return [metadata['generation.sourceHash'], metadata['generation.promptHash']];
    };

    const base = await hashes({});
    expect(await hashes({})).toEqual(base);
    // The seed and the count are in the prompt, not in the source.
    const [sameSource, otherPrompt] = await hashes({ seed: 1 });
    expect(sameSource).toBe(base[0]);
    expect(otherPrompt).not.toBe(base[1]);
    expect((await hashes({ source: { description: 'Other tickets.' } }))[0]).not.toBe(base[0]);
  });

  it('adds no time, so that identical requests make identical rows', async () => {
    const make = async () => {
      const model = fakeModel([replyOf(2)]);
      return JSON.stringify(await generateCases({ model, source: SOURCE, count: 2, seed: 3 }));
    };

    expect(await make()).toBe(await make());
  });

  it('keeps the existing and seed cases as they are, and does not return the seeds', async () => {
    const seeds = [{ id: 's1', input: 'seed text', expected: 'seed answer', tags: ['t'] }];
    const existing = [{ id: 'e1', input: 'old text', metadata: { owner: 'me' } }];
    const copies = structuredClone({ seeds, existing });
    const model = fakeModel([replyOf(2)]);

    const { rows } = await generateCases({ model, source: { cases: seeds }, count: 2, existing });

    expect({ seeds, existing }).toEqual(copies);
    expect(rows.map(({ id }) => id)).not.toContain('s1');
    expect(rows.map(({ id }) => id)).not.toContain('e1');
  });

  it('sends the usage that the reply reported, and leaves it out when there was none', async () => {
    const usage = { inputTokens: 10, outputTokens: 2, cost: 0.5 };
    const withUsage = fakeModel([{ text: replyOf(1), usage }]);
    const without = fakeModel([replyOf(1)]);

    const first = await generateCases({ model: withUsage, source: SOURCE, count: 1 });
    const second = await generateCases({ model: without, source: SOURCE, count: 1 });

    expect(first.usage).toEqual(usage);
    expect(Object.hasOwn(second, 'usage')).toBe(false);
  });

  it.each(usageCases)('checks candidate reply usage: $id', async (row) => {
    const usage = 'raw' in row ? row.raw : row.counts;
    const generate = vi.fn(() => ({
      text: '',
      model: 'draft',
      json: cases(1),
      ...(usage !== undefined && { usage: usage as TokenUsage }),
    }));
    const draft = generateCases({
      model: fromFunction('fake:x', generate),
      source: SOURCE,
      count: 1,
    });
    if (row.outcome === 'error') {
      const error = await rejection(draft);
      expect(isInfrastructureError(error)).toBe(true);
      expect(error.message).toMatch(/^case generation reply unreadable: invalid usage/);
    } else {
      const result = await draft;
      expect(result.rows).toHaveLength(1);
      if (row.draft === undefined) {
        expect(Object.hasOwn(result, 'usage')).toBe(false);
      } else {
        expect(result.usage).toStrictEqual(row.draft);
        expect(result.usage).not.toBe(usage);
      }
    }
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it.each([
    { flat: {}, cachedInputTokens: 5, reasoningTokens: 4 },
    {
      flat: { cachedInputTokens: 0, reasoningTokens: 0 },
      cachedInputTokens: 0,
      reasoningTokens: 0,
    },
  ])('projects detailed usage without filling in output tokens: $flat', async (row) => {
    const usage = {
      inputTokens: 8,
      inputTokenDetails: { cacheReadTokens: 5 },
      outputTokenDetails: { reasoningTokens: 4 },
      ...row.flat,
    };
    const model = fakeModel([{ text: '', json: cases(1), usage }]);
    const draft = await generateCases({ model, source: SOURCE, count: 1 });
    expect(draft.usage).toStrictEqual({
      inputTokens: 8,
      cachedInputTokens: row.cachedInputTokens,
      reasoningTokens: row.reasoningTokens,
    });
  });

  it.each(['input', 'usage'] as const)('keeps the checked case when %s is read', async (field) => {
    const input = { body: 'checked' };
    const large = 'x'.repeat(70_000);
    let inputReads = 0;
    let usageReads = 0;
    const model = fromFunction('fake:x', () => ({
      text: '',
      model: 'draft',
      json: {
        cases: [
          {
            get input() {
              inputReads++;
              return field === 'input' && inputReads > 1 ? { body: large } : input;
            },
            expected: input,
          },
        ],
      },
      usage: {
        get cost() {
          usageReads++;
          if (field === 'usage') input.body = large;
          return 0;
        },
      },
    }));
    const draft = await generateCases({ model, source: SOURCE, count: 1 });
    const checked = { body: 'checked' };
    const id = `generated-${createHash('sha256').update(canonicalJson(checked)).digest('hex')}`;
    expect(draft.rows[0]?.id).toBe(id);
    expect(draft.rows[0]).toMatchObject({ input: checked, expected: checked });
    expect(draft.usage).toEqual({ cost: 0 });
    expect(inputReads).toBe(1);
    expect(usageReads).toBe(1);
  });
});

describe('options', () => {
  it('takes the default for each optional option that is undefined', async () => {
    const model = fakeModel([replyOf(1)]);

    // The types refuse an explicit undefined, and a JavaScript caller can pass it.
    const { rows } = await generateCases({
      model,
      source: SOURCE,
      count: 1,
      existing: undefined,
      seed: undefined,
      maxOutputTokens: undefined,
      temperature: undefined,
      requestTimeoutMs: undefined,
    } as never);

    const [request] = model.requests;
    expect(request?.maxOutputTokens).toBe(4096);
    expect(Object.hasOwn(request ?? {}, 'temperature')).toBe(false);
    expect(rows[0]?.metadata?.['generation.seed']).toBe(0);
  });

  it.each([
    ['existing', { existing: null }, TypeError, 'existing must be an array of cases, got null'],
    ['seed', { seed: null }, RangeError, 'seed must be an integer from 0 to 4294967295, got null'],
    ['temperature', { temperature: null }, RangeError, 'temperature must be a number from 0 to 2'],
  ])(
    'refuses null for %s: undefined is the way to say "not given"',
    async (_name, extra, kind, text) => {
      const model = fakeModel([replyOf(1)]);

      const error = await rejection(
        generateCases({ model, source: SOURCE, count: 1, ...extra } as never),
      );

      expect(error).toBeInstanceOf(kind);
      expect(error.message).toContain(text);
      expect(model.requests).toHaveLength(0);
    },
  );

  it('refuses options that are not an object', async () => {
    for (const options of [undefined, null, 'x', [1]]) {
      const error = await rejection(generateCases(options as never));
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toMatch(/^generateCases: options must be an object, got /);
    }
  });

  it.each([
    ['nothing', undefined],
    ['a string', 'openai:gpt'],
    ['no generate function', { id: 'x' }],
    ['no id', { generate: async () => ({ text: '', model: 'm' }) }],
  ])('refuses a model that is %s, before it asks for anything', async (_name, model) => {
    const error = await rejection(generateCases({ model, source: SOURCE, count: 1 } as never));

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toMatch(/^generateCases: model must be a ModelClient \(an id and a /);
  });
  it('checks a non-signal last and names generateCases in the refusal', async () => {
    const model = fakeModel([]);
    const signal = 'nope' as never;
    await expect(generateCases({ model, source: SOURCE, count: 1, signal })).rejects.toThrow(
      'generateCases: signal must be an AbortSignal, got "nope"',
    );
    await expect(
      generateCases({ model: null as never, source: SOURCE, count: 1, signal }),
    ).rejects.toThrow(/^generateCases: model must be a ModelClient/);
    await expect(generateCases({ model, source: SOURCE, count: 0, signal })).rejects.toThrow(
      /^generateCases: count/,
    );
    expect(model.requests).toEqual([]);
  });

  it('does not treat an option error as infrastructure', async () => {
    const model = fakeModel([replyOf(1)]);

    const error = await rejection(generateCases({ model, source: SOURCE, count: 0 }));

    expect(isInfrastructureError(error)).toBe(false);
  });

  it('reads sources, options and replies that come from another realm', async () => {
    const source = runInNewContext('({ cases: [{ id: "a", input: { q: [1] }, expected: "x" }] })');
    const reply = runInNewContext('({ cases: [{ input: { q: ["new"] }, expected: null }] })');
    const model = fakeModel([{ text: '', json: reply }]);

    const { rows } = await generateCases({ model, source: source as never, count: 1 });

    expect(rows).toHaveLength(1);
  });

  it('keeps each call apart when two run together', async () => {
    const first = fakeModel([replyOf(1)]);
    const second = fakeModel([replyOf(1)]);

    const [one, two] = await Promise.all([
      generateCases({ model: first, source: { description: 'one' }, count: 1, seed: 1 }),
      generateCases({ model: second, source: { description: 'two' }, count: 1, seed: 2 }),
    ]);

    expect(one.rows[0]?.metadata?.['generation.seed']).toBe(1);
    expect(two.rows[0]?.metadata?.['generation.seed']).toBe(2);
    expect(first.requests[0]?.messages[1]?.content).toContain('"description":"one"');
    expect(second.requests[0]?.messages[1]?.content).toContain('"description":"two"');
  });
});

describe('a failed call', () => {
  it('is an infrastructure error with the cause, whatever the client threw', async () => {
    for (const thrown of [new Error('boom'), Object.assign(new Error('x'), { status: 503 })]) {
      const model = fakeModel(() => {
        throw thrown;
      });

      const error = await rejection(generateCases({ model, source: SOURCE, count: 1 }));

      expect(isInfrastructureError(error)).toBe(true);
      expect(error.message).toBe(`case generation model call failed: ${thrown.message}`);
      expect(error.cause).toBe(thrown);
      expect(model.requests).toHaveLength(1);
    }
  });

  it('describes a value that is no error', async () => {
    const model: ModelClient = fromFunction('fake:x', () => Promise.reject('rate limited'));

    const error = await rejection(generateCases({ model, source: SOURCE, count: 1 }));

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toBe('case generation model call failed: "rate limited"');
    expect(error.cause).toBe('rate limited');
  });

  it('wraps a client that throws before it returns a promise', async () => {
    const model: ModelClient = {
      id: 'fake:sync',
      generate: () => {
        throw new Error('sync boom');
      },
    };

    const error = await rejection(generateCases({ model, source: SOURCE, count: 1 }));

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toBe('case generation model call failed: sync boom');
  });

  it('does not call the model a second time', async () => {
    const model = fakeModel(() => {
      throw new Error('down');
    });

    await rejection(generateCases({ model, source: SOURCE, count: 1 }));

    expect(model.requests).toHaveLength(1);
  });
});

describe('a reply that cannot be used', () => {
  it.each([
    ['no object', undefined],
    ['a string', 'text'],
    ['null', null],
  ])('is an infrastructure error when the client returns %s', async (_name, reply) => {
    const generate = vi.fn(async () => reply as unknown as ModelReply);
    const model = fromFunction('fake:x', generate);

    const error = await rejection(generateCases({ model, source: SOURCE, count: 1 }));

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toMatch(/^case generation reply unreadable:/);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it.each(envelopes)('checks the text reply envelope with structured cases: $id', async (row) => {
    const generate = vi.fn(() => ({ ...row.fields, json: cases(1) }) as ModelReply);
    const model = fromFunction('fake:x', generate);
    const draft = generateCases({ model, source: SOURCE, count: 1 });
    if (row.valid) {
      const { rows } = await draft;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.metadata?.['generation.replyModel']).toBe('draft');
    } else {
      const error = await rejection(draft);
      expect(isInfrastructureError(error)).toBe(true);
      expect(error.message).toMatch(/^case generation reply unreadable:/);
    }
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('uses each checked reply field without reading it again', async () => {
    const reads: string[] = [];
    const model = fromFunction('fake:x', () => ({
      get text() {
        reads.push('text');
        return '';
      },
      get model() {
        reads.push('model');
        return 'draft';
      },
      get json() {
        reads.push('json');
        return cases(1);
      },
      get usage() {
        reads.push('usage');
        return { cost: 0 };
      },
    }));
    const { rows, usage } = await generateCases({ model, source: SOURCE, count: 1 });
    expect(rows[0]?.metadata?.['generation.replyModel']).toBe('draft');
    expect(usage).toEqual({ cost: 0 });
    expect(reads).toEqual(['text', 'model', 'json', 'usage']);
  });

  it('is an infrastructure error when the structured reply is not JSON', async () => {
    const json = { cases: [{ input: Number.NaN, expected: null }] };
    const model = fakeModel([{ text: '', json }]);

    const error = await rejection(generateCases({ model, source: SOURCE, count: 1 }));

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toMatch(
      /^case generation reply unreadable: the structured output is not JSON/,
    );
  });

  it('is an infrastructure error when a structured output of another kind is not JSON', async () => {
    const text = JSON.stringify({ cases: [{ input: 'x', expected: null }] });
    const model = fakeModel([{ text, json: Number.NaN }]);

    const error = await rejection(generateCases({ model, source: SOURCE, count: 1 }));

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toMatch(
      /^case generation reply unreadable: the structured output is not JSON/,
    );
  });

  it.each([
    { id: 'values', inputs: ['checked'] },
    {
      id: 'bytes',
      inputs: ['x'.repeat(70_000)],
      error: 'the structured output has more than 65536 bytes',
    },
    { id: 'count', inputs: ['one', 'two'], error: '"cases" must have exactly 1 items, got 2' },
  ])('uses the canonical structured reply for $id', async (row) => {
    const json = cases(1);
    Object.defineProperty(json, 'toJSON', {
      value: () => ({ cases: row.inputs.map((input) => ({ input, expected: null })) }),
    });
    const model = fakeModel([{ text: '', json }]);
    const draft = generateCases({ model, source: SOURCE, count: 1 });
    if (row.error !== undefined) {
      const error = await rejection(draft);
      expect(isInfrastructureError(error)).toBe(true);
      expect(error.message).toBe(`case generation reply unreadable: ${row.error}`);
    } else {
      expect((await draft).rows.map(({ input }) => input)).toEqual(row.inputs);
    }
  });

  it.each([4096, 70_000])('bounds an unexpected field of %i characters', async (size) => {
    const key = 'x'.repeat(size);
    const model = fakeModel([{ text: '', json: { ...cases(1), [key]: true } }]);
    const error = await rejection(generateCases({ model, source: SOURCE, count: 1 }));
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message.length).toBeLessThan(512);
    expect(error.message).toContain(
      size > 65_536 ? 'the structured output has more than 65536 bytes' : 'unexpected field',
    );
  });

  it.each(['candidate', 'nested'])('wraps a provider throw from the %s field', async (where) => {
    const detail = 'x'.repeat(8192);
    const cause = { status: 503, message: detail };
    const item = {
      get input() {
        if (where === 'candidate') throw cause;
        return {
          get member(): never {
            throw cause;
          },
        };
      },
      expected: null,
    };
    const model = fakeModel([{ text: '', json: { cases: [item] } }]);
    const error = await rejection(generateCases({ model, source: SOURCE, count: 1 }));
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toMatch(
      /^case generation reply unreadable: the structured output is not JSON/,
    );
    expect(error.message.length).toBeLessThan(512);
    expect(error.message).not.toContain(detail);
    expect(error.cause).toBe(cause);
  });

  it('is an infrastructure error when a structured case has an undefined input', async () => {
    const model = fakeModel([
      { text: '', json: { cases: [{ input: undefined, expected: null }] } },
    ]);

    const error = await rejection(generateCases({ model, source: SOURCE, count: 1 }));

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toBe('case generation reply unreadable: cases[0]: missing field "input"');
  });

  it('is an infrastructure error, not a stack overflow, when a case is nested 30000 levels', async () => {
    const deep = `${'['.repeat(30_000)}${']'.repeat(30_000)}`;
    const model = fakeModel([`{"cases":[{"input":${deep},"expected":null}]}`]);

    const error = await rejection(generateCases({ model, source: SOURCE, count: 1 }));

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toContain('nested deeper than 500 levels');
  });

  it('keeps the cause of a reply that is not JSON, and of a case that is not valid', async () => {
    const notJson = await rejection(
      generateCases({ model: fakeModel(['nope']), source: SOURCE, count: 1 }),
    );
    const invalid = await rejection(
      generateCases({
        model: fakeModel(['{"cases":[{"input":"\\ud83d","expected":null}]}']),
        source: SOURCE,
        count: 1,
      }),
    );

    expect(notJson.cause).toBeInstanceOf(SyntaxError);
    expect(invalid.cause).toBeInstanceOf(TypeError);
  });

  it('writes nothing about the reply to the rows: a refused reply returns no row', async () => {
    const model = fakeModel([
      JSON.stringify({ cases: [{ input: 'ok', expected: null }, { input: 'two' }] }),
    ]);

    const error = await rejection(generateCases({ model, source: SOURCE, count: 2 }));

    expect(error.message).toBe(
      'case generation reply unreadable: cases[1]: missing field "expected"',
    );
  });
});

describe('the deadline', () => {
  // These tests are about a real timer: the deadline is a setTimeout, and a client that never
  // answers has no other way to end. The client never settles, so the outcome does not depend on
  // how long the timer takes.
  it('aborts the call and stops waiting for a client that never answers', async () => {
    const model = fakeModel(() => new Promise<never>(() => undefined));

    const error = await rejection(
      generateCases({ model, source: SOURCE, count: 1, requestTimeoutMs: 1 }),
    );

    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toBe('case generation model call failed: timed out after 1 ms');
    expect(model.signals[0]?.aborted).toBe(true);
    expect(model.requests).toHaveLength(1);
  });

  it('ignores a reply that comes late, also a failure', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      let settleLate: (reply: ModelReply | Error) => void = () => undefined;
      const model: ModelClient = fromFunction(
        'fake:slow',
        () =>
          new Promise<ModelReply>((resolve, reject) => {
            settleLate = (reply) => (reply instanceof Error ? reject(reply) : resolve(reply));
          }),
      );

      const error = await rejection(
        generateCases({ model, source: SOURCE, count: 1, requestTimeoutMs: 1 }),
      );
      settleLate(new Error('failed after the deadline'));
      await new Promise((resolve) => setImmediate(resolve));

      expect(error.message).toBe('case generation model call failed: timed out after 1 ms');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', record);
    }
  });

  it('does not let a late good reply change the outcome', async () => {
    let settleLate: (reply: ModelReply) => void = () => undefined;
    const model: ModelClient = fromFunction(
      'fake:slow',
      () =>
        new Promise<ModelReply>((resolve) => {
          settleLate = resolve;
        }),
    );

    const error = await rejection(
      generateCases({ model, source: SOURCE, count: 1, requestTimeoutMs: 1 }),
    );
    settleLate({ text: replyOf(1), model: 'late' });

    expect(error.message).toBe('case generation model call failed: timed out after 1 ms');
  });

  it('clears its timer after a reply and after a failure', async () => {
    const started: unknown[] = [];
    const cleared: unknown[] = [];
    const setTimer = globalThis.setTimeout;
    const clearTimer = globalThis.clearTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      ...args: Parameters<typeof setTimeout>
    ) => {
      const timer = setTimer(...args);
      started.push(timer);
      return timer;
    }) as typeof setTimeout);
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
      cleared.push(timer);
      clearTimer(timer);
    });

    await generateCases({ model: fakeModel([replyOf(1)]), source: SOURCE, count: 1 });
    await rejection(
      generateCases({
        model: fakeModel(() => {
          throw new Error('x');
        }),
        source: SOURCE,
        count: 1,
      }),
    );

    expect(cleared).toEqual(started);
    expect(started).toHaveLength(2);
  });

  it('gives the signal to the client, which is not aborted after a reply', async () => {
    const model = fakeModel([replyOf(1)]);

    await generateCases({ model, source: SOURCE, count: 1 });

    expect(model.signals[0]).toBeInstanceOf(AbortSignal);
    expect(model.signals[0]?.aborted).toBe(false);
  });

  it('does not call the model when the caller already aborted', async () => {
    const model = fakeModel([replyOf(1)]);
    const controller = new AbortController();
    const reason = new Error('cancelled');
    controller.abort(reason);
    await expect(
      generateCases({ model, source: SOURCE, count: 1, ...{ signal: controller.signal } }),
    ).rejects.toBe(reason);
    expect(model.requests).toHaveLength(0);
  });

  it('aborts an in-flight call even when the client ignores the signal', async () => {
    const started = Promise.withResolvers<AbortSignal | undefined>();
    const model = fromFunction('fake:slow', (_request, signal) => {
      started.resolve(signal);
      return new Promise<never>(() => undefined);
    });
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const result = generateCases({
      model,
      source: SOURCE,
      count: 1,
      ...{ signal: controller.signal },
    });
    const callSignal = await started.promise;
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    expect(callSignal?.aborted).toBe(true);
    expect(callSignal?.reason).toBe(reason);
  });

  it('discards a reply that a client returns after it aborted the caller', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    // The client returns the very promise that it made, so it wins the race with the abort.
    const model: ModelClient = {
      id: 'fake:abort',
      generate() {
        controller.abort(reason);
        return Promise.resolve({ text: replyOf(1), model: 'late' });
      },
    };
    await expect(
      generateCases({ model, source: SOURCE, count: 1, ...{ signal: controller.signal } }),
    ).rejects.toBe(reason);
  });

  it('discards a reply that comes after the deadline from a client that blocked the loop', async () => {
    // A timer cannot fire while the client blocks, so the deadline is the only check left.
    const model = fromFunction('fake:blocked', () => {
      for (const end = performance.now() + 20; performance.now() < end; );
      return Promise.resolve({ text: replyOf(1), model: 'late' });
    });
    const error = await rejection(
      generateCases({ model, source: SOURCE, count: 1, requestTimeoutMs: 1 }),
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toBe('case generation model call failed: timed out after 1 ms');
  });

  it('keeps the real cause of a client that failed while it blocked the loop', async () => {
    const cause = new Error('provider rejected the request');
    const model = fromFunction('fake:blocked', () => {
      for (const end = performance.now() + 20; performance.now() < end; );
      return Promise.reject(cause);
    });
    const error = await rejection(
      generateCases({ model, source: SOURCE, count: 1, requestTimeoutMs: 1 }),
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toBe('case generation model call failed: provider rejected the request');
    expect(error.cause).toBe(cause);
  });
});

describe('types', () => {
  it('takes exactly one kind of source, and infers the rows', () => {
    const model = fakeModel([replyOf(1)]);
    const accepts = (options: GenerateCasesOptions) => options;
    const twoKeys = { description: 'a', documents: [] };

    accepts({ model, source: { documents: [{ id: 'a', text: 'b' }] }, count: 1 });
    // @ts-expect-error A source has one key.
    accepts({ model, source: twoKeys, count: 1 });
    expectTypeOf(generateCases)
      .returns.resolves.toHaveProperty('discarded')
      .toEqualTypeOf<number>();
    expectTypeOf<Awaited<ReturnType<typeof generateCases>>['rows']>().toEqualTypeOf<
      EvalCase<unknown, unknown>[]
    >();
  });

  it('has a reply schema that the template names and the request sends', async () => {
    const model = fakeModel([replyOf(1)]);

    await generateCases({ model, source: SOURCE, count: 1 });

    expect(model.requests[0]?.jsonSchema).toEqual({ name: casesV1.id, schema: casesV1.schema });
  });
});
