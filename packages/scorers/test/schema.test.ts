import { defineEval, infrastructureError, runEval } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { type StandardSchemaV1, schema } from '../src/index.js';
import { readFixture, scoreOf } from './helpers.js';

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

  it.each([
    ['no schema option', {}],
    ['a null schema', { schema: null }],
    ['an undefined schema', { schema: undefined }],
    ['a number', { schema: 5 }],
  ])('throws at creation, with a message that names the option, for %s', (_name, options) => {
    expect(() => schema(options as never)).toThrow(
      "schema: schema must follow Standard Schema v1 (an object with a '~standard'.validate function)",
    );
  });
});

/**
 * ArkType returns its failure as one class instance: an array of errors that is its own `issues`.
 * An error is a class instance, and a path is an array class that fills itself in its
 * constructor. Standard Schema describes the shape of a result, not its prototype. `map` on such a
 * path makes `[0]` of an empty one, so the scorer writes a path with `Array.from`; the error
 * without a path below fails with `map`.
 */
class ArkLikePath extends Array<PropertyKey> {
  constructor(...keys: PropertyKey[]) {
    super();
    this.push(...keys);
  }
}

class ArkLikeError {
  readonly path: ArkLikePath;
  readonly #message: string;

  constructor(message: string, ...keys: PropertyKey[]) {
    this.#message = message;
    this.path = new ArkLikePath(...keys);
  }

  get message(): string {
    return this.#message;
  }
}

class ArkLikeFailure extends Array<ArkLikeError> {
  get issues(): this {
    return this;
  }
}

function arkLikeFailure(...errors: ArkLikeError[]): ArkLikeFailure {
  const failure = new ArkLikeFailure();
  failure.push(...errors);
  return failure;
}

/** A schema whose validator returns `result`, whatever its class. */
function returning(result: unknown): StandardSchemaV1 {
  return { '~standard': { validate: () => result as never } };
}

describe('schema with a result that is a class instance', () => {
  it('fails with the messages of a failure that is its own `issues`', async () => {
    const failure = arkLikeFailure(
      new ArkLikeError('must be a string', 'name'),
      new ArkLikeError('must be a number', 'items', 0),
      new ArkLikeError('must be an object'),
    );
    expect(await scoreOf(schema({ schema: returning(failure) }), {})).toEqual({
      value: 0,
      pass: false,
      reason:
        'expected output to match the schema; 3 issues: name: must be a string; items.0: must be a number; must be an object',
    });
  });

  it('lists at most five issues of a class-based failure', async () => {
    const errors = Array.from({ length: 7 }, (_, index) => new ArkLikeError(`bad ${index}`, index));
    const { reason } = await scoreOf(schema({ schema: returning(arkLikeFailure(...errors)) }), {});
    expect(reason).toContain('7 issues: 0: bad 0; 1: bad 1');
    expect(reason).toContain('4: bad 4; and 2 more');
    expect(reason).not.toContain('bad 5');
  });

  it('passes a success that has a `value` getter and no `issues`', async () => {
    class Success {
      get value(): number {
        return 42;
      }
    }
    expect(await scoreOf(schema({ schema: returning(new Success()) }), {})).toMatchObject({
      value: 1,
      pass: true,
    });
  });
});

/**
 * A failure whose class has a strict constructor: it refuses a number, and `slice` and `map` give
 * it one to make their result. The scorer reads its slots without copying that container.
 */
class StrictFailure extends Array<ArkLikeError> {
  constructor(...errors: ArkLikeError[]) {
    super();
    for (const error of errors) {
      if (!(error instanceof ArkLikeError)) throw new TypeError('a failure holds errors only');
      this.push(error);
    }
  }

  get issues(): this {
    return this;
  }
}

describe('schema with an issues container that has a strict constructor', () => {
  it('reports the issues', async () => {
    const failure = new StrictFailure(
      new ArkLikeError('must be a string', 'name'),
      new ArkLikeError('must be a number', 'age'),
    );
    expect(await scoreOf(schema({ schema: returning(failure) }), {})).toEqual({
      value: 0,
      pass: false,
      reason:
        'expected output to match the schema; 2 issues: name: must be a string; age: must be a number',
    });
  });
});

const fixture = readFixture<{
  schemaIssues: { why: string; issues: unknown; outcome: 'fail' | 'error'; reason?: string }[];
}>('scorers.json');

async function issueRun(validate: (value: unknown) => unknown) {
  return runEval(
    defineEval({
      name: 'schema-issue-reads',
      dataset: { cases: [{ id: 'c', input: '' }] },
      task: () => 'raw',
      scorers: [schema({ schema: { '~standard': { validate } } } as never)],
    }),
  );
}

for (const result of [
  false,
  0,
  '',
  null,
  [],
  [{ message: 'bad' }],
  {},
  { issues: 'bad' },
  { issues: [{ message: 1 }] },
  { issues: [{ message: 'bad', path: [{ key: {} }] }] },
]) {
  it(`rejects a malformed validator result as misuse: ${JSON.stringify(result)}`, async () => {
    const run = await issueRun(() => result);
    expect(run.cases[0]?.reason).toContain('schema: validator returned invalid');
    expect(run.cases[0]?.trials[0]).toMatchObject({
      outcome: 'error',
      errorClass: 'misuse',
      scores: [],
    });
  });
}

it.each(fixture.schemaIssues)('checks every schema issue: $why', async (row) => {
  const run = await issueRun(() => ({ issues: row.issues }));
  const item = run.cases[0];
  expect(item?.outcome).toBe(row.outcome);
  if (row.outcome === 'error') {
    expect(item?.reason).toContain(row.reason);
    expect(item?.trials[0]).toMatchObject({ errorClass: 'misuse', scores: [] });
  } else {
    expect(item?.trials[0]?.scores).toMatchObject([
      { value: 0, pass: false, ...(row.reason !== undefined && { reason: row.reason }) },
    ]);
  }
});

it.each([{ issues: new Array(1) }, { issues: [{ message: 'bad', path: new Array(1) }] }])(
  'refuses sparse issue and path slots as misuse',
  async (result) => {
    const run = await issueRun(() => result);
    expect(run.cases[0]?.trials[0]).toMatchObject({
      outcome: 'error',
      errorClass: 'misuse',
      scores: [],
    });
  },
);

describe.each(['issues', 'issues[0].path'] as const)('schema %s array lengths', (location) => {
  it.each(['private count', -1, 1.5, 2 ** 32])('refuses an invalid count (%j)', async (length) => {
    let lengthReads = 0;
    let itemReads = 0;
    const withLength = <T>(items: T[]) =>
      new Proxy(items, {
        get(target, key, receiver) {
          if (key === 'length') {
            lengthReads++;
            return length;
          }
          itemReads++;
          return Reflect.get(target, key, receiver);
        },
      });
    const issues =
      location === 'issues'
        ? withLength([{ message: 'bad' }])
        : [{ message: 'bad', path: withLength(['where']) }];
    const run = await issueRun(() => ({ issues }));
    expect(run.cases[0]?.trials[0]).toMatchObject({
      outcome: 'error',
      errorClass: 'misuse',
      scores: [],
    });
    expect(run.cases[0]?.trials[0]?.error?.message).toBe(
      `schema: validator returned invalid ${location}; expected an array or null`,
    );
    expect(lengthReads).toBe(1);
    expect(itemReads).toBe(0);
  });
});

it('reads class message, path, and key getters once each', async () => {
  const reads = new Set<string>();
  const once = (key: string) => {
    if (reads.has(key)) throw new Error(`${key} was read twice`);
    reads.add(key);
  };
  class Segment {
    get key() {
      once('key');
      return '';
    }
  }
  class Issue {
    get message() {
      once('message');
      return 'bad';
    }
    get path() {
      once('path');
      return [new Segment()];
    }
  }
  const run = await issueRun(() => ({ issues: [new Issue()] }));
  expect(run.cases[0]?.trials[0]?.scores).toMatchObject([
    { pass: false, reason: 'expected output to match the schema; 1 issue: : bad' },
  ]);
  expect([...reads]).toEqual(['message', 'path', 'key']);
});

it('classifies throws from returned members, not throws from the validator, as misuse', async () => {
  const original = new Error('member inaccessible');
  const result = {
    issues: [
      {
        get message(): string {
          throw original;
        },
      },
    ],
  };
  const read = await issueRun(() => result);
  expect(read.cases[0]?.trials[0]).toMatchObject({ errorClass: 'misuse', scores: [] });
  let caught: unknown;
  try {
    await scoreOf(schema({ schema: returning(result) }), {});
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ cause: original });
  const thrown = await issueRun(() => {
    throw original;
  });
  expect(thrown.cases[0]?.outcome).toBe('fail');
  for (const signal of [
    infrastructureError('member store is down'),
    new DOMException('member cancelled', 'AbortError'),
  ]) {
    const run = await issueRun(() => ({
      issues: [
        {
          get message() {
            throw signal;
          },
        },
      ],
    }));
    expect(run.cases[0]?.trials[0]).toMatchObject({ errorClass: 'infrastructure', scores: [] });
  }
});
