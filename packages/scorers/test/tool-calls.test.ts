import { defineEval, runEval } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import { type ToolCallSpec, toolCalls } from '../src/index.js';
import { COMPARE } from '../src/tool-calls.js';
import { scoreOf } from './helpers.js';

// A support agent that refunds an order: it looks the customer up, finds the order, then refunds.
const lookup: ToolCallSpec = { name: 'lookup_customer', args: { email: 'ada@example.com' } };
const find: ToolCallSpec = { name: 'find_order', args: { customer: 'c-1', status: 'paid' } };
const refund: ToolCallSpec = { name: 'refund', args: { order: 'o-9', amount: 12.5 } };
const trace = [lookup, find, refund];

it.each([8, 32])('reads and compares each needed call once for passing lists of %i', (size) => {
  const call = (name: string) => ({ name, args: {}, result: undefined, error: false });
  const wanted = Array.from({ length: size }, (_, index) => call(String(index)));
  const noise = call('extra');
  for (const order of ['exact', 'inOrder'] as const) {
    const list = order === 'exact' ? wanted : wanted.flatMap((item) => [noise, item]);
    let comparisons = 0;
    let reads = 0;
    const actual = new Proxy(list, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    const result = COMPARE[order](wanted, actual, {
      same(want, got) {
        comparisons++;
        return want.name === got.name;
      },
      show: (item) => item.name,
      missingResult: () => '',
    });
    expect(result).toEqual({ hits: size, total: size, mismatch: undefined });
    expect.soft({ comparisons, reads }, order).toEqual({
      comparisons: list.length,
      reads: list.length,
    });
  }
});

describe('toolCalls with the order exact', () => {
  it('treats an explicit undefined option as the default', async () => {
    const options = {};
    Object.assign(options, {
      name: undefined,
      order: undefined,
      argsMatch: undefined,
      output: undefined,
      expected: undefined,
    });
    const scorer = toolCalls(options);
    expect(scorer).toMatchObject({ name: 'tool-calls', version: '1' });
    expect(await scoreOf(scorer, trace, trace)).toMatchObject({ pass: true, value: 1 });
  });

  it('passes the same calls in the same order', async () => {
    expect(await scoreOf(toolCalls(), trace, trace)).toEqual({
      value: 1,
      pass: true,
      reason: 'matched 3 of 3 calls',
    });
  });

  it('fails a wrong order and names the first call that differs', async () => {
    const result = await scoreOf(toolCalls(), [lookup, refund, find], trace);
    expect(result).toEqual({
      value: 2 / 3,
      pass: false,
      reason:
        'call 2: expected find_order({"customer":"c-1","status":"paid"}), ' +
        'got refund({"amount":12.5,"order":"o-9"}); matched 2 of 3 calls',
    });
  });

  it('gives partial credit for a skipped call, not zero for the calls after it', async () => {
    const result = await scoreOf(toolCalls(), [find, refund], trace);
    expect(result).toMatchObject({ value: 2 / 3, pass: false });
    expect(result.reason).toMatch(/^call 1: expected lookup_customer\(.*\), got find_order\(/);
  });

  it('fails an extra call', async () => {
    const result = await scoreOf(toolCalls(), [...trace, { name: 'delete_account' }], trace);
    expect(result).toEqual({
      value: 0.75,
      pass: false,
      reason: 'call 4: unexpected delete_account({}); matched 3 of 4 calls',
    });
  });

  it('fails when the agent stops early', async () => {
    const result = await scoreOf(toolCalls(), [lookup, find], trace);
    expect(result).toMatchObject({ value: 2 / 3, pass: false });
    expect(result.reason).toMatch(/^call 3: expected refund\(.*\), got no call; /);
  });

  it('counts a duplicate call as a call', async () => {
    const twice = [find, find];
    expect(await scoreOf(toolCalls(), twice, twice)).toMatchObject({ value: 1, pass: true });
    expect(await scoreOf(toolCalls(), [find], twice)).toMatchObject({ value: 0.5, pass: false });
    expect(await scoreOf(toolCalls(), [find, find, find], twice)).toMatchObject({
      value: 2 / 3,
      pass: false,
    });
  });

  it('passes an agent that made no call when none was expected, and fails one that did', async () => {
    expect(await scoreOf(toolCalls(), [], [])).toEqual({
      value: 1,
      pass: true,
      reason: 'matched 0 of 0 calls',
    });
    expect(await scoreOf(toolCalls(), [lookup], [])).toMatchObject({ value: 0, pass: false });
  });

  it('gives 0 when nothing matches', async () => {
    expect(await scoreOf(toolCalls(), [refund], [lookup])).toMatchObject({ value: 0 });
  });
});

describe('toolCalls with the order inOrder', () => {
  const scorer = toolCalls({ order: 'inOrder' });

  it('passes the same calls, and also with other calls between and after them', async () => {
    expect(await scoreOf(scorer, trace, trace)).toMatchObject({ value: 1, pass: true });
    const noisy = [{ name: 'search_docs' }, lookup, { name: 'log' }, find, refund, { name: 'log' }];
    expect(await scoreOf(scorer, noisy, trace)).toEqual({
      value: 1,
      pass: true,
      reason: 'matched 3 of 3 calls',
    });
  });

  it('fails calls in another order, and says where the search started', async () => {
    const result = await scoreOf(scorer, [lookup, refund, find], trace);
    expect(result).toMatchObject({ value: 2 / 3, pass: false });
    expect(result.reason).toMatch(/^expected call 3, refund\(.*\), not found after call 3; /);
  });

  it('fails a missing call and names it', async () => {
    const result = await scoreOf(scorer, [find, refund], trace);
    expect(result).toMatchObject({ value: 2 / 3, pass: false });
    expect(result.reason).toMatch(/^expected call 1, lookup_customer\(.*\), not found; /);
  });

  it('needs each duplicate to occur', async () => {
    const twice = [find, find];
    expect(await scoreOf(scorer, [find], twice)).toMatchObject({ value: 0.5, pass: false });
    expect(await scoreOf(scorer, [find, refund, find], twice)).toMatchObject({ pass: true });
  });

  it('skips an output call that matches too early to leave room for the rest', async () => {
    const search = (query: string): ToolCallSpec => ({ name: 'search', args: { query } });
    const result = await scoreOf(
      scorer,
      [search('b'), search('a'), search('b')],
      [search('a'), search('b')],
    );
    expect(result).toMatchObject({ value: 1, pass: true });
  });

  it('rejects an empty expected list, which would pass for any output', () => {
    expect(() => toolCalls({ order: 'inOrder', expected: [] })).toThrow(
      'tool-calls: expected needs at least one call for the order "inOrder"',
    );
  });
});

describe('toolCalls with the order any', () => {
  const scorer = toolCalls({ order: 'any' });

  it('passes the same calls in any order, and with other calls', async () => {
    expect(await scoreOf(scorer, [refund, lookup, find], trace)).toMatchObject({
      value: 1,
      pass: true,
    });
    expect(await scoreOf(scorer, [{ name: 'log' }, refund, find, lookup], trace)).toMatchObject({
      value: 1,
      pass: true,
    });
  });

  it('gives the share of expected calls that were made, and names the first missing', async () => {
    const result = await scoreOf(scorer, [refund], trace);
    expect(result).toMatchObject({ value: 1 / 3, pass: false });
    expect(result.reason).toMatch(
      /^expected call 1, lookup_customer\(.*\), not found; matched 1 of 3/,
    );
  });

  it('needs one call for each duplicate', async () => {
    expect(await scoreOf(scorer, [find], [find, find])).toMatchObject({ value: 0.5, pass: false });
    expect(await scoreOf(scorer, [refund, find, find], [find, find])).toMatchObject({ pass: true });
  });

  it('does not let one call serve two expected calls', async () => {
    const result = await scoreOf(
      toolCalls({ order: 'any', argsMatch: 'subset' }),
      [find],
      [
        { name: 'find_order', args: { status: 'paid' } },
        { name: 'find_order', args: { customer: 'c-1' } },
      ],
    );
    expect(result).toMatchObject({ value: 0.5, pass: false });
  });

  it('pairs calls so that as many as possible match, whatever the order of the lists', async () => {
    const loose = { name: 'find_order', args: { status: 'paid' } };
    const strict = { name: 'find_order', args: { status: 'paid', customer: 'c-1' } };
    const subset = toolCalls({ order: 'any', argsMatch: 'subset' });
    // The loose call matches both output calls, and the strict call matches only the first. A pass
    // that gives the first output call to the loose call leaves the strict call without a pair.
    for (const output of [
      [strict, loose],
      [loose, strict],
    ]) {
      expect(await scoreOf(subset, output, [loose, strict])).toMatchObject({
        value: 1,
        pass: true,
      });
      expect(await scoreOf(subset, output, [strict, loose])).toMatchObject({
        value: 1,
        pass: true,
      });
    }
  });

  it('rejects an empty expected list', () => {
    expect(() => toolCalls({ order: 'any', expected: [] })).toThrow(
      'tool-calls: expected needs at least one call for the order "any"',
    );
  });
});

describe('toolCalls argument matching', () => {
  const found = { name: 'find_order', args: { customer: 'c-1', status: 'paid', limit: 10 } };

  it('compares arguments by value, in any key order, at any depth', async () => {
    const nested = { name: 'ship', args: { to: { city: 'Oslo', zip: '0150' }, items: [1, 2] } };
    const reordered = { name: 'ship', args: { items: [1, 2], to: { zip: '0150', city: 'Oslo' } } };
    expect(await scoreOf(toolCalls(), [reordered], [nested])).toMatchObject({ pass: true });
    const other = { name: 'ship', args: { items: [2, 1], to: { zip: '0150', city: 'Oslo' } } };
    expect(await scoreOf(toolCalls(), [other], [nested])).toMatchObject({ pass: false });
  });

  it('fails an argument with a different value, a missing one and an extra one', async () => {
    const scorer = toolCalls();
    expect(
      (await scoreOf(scorer, [{ ...found, args: { ...found.args, limit: 11 } }], [found])).pass,
    ).toBe(false);
    expect(
      (await scoreOf(scorer, [{ name: 'find_order', args: { customer: 'c-1' } }], [found])).pass,
    ).toBe(false);
    expect(
      (await scoreOf(scorer, [found], [{ name: 'find_order', args: { customer: 'c-1' } }])).pass,
    ).toBe(false);
  });

  it('does not equate a number with its text, or null with a missing argument', async () => {
    const scorer = toolCalls();
    expect(
      (await scoreOf(scorer, [{ name: 't', args: { n: '1' } }], [{ name: 't', args: { n: 1 } }]))
        .pass,
    ).toBe(false);
    expect(
      (await scoreOf(scorer, [{ name: 't', args: { n: null } }], [{ name: 't', args: {} }])).pass,
    ).toBe(false);
  });

  it('treats a call without args as a call with no arguments', async () => {
    expect(
      (await scoreOf(toolCalls(), [{ name: 'ping' }], [{ name: 'ping', args: {} }])).pass,
    ).toBe(true);
    expect(
      (await scoreOf(toolCalls(), [{ name: 'ping', args: { a: 1 } }], [{ name: 'ping' }])).pass,
    ).toBe(false);
  });

  it('with subset, accepts more arguments in the output, at any depth', async () => {
    const scorer = toolCalls({ argsMatch: 'subset' });
    const want = [{ name: 'find_order', args: { customer: 'c-1', filter: { status: 'paid' } } }];
    const got = [
      {
        name: 'find_order',
        args: { customer: 'c-1', limit: 10, filter: { status: 'paid', since: '2024' } },
      },
    ];
    expect(await scoreOf(scorer, got, want)).toMatchObject({ value: 1, pass: true });
    expect(await scoreOf(scorer, want, got)).toMatchObject({ pass: false });
  });

  it('with subset, still needs the listed values to be equal, and arrays to be equal', async () => {
    const scorer = toolCalls({ argsMatch: 'subset' });
    expect(
      (await scoreOf(scorer, [found], [{ name: 'find_order', args: { status: 'open' } }])).pass,
    ).toBe(false);
    expect(
      (
        await scoreOf(
          scorer,
          [{ name: 't', args: { ids: [1, 2, 3] } }],
          [{ name: 't', args: { ids: [1, 2] } }],
        )
      ).pass,
    ).toBe(false);
  });

  it('with subset, expects no arguments to accept any arguments', async () => {
    expect(
      (await scoreOf(toolCalls({ argsMatch: 'subset' }), [found], [{ name: 'find_order' }])).pass,
    ).toBe(true);
  });

  it('with ignore, compares the names only, and shows the names only', async () => {
    const scorer = toolCalls({ argsMatch: 'ignore' });
    expect(await scoreOf(scorer, [found, refund], [{ name: 'find_order' }, refund])).toMatchObject({
      value: 1,
      pass: true,
    });
    const result = await scoreOf(scorer, [found], [{ name: 'refund' }]);
    expect(result.reason).toBe('call 1: expected refund, got find_order; matched 0 of 1 calls');
  });

  it('with ignore, does not look at the arguments, so they need not be JSON', async () => {
    const scorer = toolCalls({ argsMatch: 'ignore' });
    const result = await scoreOf(
      scorer,
      [{ name: 'f', args: { run() {} } }],
      [{ name: 'f', args: 'x' as never }],
    );
    expect(result.pass).toBe(true);
  });

  it('leaves out an argument that is undefined or a function, as JSON does', async () => {
    const got = [{ name: 'find', args: { id: 1, filter: undefined, callback() {} } }];
    expect(await scoreOf(toolCalls(), got, [{ name: 'find', args: { id: 1 } }])).toMatchObject({
      pass: true,
    });
  });

  it('compares the JSON that toJSON gives, so that a Date equals its text', async () => {
    const got = [{ name: 'book', args: { at: new Date('2024-05-01T10:00:00.000Z') } }];
    const want = [{ name: 'book', args: { at: '2024-05-01T10:00:00.000Z' } }];
    expect(await scoreOf(toolCalls(), got, want)).toMatchObject({ pass: true });
  });

  it('ignores other properties of a call, such as the id that an SDK adds', async () => {
    const got = [{ id: 'call_1', type: 'function', name: 'ping', args: {} }];
    expect(await scoreOf(toolCalls(), got, [{ name: 'ping' }])).toMatchObject({ pass: true });
  });

  it('applies each argument mode to each order', async () => {
    const want = [{ name: 'find_order', args: { customer: 'c-1' } }];
    const got = [{ name: 'noise' }, found];
    for (const order of ['inOrder', 'any'] as const) {
      expect((await scoreOf(toolCalls({ order, argsMatch: 'equal' }), got, want)).pass).toBe(false);
      expect((await scoreOf(toolCalls({ order, argsMatch: 'subset' }), got, want)).pass).toBe(true);
      expect((await scoreOf(toolCalls({ order, argsMatch: 'ignore' }), got, want)).pass).toBe(true);
    }
  });
});

describe('toolCalls options', () => {
  it('uses explicit match-mode option names and rejects the old names', async () => {
    const scorer = toolCalls({ argsMatch: 'subset', resultsMatch: 'equal' } as never);
    const actual = [{ name: 'find', args: { id: 1, extra: true }, result: 2 }];
    const expected = [{ name: 'find', args: { id: 1 }, result: 2 }];
    expect(await scoreOf(scorer, actual, expected)).toMatchObject({ pass: true });
    expect(() => toolCalls({ args: 'subset' } as never)).toThrow('"args" is not an option');
    expect(() => toolCalls({ results: 'equal' } as never)).toThrow('"results" is not an option');
  });

  it('reads the calls from the output picker, and the expected calls as a literal', async () => {
    const scorer = toolCalls({
      output: (output: { reply: string; calls: ToolCallSpec[] }) => output.calls,
      expected: trace,
    });
    expect(await scoreOf(scorer, { reply: 'done', calls: trace })).toMatchObject({ pass: true });
  });

  it('reads the expected calls from a function of the expected value of the case', async () => {
    const scorer = toolCalls({
      expected: (expected: { calls: ToolCallSpec[] }) => expected.calls,
    });
    expect(await scoreOf(scorer, trace, { calls: trace })).toMatchObject({ pass: true });
  });

  it('has the name and version, and takes another name', () => {
    expect(toolCalls()).toMatchObject({ name: 'tool-calls', version: '1' });
    expect(toolCalls({ name: 'refund-flow' }).name).toBe('refund-flow');
  });

  it('throws at creation for a bad order or a bad args mode', () => {
    expect(() => toolCalls({ order: 'sorted' as never })).toThrow(
      'tool-calls: order must be "exact", "inOrder" or "any", got "sorted"',
    );
    expect(() => toolCalls({ order: 'toString' as never })).toThrow(TypeError);
    expect(() => toolCalls({ argsMatch: 'loose' as never })).toThrow(
      'tool-calls: argsMatch must be "equal", "subset" or "ignore", got "loose"',
    );
  });

  it('throws at creation for expected calls that are not valid', () => {
    expect(() => toolCalls({ expected: 'refund' as never })).toThrow(
      'tool-calls: expected must be an array of tool calls, got "refund"',
    );
    expect(() => toolCalls({ expected: [{ name: '' }] })).toThrow(
      'tool-calls: expected call 1 must have a name that is not empty, got ""',
    );
  });

  it('throws when the case has no expected calls', async () => {
    await expect(scoreOf(toolCalls(), trace)).rejects.toThrow(
      'tool-calls: case case-1 has no expected value',
    );
  });
});

describe('toolCalls refuses what it cannot compare', () => {
  it('throws for output that is no array of calls', async () => {
    await expect(scoreOf(toolCalls(), 'refund' as never, trace)).rejects.toThrow(
      'tool-calls: output must be an array of tool calls, got "refund"',
    );
    const picked = toolCalls({ output: (output: { calls?: ToolCallSpec[] }) => output.calls });
    await expect(scoreOf(picked, {}, trace)).rejects.toThrow(
      'tool-calls: output must be an array of tool calls, got undefined',
    );
  });

  it('throws for a call without a name, naming the call', async () => {
    await expect(scoreOf(toolCalls(), [lookup, { args: {} }] as never, trace)).rejects.toThrow(
      'tool-calls: output call 2 must have a name that is not empty, got undefined',
    );
    await expect(scoreOf(toolCalls(), [null] as never, trace)).rejects.toThrow(
      'tool-calls: output call 1 must be an object with a name, got null',
    );
  });

  it('throws for arguments that are text, such as the JSON that some SDKs return', async () => {
    const raw = [{ name: 'refund', args: '{"order":"o-9"}' }] as never;
    await expect(scoreOf(toolCalls(), raw, trace)).rejects.toThrow(
      'tool-calls: output call 1 (refund): args must be an object, got "{\\"order\\":\\"o-9\\"}"',
    );
    await expect(scoreOf(toolCalls(), [{ name: 'a', args: [1] }], trace)).rejects.toThrow(
      /args must be an object/,
    );
  });

  it.each([
    ['a Set', { s: new Set() }],
    ['a bigint', { n: 2n }],
    ['a Map', { m: new Map() }],
    ['NaN', { n: Number.NaN }],
    ['a nested class instance', { who: new (class User {})() }],
  ])('throws for arguments that hold %s, which are not JSON', async (_label, args) => {
    await expect(scoreOf(toolCalls(), [{ name: 'f', args }], trace)).rejects.toThrow(
      /^tool-calls: output call 1 \(f\): args are not JSON: /,
    );
  });

  it('throws for arguments that are deeper than the JSON limit instead of overflowing the stack', async () => {
    let deep: Record<string, unknown> = {};
    for (let level = 0; level < 600; level++) deep = { next: deep };
    await expect(scoreOf(toolCalls(), [{ name: 'f', args: deep }], trace)).rejects.toThrow(
      /args are not JSON: /,
    );
  });

  it('throws for a circular argument', async () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    await expect(scoreOf(toolCalls(), [{ name: 'f', args: circular }], trace)).rejects.toThrow(
      /args are not JSON: /,
    );
  });

  it('refuses expected arguments that are not JSON when the scorer is made', () => {
    expect(() => toolCalls({ expected: [{ name: 'f', args: { amount: 2n } }] })).toThrow(
      /^tool-calls: expected call 1 \(f\): args are not JSON: /,
    );
  });
});

it.each([
  { name: 'a sparse list', bad: new Array<ToolCallSpec>(1), reason: 'call 1 is missing' },
  ...[7, null, [7]].map((converted) => ({
    name: `an args hook returning ${JSON.stringify(converted)}`,
    bad: [{ name: lookup.name, args: { toJSON: () => converted } }],
    reason: 'args must produce a JSON object',
  })),
  ...[NaN, 0.5, -1, Infinity].map((length) => ({
    name: `a call list reporting length ${length}`,
    bad: new Proxy([lookup], {
      get(target, key, receiver) {
        return key === 'length' ? length : Reflect.get(target, key, receiver);
      },
    }),
    reason: 'array length must be an unsigned 32-bit integer',
  })),
])('validates $name as fixed, picked and output calls', async ({ bad, reason }) => {
  expect(() => toolCalls({ expected: bad })).toThrow(reason);
  const run = async (side: 'expected' | 'output') =>
    runEval(
      defineEval({
        name: 'malformed-call-snapshot',
        dataset: { cases: [{ id: 'c', input: '', expected: [lookup] }] },
        task: () => 'raw',
        scorers: [
          toolCalls({
            expected: () => (side === 'expected' ? bad : [lookup]),
            output: () => (side === 'output' ? bad : [lookup]),
          }),
        ],
      }),
    );
  const wanted = (await run('expected')).cases[0]?.trials[0];
  const actual = (await run('output')).cases[0]?.trials[0];
  expect(wanted).toMatchObject({ outcome: 'error', errorClass: 'misuse', scores: [] });
  expect(wanted?.error?.message).toContain(reason);
  expect(actual?.outcome).toBe('fail');
  expect(actual?.scores[0]?.reason).toContain(reason);
});

it('compares a JSON object returned by an args hook', async () => {
  const row = [{ name: lookup.name, args: { toJSON: () => lookup.args } }];
  expect((await scoreOf(toolCalls({ expected: row }), [lookup])).pass).toBe(true);
});

describe('toolCalls under runEval', () => {
  const dataset = (expected: unknown) => ({
    id: 'agent',
    cases: [{ id: 'refund', input: 'refund order o-9', expected }],
  });

  it('passes a case whose agent made the expected calls', async () => {
    const result = await runEval(
      defineEval({
        name: 'agent',
        dataset: dataset(trace),
        task: async () => ({ calls: trace }),
        scorers: [toolCalls({ output: (output: { calls: ToolCallSpec[] }) => output.calls })],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'pass' });
    expect(result.cases[0]?.trials[0]?.scores[0]).toMatchObject({ name: 'tool-calls', value: 1 });
  });

  it('fails a case whose agent made the wrong calls, with the first difference as the reason', async () => {
    const result = await runEval(
      defineEval({
        name: 'agent',
        dataset: dataset(trace),
        task: async () => ({ calls: [lookup, refund] }),
        scorers: [toolCalls({ output: (output: { calls: ToolCallSpec[] }) => output.calls })],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'fail', failures: 1, errors: 0 });
    expect(result.cases[0]?.trials[0]?.scores[0]?.reason).toMatch(/^call 2: expected find_order/);
  });

  it('fails a case whose agent gave arguments that are not JSON: a wrong answer', async () => {
    const result = await runEval(
      defineEval({
        name: 'agent',
        dataset: dataset(trace),
        task: async () => ({ calls: [{ name: 'refund', args: { amount: 2n } }] }),
        scorers: [toolCalls({ output: (output: { calls: ToolCallSpec[] }) => output.calls })],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'fail', failures: 1, errors: 0 });
  });

  it('ends a case in error when its expected arguments are not JSON: a mistake of the dataset', async () => {
    const result = await runEval(
      defineEval({
        name: 'agent',
        dataset: dataset({ amount: 2 }),
        task: async () => ({ calls: trace }),
        scorers: [
          toolCalls({
            output: (output: { calls: ToolCallSpec[] }) => output.calls,
            // A picker can build a value that a dataset could not hold.
            expected: (expected: { amount: number }) => [
              { name: 'refund', args: { amount: BigInt(expected.amount) } },
            ],
          }),
        ],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result.cases[0]?.reason).toContain(
      'tool-calls: expected call 1 (refund): args are not JSON',
    );
  });

  it('ends a case in error when the order is any and the expected list is empty', async () => {
    const result = await runEval(
      defineEval({
        name: 'agent',
        dataset: dataset([]),
        task: async () => ({ calls: trace }),
        scorers: [
          toolCalls({ order: 'any', output: (output: { calls: ToolCallSpec[] }) => output.calls }),
        ],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error', errors: 1 });
  });
});
