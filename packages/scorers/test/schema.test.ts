import { describe, expect, it } from 'vitest';
import { type StandardSchemaV1, schema } from '../src/index.js';
import { scoreOf } from './helpers.js';

/** A Standard Schema that requires a number at `age` and a string at `name`. */
const person: StandardSchemaV1 = {
  '~standard': {
    validate(value) {
      const issues: { message: string; path?: PropertyKey[] }[] = [];
      const record = value as Record<string, unknown>;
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
    expect(await scoreOf(schema({ schema: person }), { name: 'Ada', age: 36 })).toMatchObject({
      value: 1,
      pass: true,
    });
  });

  it('fails and lists the issues with their paths', async () => {
    const result = await scoreOf(schema({ schema: person }), { name: 3 });
    expect(result).toMatchObject({ value: 0, pass: false });
    expect(result.reason).toBe(
      'expected output to match the schema; 2 issues: name: must be a string; age: must be a number',
    );
  });

  it('caps the reason at five issues', async () => {
    const many: StandardSchemaV1 = {
      '~standard': {
        validate: () => ({
          issues: Array.from({ length: 7 }, (_, i) => ({ message: `bad ${i}`, path: [i] })),
        }),
      },
    };
    const result = await scoreOf(schema({ schema: many }), {});
    expect(result.reason).toContain('7 issues: 0: bad 0; 1: bad 1');
    expect(result.reason).toContain('4: bad 4; and 2 more');
    expect(result.reason).not.toContain('bad 5');
  });

  it('awaits an async validator', async () => {
    const scorer = schema({ schema: asyncPositive });
    expect(await scoreOf(scorer, 5)).toMatchObject({ pass: true });
    expect(await scoreOf(scorer, -1)).toMatchObject({
      pass: false,
      reason: expect.stringContaining('not positive'),
    });
  });

  it('reads the value to validate from the output picker', async () => {
    const scorer = schema<unknown, { body: unknown }, unknown>({
      schema: person,
      output: (o) => o.body,
    });
    expect((await scoreOf(scorer, { body: { name: 'Lin', age: 1 } })).pass).toBe(true);
  });

  it('propagates a validator that throws, so the trial errors', async () => {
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
    expect(() => schema({ schema: { validate: () => ({ value: 1 }) } as never })).toThrow(
      TypeError,
    );
  });
});
