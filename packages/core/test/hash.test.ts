import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson, type Dataset, datasetHash } from '../src/index.js';
import { readSpec } from './helpers.js';

const fixture = readSpec<{ dataset: Dataset<unknown>; canonical: string; hash: string }>(
  'fixtures/dataset-hash.json',
);
const numbers = readSpec<{ cases: { value: number; canonical: string }[] }>(
  'fixtures/numbers.json',
);

describe('dataset hash', () => {
  it('matches the shared fixture', async () => {
    const cases = fixture.dataset.cases.map(({ id, input, expected, tags, metadata }) => ({
      id,
      input,
      expected,
      tags,
      metadata,
    }));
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

  it('rejects values that JSON cannot represent', () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson({ n: 1n })).toThrow(TypeError);
  });
});
