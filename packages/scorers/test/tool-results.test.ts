import { defineEval, infrastructureError, runEval, type Span } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import { isMisuse } from '../../core/src/errors.js';
import { type ToolCallSpec, type ToolCallsOptions, toolCalls } from '../src/index.js';
import { caseOf, ctx, readFixture, scoreOf } from './helpers.js';

interface ResultCase {
  name: string;
  options: ToolCallsOptions<unknown, unknown>;
  expected: ToolCallSpec[];
  output?: unknown;
  pickCalls?: boolean;
  spans?: Span[];
  tsClassResult?: boolean;
  pass?: boolean;
  value?: number;
  reasonIncludes?: string[];
  error?: string;
  outcome?: 'error';
}

/** A recorded tool span that is no valid evidence: the whole trial is at fault, not the answer. */
interface EvidenceCase {
  name: string;
  options: ToolCallsOptions<unknown, unknown>;
  expected: ToolCallSpec[];
  spans: Span[];
  error: string;
}

const fixture = readFixture<{
  version: string;
  cases: ResultCase[];
  invalidOptions: { resultsMatch: unknown; error: string }[];
  invalidCalls: { name: string; calls: ToolCallSpec[]; reason: string }[];
  resultReadErrors: {
    side: 'expected' | 'output';
    kind: 'type' | 'runtime';
    status?: number;
    outcome: 'error' | 'fail';
    errorClass?: 'infrastructure' | 'misuse';
  }[];
  invalidEvidence: EvidenceCase[];
}>('tool-results.json');

const lookup: ToolCallSpec = { name: 'lookup', result: 42 };

function span(status: 'ok' | 'error', result: Record<string, unknown> = {}): Span {
  return {
    name: 'lookup',
    spanId: 'tool',
    status,
    attributes: {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'lookup',
      ...result,
    },
  } as Span;
}

describe('toolCalls shared result contract', () => {
  it.each(fixture.cases)('$name', async (row) => {
    const scorer = toolCalls({
      ...row.options,
      ...(row.pickCalls && {
        output: (output: unknown) => {
          if (!output || typeof output !== 'object' || !('calls' in output)) return;
          return Array.isArray(output.calls) ? output.calls : undefined;
        },
      }),
    });
    expect(scorer.version).toBe(fixture.version);
    const score = () =>
      scorer.score({
        evalCase: caseOf(row.expected),
        output: row.output,
        ctx,
        ...(row.spans !== undefined && { spans: row.spans }),
      });
    if (row.error !== undefined) {
      await expect(async () => score()).rejects.toThrow(TypeError);
      await expect(async () => score()).rejects.toThrow(row.error);
      expect(() => toolCalls({ ...row.options, expected: row.expected })).toThrow(row.error);
    } else {
      const result = await score();
      expect(result).toMatchObject({ value: row.value, pass: row.pass });
      for (const text of row.reasonIncludes ?? []) expect(result.reason).toContain(text);
    }
  });

  it.each(fixture.invalidOptions)(
    'rejects resultsMatch=$resultsMatch at creation',
    ({ resultsMatch, error }) => {
      expect(() => toolCalls({ resultsMatch: resultsMatch as never })).toThrow(TypeError);
      expect(() => toolCalls({ resultsMatch: resultsMatch as never })).toThrow(error);
    },
  );

  it.each(fixture.cases.filter((row) => row.outcome !== undefined))(
    '$name under runEval',
    async (row) => {
      const result = await runEval(
        defineEval({
          name: 'mixed-tool-result-faults',
          dataset: { cases: [{ id: 'mixed', input: 'question', expected: row.expected }] },
          task: () => row.output,
          scorers: [toolCalls(row.options)],
        }),
      );
      expect(result.cases[0]?.outcome).toBe(row.outcome);
      expect(result.cases[0]?.reason).toContain(row.error);
    },
  );

  // The task returns the expected calls, so only the recorded spans are at fault.
  it.each(fixture.invalidEvidence)(
    'refuses the recorded evidence as misuse: $name',
    async (row) => {
      const scorer = toolCalls(row.options);
      let thrown: unknown;

      try {
        await scorer.score({
          evalCase: caseOf(row.expected),
          output: row.expected,
          ctx,
          spans: row.spans,
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as TypeError).message).toContain(`tool-calls: ${row.error}`);
      expect(isMisuse(thrown)).toBe(true);
    },
  );

  it.each(fixture.invalidEvidence)('ends the trial in error under runEval: $name', async (row) => {
    const result = await runEval(
      defineEval({
        name: 'invalid-tool-evidence',
        dataset: { cases: [{ id: 'evidence', input: 'question', expected: row.expected }] },
        task: (_input, trial) => {
          for (const recorded of row.spans) trial.span(recorded);
          return row.expected;
        },
        scorers: [toolCalls(row.options)],
      }),
    );

    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.reason).toContain(row.error);
  });
});

it.each(fixture.invalidCalls)('classifies calls by selection: $name', async ({ calls, reason }) => {
  expect(() => toolCalls({ expected: calls })).toThrow(reason);
  for (const side of ['expected', 'output'] as const) {
    const run = await runEval(
      defineEval({
        name: 'invalid-dense-tool-call',
        dataset: { cases: [{ id: 'c', input: '', expected: [lookup] }] },
        task: () => 'raw',
        scorers: [
          toolCalls({
            expected: () => (side === 'expected' ? calls : [lookup]),
            output: () => (side === 'output' ? calls : [lookup]),
          }),
        ],
      }),
    );
    const item = run.cases[0];
    expect(item?.outcome).toBe(side === 'expected' ? 'error' : 'fail');
    expect(item?.reason).toContain(reason);
    if (side === 'expected') {
      expect(item?.trials[0]).toMatchObject({ errorClass: 'misuse', scores: [] });
    }
  }
});

describe('toolCalls result options', () => {
  for (const side of ['expected', 'output'] as const) {
    it.each(fixture.cases.filter((row) => row.tsClassResult))(
      `$name with a class result getter on ${side}`,
      async (row) => {
        const [call] = side === 'expected' ? row.expected : (row.output as ToolCallSpec[]);
        if (call === undefined) throw new Error('a class result fixture must supply a call');
        const { name, result } = call;
        let reads = 0;
        class Call {
          get name() {
            return name;
          }
          get result() {
            reads++;
            return result;
          }
        }
        const wrapped = [new Call()];
        const expected = side === 'expected' ? wrapped : row.expected;
        const output = side === 'output' ? wrapped : row.output;
        const run = await runEval(
          defineEval({
            name: 'class-tool-result',
            dataset: { cases: [{ id: 'c', input: 'question' }] },
            task: () => output,
            scorers: [toolCalls({ ...row.options, expected })],
          }),
        );
        expect(run.cases[0]?.trials[0]).toMatchObject({
          outcome: row.pass ? 'pass' : 'fail',
          scores: [{ value: row.value, pass: row.pass }],
        });
        expect(reads).toBe(1);
      },
    );
  }

  it.each(fixture.resultReadErrors)(
    'records $outcome ($errorClass) when reading a result getter from $side ($kind)',
    async (row) => {
      const ErrorType = row.kind === 'runtime' ? Error : TypeError;
      const error = new ErrorType('unreadable tool result');
      if (row.status !== undefined) Object.assign(error, { status: row.status });
      class Call {
        get name() {
          return 'lookup';
        }
        get result(): unknown {
          throw error;
        }
      }
      const broken = [new Call()];
      const run = await runEval(
        defineEval({
          name: 'result-read-error',
          dataset: { cases: [{ id: 'c', input: 'question', expected: [lookup] }] },
          task: () => (row.side === 'output' ? broken : [lookup]),
          scorers: [
            toolCalls({
              resultsMatch: 'equal',
              expected: () => (row.side === 'expected' ? broken : [lookup]),
            }),
          ],
        }),
      );
      const trial = run.cases[0]?.trials[0];
      expect(trial?.outcome).toBe(row.outcome);
      expect(trial?.scores).toMatchObject(
        row.outcome === 'error' ? [] : [{ value: 0, pass: false }],
      );
      expect(trial?.errorClass).toBe(row.errorClass);
      expect(run.cases[0]?.reason).toContain('unreadable tool result');
    },
  );

  it.each(['args', 'result'] as const)(
    'preserves nested %s infrastructure failures',
    async (field) => {
      const broken = [
        {
          ...lookup,
          [field]: {
            get code() {
              throw infrastructureError('lookup metadata unavailable');
            },
          },
        },
      ];
      for (const side of ['expected', 'output']) {
        const run = await runEval(
          defineEval({
            name: 'nested-tool-error',
            dataset: { cases: [{ id: 'c', input: 'question', expected: [lookup] }] },
            task: () => 'raw',
            scorers: [
              toolCalls({
                resultsMatch: 'equal',
                expected: () => (side === 'expected' ? broken : [lookup]),
                output: () => (side === 'output' ? broken : [lookup]),
              }),
            ],
          }),
        );
        const trial = run.cases[0]?.trials[0];
        expect(trial).toMatchObject({ outcome: 'error', errorClass: 'infrastructure', scores: [] });
        expect(trial?.error?.message).toBe('lookup metadata unavailable');
      }
    },
  );

  it('uses ignore for an explicit undefined results option', async () => {
    const options = {};
    Object.assign(options, { resultsMatch: undefined });
    expect(await scoreOf(toolCalls(options), [{ name: 'lookup' }], [lookup])).toMatchObject({
      value: 1,
      pass: true,
    });
  });

  it('does not read ignored arguments in fixed references or output', async () => {
    const call = {
      name: 'lookup',
      get args(): object {
        throw new Error('ignored args was read');
      },
    };
    for (const order of ['exact', 'inOrder', 'any'] as const) {
      const scorer = toolCalls({ expected: [call], argsMatch: 'ignore', order });
      expect(await scoreOf(scorer, [call])).toMatchObject({ pass: true, value: 1 });
    }
    expect(() => toolCalls({ expected: [call], argsMatch: 'equal' })).toThrow(
      'ignored args was read',
    );
  });

  it('does not read ignored results', async () => {
    const call = {
      name: 'lookup',
      get result(): unknown {
        throw new Error('ignored result was read');
      },
    };
    for (const item of [call, Object.create(call) as typeof call]) {
      expect(await scoreOf(toolCalls({ expected: [item] }), [item])).toMatchObject({ pass: true });
    }
  });

  it.each([null, false, 0, '', [], {}])('accepts the JSON result %j', async (result) => {
    const call = { name: 'lookup', result };
    expect(await scoreOf(toolCalls({ resultsMatch: 'equal' }), [call], [call])).toMatchObject({
      value: 1,
      pass: true,
    });
  });

  it('uses canonical JSON for result values', async () => {
    const actual = {
      name: 'lookup',
      result: { at: new Date('2024-05-01T10:00:00.000Z'), omitted: undefined },
    };
    const wanted = { name: 'lookup', result: { at: '2024-05-01T10:00:00.000Z' } };
    expect(await scoreOf(toolCalls({ resultsMatch: 'equal' }), [actual], [wanted])).toMatchObject({
      pass: true,
    });
  });

  it('snapshots a fixed expected result', async () => {
    const value = { id: 42 };
    const expected = [{ name: 'lookup', result: value }];
    const scorer = toolCalls({ resultsMatch: 'equal', expected });
    value.id = 43;
    expect(await scoreOf(scorer, [{ name: 'lookup', result: { id: 42 } }])).toMatchObject({
      pass: true,
    });
  });

  it('reads result fields from the output and expected pickers', async () => {
    const scorer = toolCalls({
      resultsMatch: 'equal',
      output: (output: { calls: ToolCallSpec[] }) => output.calls,
      expected: (expected: { calls: ToolCallSpec[] }) => expected.calls,
    });
    expect(await scoreOf(scorer, { calls: [lookup] }, { calls: [lookup] })).toMatchObject({
      pass: true,
    });
  });

  it('uses recorded results without calling the output picker', async () => {
    const scorer = toolCalls({
      resultsMatch: 'equal',
      expected: [lookup],
      output: () => {
        throw new Error('output picker was called');
      },
    });
    expect(
      await scorer.score({
        evalCase: caseOf(),
        output: null,
        ctx,
        spans: [span('ok', { 'gen_ai.tool.call.result': 42 })],
      }),
    ).toMatchObject({ pass: true });
  });

  it('does not treat an extra output error field as a span status', async () => {
    const call = { ...lookup, error: true };
    expect(await scoreOf(toolCalls({ resultsMatch: 'equal' }), [call], [lookup])).toMatchObject({
      pass: true,
    });
  });

  it('clips both result descriptions in mismatch reasons', async () => {
    const result = await scoreOf(
      toolCalls({ resultsMatch: 'equal' }),
      [{ name: 'lookup', result: 'a'.repeat(1000) }],
      [{ name: 'lookup', result: 'b'.repeat(1000) }],
    );
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('…');
    expect(result.reason).not.toContain('a'.repeat(201));
    expect(result.reason).not.toContain('b'.repeat(201));
    expect(result.reason?.length).toBeLessThan(500);
  });

  it('runs the result-checking README example', async () => {
    const requiredResult = toolCalls({
      argsMatch: 'ignore',
      resultsMatch: 'subset',
      expected: [{ name: 'lookup', result: { found: true } }],
    });
    expect(
      await scoreOf(requiredResult, [{ name: 'lookup', result: { found: true, id: 42 } }]),
    ).toMatchObject({ pass: true });
    expect(
      await scoreOf(requiredResult, [{ name: 'lookup', result: { found: false } }]),
    ).toMatchObject({ pass: false });
  });
});

describe('toolCalls result validation', () => {
  const circular: { self?: unknown } = {};
  circular.self = circular;
  let deep: unknown = {};
  for (let index = 0; index < 600; index++) deep = { next: deep };

  it.each([
    ['undefined', undefined],
    ['NaN', NaN],
    ['infinity', Infinity],
    ['bigint', 2n],
    ['function', () => 42],
    ['symbol', Symbol('result')],
    ['map', new Map()],
    ['nested non-JSON', { value: new Set() }],
    ['circular value', circular],
    ['deep value', deep],
  ])('refuses a non-JSON %s result', async (_label, result) => {
    const call = { name: 'lookup', result };
    const scorer = toolCalls({ resultsMatch: 'equal' });
    await expect(scoreOf(scorer, [call], [lookup])).rejects.toThrow(
      /^tool-calls: output call 1 \(lookup\): result is not JSON:/,
    );
    expect(() => toolCalls({ resultsMatch: 'subset', expected: [call] })).toThrow(
      /^tool-calls: expected call 1 \(lookup\): result is not JSON:/,
    );
  });

  it('does not convert an invalid recorded undefined result to null', async () => {
    const scorer = toolCalls({
      resultsMatch: 'equal',
      expected: [{ name: 'lookup', result: null }],
    });
    await expect(async () =>
      scorer.score({
        evalCase: caseOf(),
        output: null,
        ctx,
        spans: [span('ok', { 'gen_ai.tool.call.result': undefined })],
      }),
    ).rejects.toThrow('result is not JSON');
  });

  it('ignores non-JSON results by default', async () => {
    const call = { name: 'lookup', result: circular };
    expect(await scoreOf(toolCalls(), [call], [call])).toMatchObject({ pass: true });
  });
});

function nestedValue(leaf: object, levels: number, kind: 'arrays' | 'objects'): unknown {
  let value: unknown = leaf;
  for (let level = 1; level < levels; level++) {
    value = kind === 'arrays' ? [value] : { k: value };
  }
  return value;
}

describe.each(['args', 'result'] as const)('toolCalls deep %s', (field) => {
  it.each([
    ['equal', 'objects'],
    ['equal', 'arrays'],
    ['subset', 'objects'],
    ['subset', 'arrays'],
  ] as const)('compares 500 levels with %s and %s', async (mode, kind) => {
    const actualLeaf: { value: boolean; extra?: number } = { value: true };
    if (mode === 'subset') actualLeaf.extra = 1;
    const wrapArgs = field === 'args' && kind === 'arrays';
    const levels = wrapArgs ? 499 : 500;
    let wantedValue = nestedValue({ value: true }, levels, kind);
    let actualValue = nestedValue(actualLeaf, levels, kind);
    if (wrapArgs) {
      wantedValue = { k: wantedValue };
      actualValue = { k: actualValue };
    }
    const wantedCall = { name: 'lookup', [field]: wantedValue };
    const actualCall = { name: 'lookup', [field]: actualValue };
    const scorer = toolCalls({
      argsMatch: field === 'args' ? mode : 'ignore',
      resultsMatch: field === 'result' ? mode : 'ignore',
    });
    expect(await scoreOf(scorer, [actualCall], [wantedCall])).toMatchObject({
      value: 1,
      pass: true,
    });
    actualLeaf.value = false;
    expect(await scoreOf(scorer, [actualCall], [wantedCall])).toMatchObject({
      value: 0,
      pass: false,
    });
    await expect(
      scoreOf(scorer, [{ name: 'lookup', [field]: { k: actualValue } }], [wantedCall]),
    ).rejects.toThrow('nested deeper than 500 levels');
  });
});

describe('toolCalls results under runEval', () => {
  it('infers call pickers and separates dataset mistakes from wrong answers', async () => {
    const result = await runEval(
      defineEval({
        name: 'tool-results',
        dataset: {
          cases: [
            'pass',
            'missing-expected',
            'missing-actual',
            'error-span',
            'wrong',
            'non-json',
          ].map((kind) => ({
            id: kind,
            input: { kind },
            expected: kind === 'missing-expected' ? [{ name: 'lookup' }] : [lookup],
          })),
        },
        task: (input, trial) => {
          if (input.kind === 'missing-actual') trial.span(span('ok'));
          if (input.kind === 'error-span') {
            trial.span(span('error', { 'gen_ai.tool.call.result': 42 }));
          }
          let value: unknown = 42;
          if (input.kind === 'wrong') value = 43;
          if (input.kind === 'non-json') value = 2n;
          return { calls: [{ name: 'lookup', result: value }] };
        },
        scorers: [
          toolCalls({
            resultsMatch: 'equal',
            output: (output: { calls: ToolCallSpec[] }) => output.calls,
          }),
        ],
      }),
    );
    expect(result.cases.map(({ outcome }) => outcome)).toEqual([
      'pass',
      'error',
      'fail',
      'fail',
      'fail',
      'fail',
    ]);
    expect(result.cases[1]?.reason).toContain('result is required');
    expect(result.cases[2]?.trials[0]?.scores[0]?.reason).toContain('no recorded result');
    expect(result.cases[3]?.trials[0]?.scores[0]?.reason).toContain('span status is error');
    expect(result.cases[5]?.reason).toContain('result is not JSON');
  });

  it('classifies a non-JSON expected-picker result as error', async () => {
    const result = await runEval(
      defineEval({
        name: 'tool-results-picker',
        dataset: { cases: [{ id: 'lookup', input: 'question', expected: 42 }] },
        task: () => [lookup],
        scorers: [
          toolCalls({
            resultsMatch: 'equal',
            expected: (value: number) => [{ name: 'lookup', result: BigInt(value) }],
          }),
        ],
      }),
    );
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.reason).toContain('expected call 1 (lookup): result is not JSON');
  });
});
