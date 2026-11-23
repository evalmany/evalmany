import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { type CaseRowsOptions, casesFromRows } from '../src/index.js';
import { readSpec, revive } from './helpers.js';

interface Call {
  why: string;
  rows: unknown;
  options: unknown;
  cases?: unknown;
  error?: string;
}

// The Python tests run the same file with `cases_from_rows`.
const { calls } = readSpec<{ calls: Call[] }>('fixtures/case-rows.json');

/** The message of the `TypeError` that the call throws. Fails when the call does not throw. */
function messageOf(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    return (error as TypeError).message;
  }
  throw new Error('expected the call to throw');
}

describe('casesFromRows', () => {
  it('has calls that return cases and calls that throw in the shared fixture', () => {
    // A fixture that lost its calls must not pass.
    expect(calls.filter((call) => call.cases !== undefined).length).toBeGreaterThanOrEqual(2);
    expect(calls.filter((call) => call.error !== undefined).length).toBeGreaterThanOrEqual(25);
  });

  it.each(calls)('$why', ({ rows, options, cases, error }) => {
    const call = () => casesFromRows(revive(rows), revive(options) as CaseRowsOptions);
    if (error === undefined) {
      expect(call()).toStrictEqual(cases);
    } else {
      expect(messageOf(call)).toBe(error.replaceAll('{fn}', 'casesFromRows'));
    }
  });

  it('names source when options are missing and refuses a non-object', () => {
    const rows = [{ id: 'a', input: 1 }];
    const text = 'casesFromRows: source must be a non-empty string, got undefined';
    expect(messageOf(() => casesFromRows(rows, undefined as unknown as CaseRowsOptions))).toBe(
      text,
    );
    expect(messageOf(() => casesFromRows(rows, 'cases.yaml' as unknown as CaseRowsOptions))).toBe(
      'casesFromRows: options must be an object, got "cases.yaml"',
    );
  });

  it('takes lines that are undefined as no lines', () => {
    const options = { source: 'cases.yaml', lines: undefined } as unknown as CaseRowsOptions;
    expect(messageOf(() => casesFromRows([{ id: 'a' }], options))).toBe(
      'cases.yaml: row 1: dataset.cases[0].input is required',
    );
  });

  it('takes rows and metadata that were made in another realm', () => {
    // A row from a driver, or from `fetch().json()` in Jest, has the prototypes of its own realm.
    const rows = runInNewContext(
      '[{ id: "a", input: { n: 1 }, tags: ["x"], metadata: { k: "v" }, expected: null }]',
    );
    const cases = casesFromRows(rows, { source: 'tickets table' });
    expect(JSON.stringify(cases)).toBe(
      '[{"id":"a","input":{"n":1},"tags":["x"],"metadata":{"k":"v"}}]',
    );
  });

  it('does not change the rows that it is given, and returns new objects', () => {
    const rows = [
      {
        id: 'a',
        input: { n: 1 },
        expected: null,
        tags: null,
        metadata: null,
        skip: null,
        xfail: null,
      },
      { id: 'b', input: null, expected: false, tags: ['x'], metadata: { k: 'v' } },
    ];
    const before = structuredClone(rows);
    const cases = casesFromRows(rows, { source: 'tickets table' });
    expect(rows).toStrictEqual(before);
    expect(cases.some((evalCase, index) => evalCase === rows[index])).toBe(false);
    expect(cases).toStrictEqual([
      { id: 'a', input: { n: 1 } },
      { id: 'b', input: null, expected: false, tags: ['x'], metadata: { k: 'v' } },
    ]);
  });

  it('does not change an earlier row when a later row is refused', () => {
    const rows = [{ id: 'a', input: 1, expected: null }, { id: 'b' }];
    const before = structuredClone(rows);
    expect(messageOf(() => casesFromRows(rows, { source: 'tickets table' }))).toBe(
      'tickets table: row 2: dataset.cases[1].input is required',
    );
    expect(rows).toStrictEqual(before);
  });
});
