import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalCases, datasetHash, hashedCases } from '../src/hash.js';
import type { Dataset, Metadata } from '../src/index.js';
import { MAX_JSON_DEPTH } from '../src/json.js';
import { canonicalJson } from '../src/util.js';
import { nested, readSpec, revive } from './helpers.js';

/** The error that the function throws, or `undefined`. */
function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

const fixture = readSpec<{
  dataset: Dataset<unknown>;
  canonical: string;
  hash: string;
  testForm: { dataset: Dataset<unknown>; canonical: string; hash: string };
  nullFields: { dataset: Dataset<unknown>; canonical: string; hash: string };
  invalid: { cases: { why: string; dataset: Dataset<unknown>; error: string }[] };
}>('fixtures/dataset-hash.json');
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

  it('hashes the cases of the test form, which have no input, like the shared fixture', async () => {
    const { testForm } = fixture;
    expect(canonicalJson(hashedCases(testForm.dataset))).toBe(testForm.canonical);
    expect(await datasetHash(testForm.dataset)).toBe(testForm.hash);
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

  it('hashes the fields that are null like the shared fixture does', async () => {
    const { nullFields } = fixture;
    expect(canonicalJson(hashedCases(nullFields.dataset))).toBe(nullFields.canonical);
    expect(await datasetHash(nullFields.dataset)).toBe(nullFields.hash);
  });

  it.each(['expected', 'tags', 'metadata', 'skip', 'xfail'])(
    'hashes a %s that is null like an absent field, so a JSON dataset has one hash',
    async (field) => {
      const absent = await datasetHash({ id: 'd', cases: [{ id: 'a', input: 'x' }] });
      const given = await datasetHash({
        id: 'd',
        cases: [{ id: 'a', input: 'x', [field]: null }],
      } as unknown as Dataset<unknown>);
      expect(given).toBe(absent);
    },
  );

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
      // The line of an event writes a number the same way.
      expect(JSON.stringify(value)).toBe(canonical);
    },
  );

  it.each(fixture.invalid.cases.map((row) => [row.why, row] as const))(
    'refuses a dataset with %s, and names the first value that is not JSON',
    async (_, { dataset, error }) => {
      const thrown = thrownBy(() => canonicalCases(revive(dataset) as Dataset<unknown>));
      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as TypeError).message).toBe(error);
      await expect(datasetHash(revive(dataset) as Dataset<unknown>)).rejects.toThrow(
        new TypeError(error),
      );
    },
  );

  it('ignores key order and the dataset id, but not the content', async () => {
    const a = await datasetHash({ id: 'a', cases: [{ id: '1', input: { x: 1, y: 2 } }] });
    const b = await datasetHash({ id: 'b', cases: [{ input: { y: 2, x: 1 }, id: '1' }] });
    const c = await datasetHash({ id: 'a', cases: [{ id: '1', input: { x: 1, y: 3 } }] });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  const canonicalFile = readSpec<{
    cases: { value: unknown; canonical: string }[];
    invalid: { why: string; value: unknown; reason: string }[];
    limit: { levels: number; reason: string };
  }>('fixtures/canonical-json.json');

  it.each(canonicalFile.cases)(
    'formats $canonical like the other implementations',
    ({ value, canonical }) => {
      expect(canonicalJson(value)).toBe(canonical);
    },
  );

  it.each(canonicalFile.invalid.map((row) => [row.why, row] as const))(
    'rejects %s, with the reason of the other implementations',
    (_, { value, reason }) => {
      const thrown = thrownBy(() => canonicalJson(revive(value)));
      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as TypeError).message).toBe(`canonicalJson: ${reason}`);
    },
  );

  it('has the depth limit of the fixture', () => {
    expect(canonicalFile.limit.levels).toBe(MAX_JSON_DEPTH);
  });

  it.each(['arrays', 'objects'] as const)('writes %s with as many levels as the limit', (of) => {
    const { levels } = canonicalFile.limit;
    const text = canonicalJson(nested(levels, of));
    expect(text.startsWith(of === 'arrays' ? '['.repeat(levels) : '{"k":{"k":')).toBe(true);
    expect(text.length).toBeGreaterThanOrEqual(2 * levels);
  });

  it.each(['arrays', 'objects'] as const)('rejects %s with one level more', (of) => {
    const { levels, reason } = canonicalFile.limit;
    const thrown = thrownBy(() => canonicalJson(nested(levels + 1, of)));
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as TypeError).message).toBe(`canonicalJson: ${reason}`);
  });

  it('gives a value that holds itself the same reason, and does not run out of stack', () => {
    const array: unknown[] = [];
    array.push(array);
    const object: Record<string, unknown> = {};
    object.self = object;
    for (const cycle of [array, object]) {
      const thrown = thrownBy(() => canonicalJson(cycle));
      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as TypeError).message).toBe(`canonicalJson: ${canonicalFile.limit.reason}`);
    }
  });

  it('counts the levels of the value that toJSON gives, not a level for the object', () => {
    const holder = { toJSON: () => nested(MAX_JSON_DEPTH, 'arrays') };
    expect(canonicalJson(holder)).toBe(canonicalJson(nested(MAX_JSON_DEPTH, 'arrays')));
    expect(() => canonicalJson([holder])).toThrow(TypeError);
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
