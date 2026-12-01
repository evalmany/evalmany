import { describe, expect, it } from 'vitest';
import { type DiffLine, jsonDiff, normalizeCases } from '../src/value-diff.js';

const show = (lines: readonly DiffLine[]) =>
  lines.map(({ kind, text }) => `${{ same: ' ', added: '+', removed: '-' }[kind]}${text}`);

describe('jsonDiff', () => {
  it('shows a changed and an added key', () => {
    const loaded = { a: 1, c: 3, z: 9 };
    const next = { a: 1, b: 2, c: 4, z: 9 };
    expect(show(jsonDiff(loaded, next))).toEqual([
      ' {',
      '   "a": 1,',
      '-  "c": 3,',
      '+  "b": 2,',
      '+  "c": 4,',
      '   "z": 9',
      ' }',
    ]);
  });

  it('shows a removed key with its whole value', () => {
    const loaded = { a: 1, stop: ['END', 'STOP'], z: 9 };
    const next = { a: 1, z: 9 };
    expect(show(jsonDiff(loaded, next))).toEqual([
      ' {',
      '   "a": 1,',
      '-  "stop": [',
      '-    "END",',
      '-    "STOP"',
      '-  ],',
      '   "z": 9',
      ' }',
    ]);
  });

  it('shows no change for keys in another order, at every depth', () => {
    const loaded = { b: { y: 1, x: [{ q: 1, p: 2 }] }, a: 'text' };
    const next = { a: 'text', b: { x: [{ p: 2, q: 1 }], y: 1 } };
    const diff = jsonDiff(loaded, next);
    expect(diff.every(({ kind }) => kind === 'same')).toBe(true);
    expect(diff.length).toBeGreaterThan(5);
  });

  it('shows one changed line inside a long list of cases', () => {
    const rows = (changed: string) =>
      Array.from({ length: 5000 }, (_, index) => ({
        id: `case-${index}`,
        input: index === 2500 ? changed : `input ${index}`,
      }));
    const diff = jsonDiff(rows('before'), rows('after'));
    expect(show(diff.filter(({ kind }) => kind !== 'same'))).toEqual([
      '-    "input": "before"',
      '+    "input": "after"',
    ]);
  });

  it('finds the fewest changed lines in the middle', () => {
    expect(show(jsonDiff(['a', 'b', 'c', 'd', 'e'], ['a', 'c', 'x', 'd', 'e']))).toEqual([
      ' [',
      '   "a",',
      '-  "b",',
      '   "c",',
      '+  "x",',
      '   "d",',
      '   "e"',
      ' ]',
    ]);
  });

  it('shows a whole removed block and a whole added block when the changed middle is very long', () => {
    // The first and last items differ, so no common start or end can be cut. One item in the middle
    // is the same in both lists: a longest common subsequence would keep it as `same`.
    const list = (prefix: string) =>
      Array.from({ length: 2500 }, (_, index) => (index === 1250 ? 'shared' : `${prefix}${index}`));
    const kinds = jsonDiff(list('a'), list('b')).map(({ kind }) => kind);
    expect(kinds.slice(1, 2501).every((kind) => kind === 'removed')).toBe(true);
    expect(kinds.slice(2501, 5001).every((kind) => kind === 'added')).toBe(true);
    expect(kinds.filter((kind) => kind === 'same')).toHaveLength(2); // `[` and `]`
  });

  it('refuses a value that is not JSON', () => {
    expect(() => jsonDiff({ n: Number.NaN }, {})).toThrow(TypeError);
  });
});

describe('normalizeCases', () => {
  it('returns plain objects with the fields in a fixed order and no null optional field', () => {
    const rows = [{ xfail: 'known', tags: ['t'], expected: null, input: 'x', id: 'a' }];
    const [row] = normalizeCases(rows);
    expect(Object.keys(row ?? {})).toEqual(['id', 'input', 'tags', 'xfail']);
    expect(row).toEqual({ id: 'a', input: 'x', tags: ['t'], xfail: 'known' });
  });

  it('leaves the rows that it was given as they are', () => {
    const rows = [{ id: 'a', input: 'x', expected: null }];
    normalizeCases(rows);
    expect(rows).toEqual([{ id: 'a', input: 'x', expected: null }]);
  });

  it('keeps the input shared and snapshots case marks', () => {
    const input = { message: 'hello' };
    const tags = ['tag'];
    const metadata = { priority: 1 };
    const [row] = normalizeCases([{ id: 'a', input, tags, metadata }]);
    expect(row?.['input']).toBe(input);
    expect(row).toEqual({ id: 'a', input, tags, metadata });

    tags.push('late');
    metadata.priority = 2;
    expect(row).toEqual({ id: 'a', input, tags: ['tag'], metadata: { priority: 1 } });
  });

  it('refuses what the shared validator refuses', () => {
    expect(() =>
      normalizeCases([
        { id: 'a', input: 'x' },
        { id: 'a', input: 'y' },
      ]),
    ).toThrow(/two cases with id "a"/);
    expect(() => normalizeCases([{ id: 'a', input: 'x', extra: 1 }])).toThrow(
      /unknown field "extra"/,
    );
  });

  it('gives the same diff for rows whose keys have another order', () => {
    const loaded = [{ id: 'a', input: 'x', tags: ['t'] }];
    const next = [{ tags: ['t'], input: 'x', id: 'a' }];
    expect(
      jsonDiff(normalizeCases(loaded), normalizeCases(next)).every(({ kind }) => kind === 'same'),
    ).toBe(true);
  });
});
