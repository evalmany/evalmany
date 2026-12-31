import { readFileSync } from 'node:fs';
import type { ModelReply, TokenUsage } from '@evalmany/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type GenerateCasesOptions, type GeneratedCases, generateCases } from '../src/generate.js';
import { casesV1 } from '../src/generation-templates.js';
import { type FakeModel, fakeModel, rejection } from './helpers.js';

// The same fixtures run in Python: python/judge/tests/test_generate_fixtures.py.
const folder = new URL('../../../spec/fixtures/generate-cases/', import.meta.url);
const readFixture = (name: string): Row[] =>
  (JSON.parse(readFileSync(new URL(name, folder), 'utf8')) as { calls: Row[] }).calls;

type ErrorClass = 'TypeError' | 'RangeError' | 'infrastructure';

interface Row {
  why: string;
  options: Record<string, unknown> & { count: number };
  reply?: Script;
  throws?: string;
  request?: {
    user?: string;
    promptBytes?: number;
    maxOutputTokens: number;
    temperature?: number;
    sourceHash: string;
    promptHash: string;
  };
  result?: { rows: unknown[]; discarded: number; usage?: TokenUsage };
  error?: { class: ErrorClass; message: string };
}

interface Script {
  text?: string;
  textOf?: unknown;
  json?: unknown;
  model?: string;
  usage?: TokenUsage;
}

/** The data of a fixture tag: `$repeatString` and `$nested` have these fields. */
interface TagData {
  text: string;
  count: number;
  levels: number;
}

function nested(levels: number): unknown {
  let value: unknown = [];
  for (let level = 1; level < levels; level++) value = [value];
  return value;
}

/** Turns the tags of a fixture into values: `$number`, `$repeatString` and `$nested`. */
function revive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(revive);
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value);
  const [first] = entries;
  if (entries.length === 1 && first !== undefined) {
    const [tag, data] = first;
    // The fixtures are ours: a tag has the data that the spec README names for it.
    const fields = data as TagData;
    if (tag === '$number') return Number(data);
    if (tag === '$repeatString') return fields.text.repeat(fields.count);
    if (tag === '$nested') return nested(fields.levels);
  }
  return Object.fromEntries(entries.map(([key, member]) => [key, revive(member)]));
}

function replyFor(script: Script | undefined, count: number): ModelReply {
  if (script === undefined) {
    const cases = Array.from({ length: count }, (_, index) => ({
      input: `candidate ${index + 1}`,
      expected: null,
    }));
    return { text: '', model: 'fake-model-1', json: { cases } };
  }
  const { textOf, text = '', model = 'fake-model-1', json, usage } = revive(script) as Script;
  return {
    text: textOf === undefined ? text : JSON.stringify(textOf),
    model,
    ...(json !== undefined && { json }),
    ...(usage !== undefined && { usage }),
  };
}

const withName = (message: string) =>
  message
    .replaceAll('{fn}', 'generateCases')
    .replaceAll('{maxOutputTokens}', 'maxOutputTokens')
    .replaceAll('{requestTimeoutMs}', 'requestTimeoutMs');

function run(row: Row, model: FakeModel): Promise<GeneratedCases> {
  return generateCases({
    model,
    ...(revive(row.options) as Record<string, unknown>),
  } as unknown as GenerateCasesOptions);
}

function expectedOf<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture row lacks a field that this test reads');
  return value;
}

describe('options that are refused', () => {
  it.each(readFixture('options.json'))('$why', async (row) => {
    const model = fakeModel(() => replyFor(undefined, row.options.count));
    const expected = expectedOf(row.error);

    const error = await rejection(run(row, model));

    expect(error).toBeInstanceOf(expected.class === 'TypeError' ? TypeError : RangeError);
    expect(error.message).toBe(withName(expected.message));
    expect(model.requests).toEqual([]);
  });
});

describe('the request', () => {
  // The clock stands still: a fixture limit of 1 ms cannot expire on a busy machine.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(readFixture('requests.json'))('$why', async (row) => {
    const model = fakeModel(() => replyFor(undefined, row.options.count));
    const expected = expectedOf(row.request);

    const result = await run(row, model);

    const [request] = model.requests;
    const [system, user] = request?.messages ?? [];
    expect([system?.role, user?.role]).toEqual(['system', 'user']);
    expect(system?.content).toBe(casesV1.system);
    if (expected.user !== undefined) {
      expect(user?.content).toBe(expected.user);
    } else {
      const bytes = new TextEncoder().encode((system?.content ?? '') + (user?.content ?? ''));
      expect(bytes.length).toBe(expected.promptBytes);
    }
    expect(request?.jsonSchema).toEqual({ name: 'cases', schema: casesV1.schema });
    expect(request?.maxOutputTokens).toBe(expected.maxOutputTokens);
    expect(request?.temperature).toBe(expected.temperature);
    // No temperature in the request unless the caller set one: not even the key.
    expect(Object.hasOwn(request ?? {}, 'temperature')).toBe(expected.temperature !== undefined);
    for (const { metadata } of result.rows) {
      expect(metadata?.['generation.sourceHash']).toBe(expected.sourceHash);
      expect(metadata?.['generation.promptHash']).toBe(expected.promptHash);
    }
  });
});

describe('the rows, or the error', () => {
  it.each(readFixture('replies.json'))('$why', async (row) => {
    const model = fakeModel(
      row.throws === undefined
        ? () => replyFor(row.reply, row.options.count)
        : () => {
            throw new Error(row.throws);
          },
      'fake:cases',
    );

    if (row.error === undefined) {
      const expected = revive(expectedOf(row.result)) as NonNullable<Row['result']>;
      const result = await run(row, model);

      expect(JSON.parse(JSON.stringify(result.rows))).toEqual(expected.rows);
      expect(result.discarded).toBe(expected.discarded);
      expect(result.usage).toEqual(expected.usage);
      // No usage key unless the reply had usage.
      expect(Object.hasOwn(result, 'usage')).toBe(expected.usage !== undefined);
    } else {
      const error = await rejection(run(row, model));

      expect(error.name).toBe('InfrastructureError');
      expect(error.message).toBe(withName(row.error.message));
    }
    expect(model.requests).toHaveLength(1);
  });
});
