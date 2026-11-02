import { describe, expect, it } from 'vitest';
import { type StandardSchemaV1, schema } from '../src/index.js';
import { scoreOf } from './helpers.js';

/** A Standard Schema that requires a number at `age` and a string at `name`. */
const person: StandardSchemaV1 = {
  '~standard': {
    validate(value) {
      const issues: { message: string; path?: PropertyKey[] }[] = [];
      const record = value as { name?: unknown; age?: unknown } | null | undefined;
      if (typeof record?.name !== 'string')
        issues.push({ message: 'must be a string', path: ['name'] });
      if (typeof record?.age !== 'number')
        issues.push({ message: 'must be a number', path: ['age'] });
      return issues.length > 0 ? { issues } : { value };
    },
  },
};

/** An async schema, the way some validators behave. */
const asyncPositive: StandardSchemaV1 = {
  '~standard': {
    validate: async (value) =>
      typeof value === 'number' && value > 0
        ? { value }
        : { issues: [{ message: 'not positive' }] },
  },
};

describe('schema', () => {
  it('passes when the output satisfies the schema', async () => {
    expect(await scoreOf(schema({ schema: person }), { name: 'Ada', age: 36 })).toEqual({
      value: 1,
      pass: true,
      reason: 'expected output to match the schema; it does',
    });
  });

  it('fails and lists the issues with their paths', async () => {
    const result = await scoreOf(schema({ schema: person }), { name: 3 });
    expect(result).toMatchObject({ value: 0, pass: false });
    expect(result.reason).toBe(
      'expected output to match the schema; 2 issues: name: must be a string; age: must be a number',
    );
  });

  it('says 1 issue for one issue', async () => {
    const result = await scoreOf(schema({ schema: person }), { name: 'Ada' });
    expect(result.reason).toBe(
      'expected output to match the schema; 1 issue: age: must be a number',
    );
  });

  it('writes the path of an issue with its keys and indexes, and no path with none', async () => {
    const issues = [
      { message: 'at the root' },
      { message: 'empty path', path: [] },
      { message: 'plain keys', path: ['a', 0, Symbol.for('s')] },
      { message: 'path objects', path: [{ key: 'b' }, { key: 1 }, 'c'] },
    ];
    const scorer = schema({ schema: { '~standard': { validate: () => ({ issues }) } } });
    expect((await scoreOf(scorer, {})).reason).toBe(
      'expected output to match the schema; 4 issues: at the root; empty path; a.0.Symbol(s): plain keys; b.1.c: path objects',
    );
  });

  it('caps the reason at five issues', async () => {
    const issuesOf = (count: number): StandardSchemaV1 => ({
      '~standard': {
        validate: () => ({
          issues: Array.from({ length: count }, (_, i) => ({ message: `bad ${i}`, path: [i] })),
        }),
      },
    });
    const seven = await scoreOf(schema({ schema: issuesOf(7) }), {});
    expect(seven.reason).toContain('7 issues: 0: bad 0; 1: bad 1');
    expect(seven.reason).toContain('4: bad 4; and 2 more');
    expect(seven.reason).not.toContain('bad 5');
    // Five issues are listed in full, with no "and 0 more"; the sixth is the first one to be counted.
    expect((await scoreOf(schema({ schema: issuesOf(5) }), {})).reason).toBe(
      'expected output to match the schema; 5 issues: 0: bad 0; 1: bad 1; 2: bad 2; 3: bad 3; 4: bad 4',
    );
    expect((await scoreOf(schema({ schema: issuesOf(6) }), {})).reason).toBe(
      'expected output to match the schema; 6 issues: 0: bad 0; 1: bad 1; 2: bad 2; 3: bad 3; 4: bad 4; and 1 more',
    );
  });

  it('awaits an async validator', async () => {
    const scorer = schema({ schema: asyncPositive });
    expect(await scoreOf(scorer, 5)).toMatchObject({ pass: true });
    expect(await scoreOf(scorer, -1)).toMatchObject({
      pass: false,
      reason: 'expected output to match the schema; 1 issue: not positive',
    });
  });

  it('reads the value to validate from the output picker', async () => {
    const scorer = schema({
      schema: person,
      output: (output: { body: unknown }) => output.body,
    });
    expect((await scoreOf(scorer, { body: { name: 'Lin', age: 1 } })).pass).toBe(true);
  });

  // The scorer does not catch what the validator throws. Core sorts the throw: a plain error is a
  // `fail` with the message as the reason, an error about infrastructure is an `error` (see run.test.ts).
  it('lets a validator that throws propagate, for core to sort', async () => {
    const broken: StandardSchemaV1 = {
      '~standard': {
        validate() {
          throw new Error('validator crashed');
        },
      },
    };
    await expect(scoreOf(schema({ schema: broken }), 1)).rejects.toThrow('validator crashed');
  });

  it('throws at creation for a value that is not a Standard Schema', () => {
    const message = (name: string) =>
      new TypeError(
        `${name}: schema must follow Standard Schema v1 (an object with a '~standard'.validate function)`,
      );
    expect(() => schema({ schema: { validate: () => ({ value: 1 }) } as never })).toThrow(
      message('schema'),
    );
    expect(() => schema({ name: 'mine', schema: { '~standard': {} } as never })).toThrow(
      message('mine'),
    );
  });
});
