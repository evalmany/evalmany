import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { datasetHash } from '../src/hash.js';
import type { Dataset } from '../src/index.js';
import { canonicalJson } from '../src/util.js';
import { readSpec } from './helpers.js';

const fixture = readSpec<{ dataset: Dataset<unknown>; canonical: string; hash: string }>(
  'fixtures/dataset-hash.json',
);
const numbers = readSpec<{ cases: { value: number; canonical: string }[] }>(
  'fixtures/numbers.json',
);

describe('dataset hash', () => {
  it('matches the shared fixture', async () => {
    const cases = fixture.dataset.cases.map(
      ({ id, input, expected, tags, metadata, skip, xfail }) => ({
        id,
        input,
        expected,
        tags,
        metadata,
        skip,
        xfail,
      }),
    );
    expect(canonicalJson(cases)).toBe(fixture.canonical);
    expect(`sha256:${createHash('sha256').update(fixture.canonical).digest('hex')}`).toBe(
      fixture.hash,
    );
    expect(await datasetHash(fixture.dataset)).toBe(fixture.hash);
  });

  it.each(numbers.cases)(
    'formats $value as $canonical, like the other implementations',
    ({ value, canonical }) => {
      expect(canonicalJson(value)).toBe(canonical);
    },
  );

  it('ignores key order and the dataset id, but not the content', async () => {
    const a = await datasetHash({ id: 'a', cases: [{ id: '1', input: { x: 1, y: 2 } }] });
    const b = await datasetHash({ id: 'b', cases: [{ input: { y: 2, x: 1 }, id: '1' }] });
    const c = await datasetHash({ id: 'a', cases: [{ id: '1', input: { x: 1, y: 3 } }] });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it.each(
    readSpec<{ cases: { value: unknown; canonical: string }[] }>('fixtures/canonical-json.json')
      .cases,
  )('formats $canonical like the other implementations', ({ value, canonical }) => {
    expect(canonicalJson(value)).toBe(canonical);
  });

  it('rejects lone surrogates, as RFC 8785 requires', () => {
    for (const text of readSpec<{ invalid: string[] }>('fixtures/canonical-json.json').invalid) {
      expect(() => canonicalJson(text)).toThrow(TypeError);
      expect(() => canonicalJson({ [text]: 1 })).toThrow(TypeError);
    }
  });

  it('writes array holes as null', () => {
    // biome-ignore lint/suspicious/noSparseArray: the hole is the case under test.
    expect(canonicalJson([1, , 3])).toBe('[1,null,3]');
  });

  it('rejects values that are not JSON values', () => {
    for (const value of [Number.NaN, 1n, new Map([['a', 1]]), new Set([1]), new Uint8Array(2)]) {
      expect(() => canonicalJson({ value })).toThrow(TypeError);
    }
  });
});
