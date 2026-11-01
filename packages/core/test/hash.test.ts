import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { datasetHash, hashedCases } from '../src/hash.js';
import type { Dataset, Metadata } from '../src/index.js';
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
    expect(canonicalJson(hashedCases(fixture.dataset))).toBe(fixture.canonical);
    expect(`sha256:${createHash('sha256').update(fixture.canonical).digest('hex')}`).toBe(
      fixture.hash,
    );
    expect(await datasetHash(fixture.dataset)).toBe(fixture.hash);
  });

  it('hashes a field that has no value like an absent field', async () => {
    const absent = await datasetHash({ id: 'd', cases: [{ id: 'a', input: 'x' }] });
    const empty = await datasetHash({
      id: 'd',
      cases: [{ id: 'a', input: 'x', expected: null, tags: [], metadata: {} }],
    });
    // The repository forbids an explicit `undefined` for an optional field, but JavaScript allows it.
    const undefinedFields = await datasetHash({
      id: 'd',
      cases: [{ id: 'a', input: 'x', expected: undefined, tags: undefined, metadata: undefined }],
    } as unknown as Dataset<unknown>);
    expect(empty).toBe(absent);
    expect(undefinedFields).toBe(absent);
  });

  it.each([
    ['an expected value that is 0', { expected: 0 }],
    ['an expected value that is false', { expected: false }],
    ['an expected value that is an empty string', { expected: '' }],
    ['an expected value that is an empty array', { expected: [] }],
    ['an expected value that is an empty object', { expected: {} }],
    ['one tag', { tags: [''] }],
    ['one metadata entry', { metadata: { k: false } }],
    ['a skip mark', { skip: 'later' }],
    ['an xfail mark', { xfail: 'bug' }],
  ])('does not hash %s like an absent field', async (_, fields) => {
    const absent = await datasetHash({ id: 'd', cases: [{ id: 'a', input: 'x' }] });
    const changed = await datasetHash({ id: 'd', cases: [{ id: 'a', input: 'x', ...fields }] });
    expect(changed).not.toBe(absent);
  });

  it('keeps a null input, because the input is not optional', () => {
    expect(canonicalJson(hashedCases({ id: 'd', cases: [{ id: 'a', input: null }] }))).toBe(
      '[{"id":"a","input":null}]',
    );
  });

  it('does not leave out an empty value that is not JSON', async () => {
    // An empty Map is not an empty object: it is not a JSON value, so it must not hash silently.
    const metadata = new Map() as unknown as Metadata;
    await expect(
      datasetHash({ id: 'd', cases: [{ id: 'a', input: 'x', metadata }] }),
    ).rejects.toThrow(TypeError);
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
