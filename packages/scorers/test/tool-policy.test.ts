import { defineEval, runEval, type Span } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { isMisuse } from '../../core/src/errors.js';
import { type ToolPolicyOptions, toolPolicy } from '../src/index.js';
import { caseOf, ctx, readFixture } from './helpers.js';

interface PolicyCase {
  name: string;
  options: ToolPolicyOptions;
  spans?: Span[];
  /** `count` tool spans of `lookup` with arguments `{ n }`; see spec/scorers.md. */
  generate?: Generate;
  pass?: boolean;
  reason?: string;
  error?: string;
}

interface Generate {
  count: number;
  period?: number;
  repeatLast?: boolean;
}

const fixture = readFixture<{
  version: string;
  cases: PolicyCase[];
  invalidOptions: { options: ToolPolicyOptions; error: string; type?: string }[];
}>('trajectory-policy.json');

const modelSpan: Span = {
  name: 'chat',
  spanId: 'model',
  attributes: { 'gen_ai.operation.name': 'chat' },
  status: 'ok',
};

function lookup(spanId: string, n?: number): Span {
  return {
    name: 'lookup',
    spanId,
    attributes: {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'lookup',
      ...(n !== undefined && { 'gen_ai.tool.call.arguments': { n } }),
    },
    status: 'ok',
  };
}

function generated({ count, period, repeatLast }: Generate): Span[] {
  return Array.from({ length: count }, (_, i) => {
    const base = period === undefined ? i : i % period;
    const n = repeatLast && i === count - 1 ? i - 1 : base;
    return lookup(`call-${i}`, n);
  });
}

describe('toolPolicy shared contract', () => {
  it.each(fixture.cases)('$name', async (row) => {
    const scorer = toolPolicy(row.options);
    expect(scorer.version).toBe(fixture.version);
    const args = {
      evalCase: caseOf(),
      // A task output is not recorded evidence, even when it looks like a tool call.
      output: [{ name: 'forged', args: {} }],
      ctx,
      ...((row.spans !== undefined || row.generate !== undefined) && {
        spans: row.spans ?? generated(row.generate as Generate),
      }),
    };
    if (row.error !== undefined) {
      // Missing and malformed evidence is misuse, so the trial ends in `error`, not in `fail`.
      let thrown: unknown;
      try {
        await scorer.score(args);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain(row.error);
      expect(isMisuse(thrown)).toBe(true);
    } else {
      expect(await scorer.score(args)).toEqual({
        value: Number(row.pass),
        pass: row.pass,
        reason: row.reason,
      });
    }
  });

  it.each(fixture.invalidOptions)(
    'rejects $options at construction',
    ({ options, error, type }) => {
      expect(() => toolPolicy(options)).toThrow(error);
      if (type === 'TypeError') expect(() => toolPolicy(options)).toThrow(TypeError);
    },
  );

  it.each([NaN, Infinity, -Infinity])('rejects non-finite maxCalls %s', (maxCalls) => {
    expect(() => toolPolicy({ maxCalls })).toThrow('maxCalls must be a finite integer');
  });

  it.each([NaN, Infinity, -Infinity])('rejects non-finite maxConsecutive %s', (maxConsecutive) => {
    expect(() => toolPolicy({ maxConsecutive })).toThrow('maxConsecutive must be a finite integer');
  });

  it('counts maxConsecutive as a restriction and takes an explicit undefined', async () => {
    expect(() => toolPolicy({ maxConsecutive: undefined })).toThrow('at least one restriction');
    const scorer = toolPolicy({ maxConsecutive: 1, maxCalls: undefined });
    expect(scorer.version).toBe('3');
    const spans = [lookup('first', 1), lookup('second', 1)];
    expect(await scorer.score({ evalCase: caseOf(), output: null, ctx, spans })).toMatchObject({
      pass: false,
      reason:
        'calls 1-2 repeat tool "lookup" with identical arguments 2 times in a row (maximum 1)',
    });
  });

  it.each([
    { name: null, maxCalls: 1 },
    { forbidden: new Array<string>(1) },
    { maxCalls: 1, allowRepeated: null },
    { maxCalls: 1, forbidden: null },
    { allowed: null, maxCalls: 1 },
    { allowed: new Array<string>(1) },
  ])('rejects invalid names or option types $name', (options) => {
    expect(() => toolPolicy(options as ToolPolicyOptions)).toThrow(TypeError);
  });

  it('takes defaults for explicit undefined options', async () => {
    const scorer = toolPolicy({
      name: undefined,
      allowed: undefined,
      forbidden: undefined,
      maxCalls: 0,
      allowRepeated: undefined,
    });
    expect(scorer.name).toBe('tool-policy');
    expect(
      await scorer.score({ evalCase: caseOf(), output: null, ctx, spans: [modelSpan] }),
    ).toEqual({
      value: 1,
      pass: true,
      reason: 'allowed 0 tool calls',
    });
    expect(toolPolicy({ forbidden: ['delete'], maxCalls: undefined }).version).toBe('3');
    expect(() => toolPolicy({ allowed: undefined })).toThrow('at least one restriction');
    expect(() => toolPolicy({ maxCalls: undefined, allowRepeated: undefined })).toThrow(
      'at least one restriction',
    );
  });

  it('snapshots the forbidden option', async () => {
    const forbidden = ['lookup'];
    const scorer = toolPolicy({ forbidden, name: 'safe-tools' });
    forbidden.length = 0;
    expect(scorer.name).toBe('safe-tools');
    expect(
      await scorer.score({ evalCase: caseOf(), output: null, ctx, spans: [lookup('tool')] }),
    ).toMatchObject({ value: 0, pass: false, reason: 'call 1: forbidden tool "lookup"' });
  });

  it('snapshots the allowlist, including an empty list', async () => {
    const allowed = ['lookup'];
    const scorer = toolPolicy({ allowed });
    allowed.splice(0, 1, 'delete');
    expect(
      await scorer.score({ evalCase: caseOf(), output: null, ctx, spans: [lookup('tool')] }),
    ).toEqual({ value: 1, pass: true, reason: 'allowed 1 tool calls' });
    const empty: string[] = [];
    const denyAll = toolPolicy({ allowed: empty });
    empty.push('lookup');
    expect(
      await denyAll.score({ evalCase: caseOf(), output: null, ctx, spans: [lookup('tool')] }),
    ).toEqual({ value: 0, pass: false, reason: 'call 1: tool "lookup" is not allowed' });
  });

  it('infers an eval with an allowlist and classifies policy violations as failures', async () => {
    const result = await runEval(
      defineEval({
        name: 'allowlist-policy',
        dataset: {
          cases: [
            { id: 'missing', input: { kind: 'missing' } },
            { id: 'model', input: { kind: 'model' } },
            { id: 'tool', input: { kind: 'tool' } },
            { id: 'invalid', input: { kind: 'invalid' } },
          ],
        },
        task: (input, trial) => {
          if (input.kind === 'model') trial.span(modelSpan);
          if (input.kind === 'tool') trial.span(lookup('tool'));
          if (input.kind === 'invalid') {
            trial.span({
              ...lookup('tool'),
              attributes: { 'gen_ai.operation.name': 'execute_tool' },
            });
          }
          return input.kind;
        },
        scorers: [toolPolicy({ allowed: [] })],
      }),
    );
    expect(result.cases.map(({ outcome }) => outcome)).toEqual(['error', 'pass', 'fail', 'error']);
    expect(result.cases[2]?.trials[0]?.scores[0]).toMatchObject({
      name: 'tool-policy',
      version: '3',
      value: 0,
      pass: false,
      reason: 'call 1: tool "lookup" is not allowed',
    });
    expect(result.cases[3]?.trials[0]?.scores).toEqual([]);
  });

  it('classifies missing or malformed evidence as error, and policy violations as fail', async () => {
    const result = await runEval(
      defineEval({
        name: 'agent-policy',
        dataset: {
          cases: [
            { id: 'missing', input: { kind: 'missing' }, expected: { reference: 'unused' } },
            { id: 'empty-tools', input: { kind: 'model' }, expected: { reference: 'unused' } },
            { id: 'forbidden', input: { kind: 'tool' }, expected: { reference: 'unused' } },
            { id: 'malformed', input: { kind: 'invalid' }, expected: { reference: 'unused' } },
          ],
        },
        task: (input, trial) => {
          if (input.kind === 'model') trial.span(modelSpan);
          if (input.kind === 'tool') trial.span(lookup('tool'));
          if (input.kind === 'invalid') {
            trial.span({
              ...lookup('tool'),
              attributes: { 'gen_ai.operation.name': 'execute_tool' },
            });
          }
          return 7;
        },
        scorers: [toolPolicy({ forbidden: ['lookup'] })],
      }),
    );
    expect(result.cases.map(({ outcome }) => outcome)).toEqual(['error', 'pass', 'fail', 'error']);
    expect(result.cases[0]?.trials[0]?.scores).toEqual([]);
    expect(result.cases[3]?.trials[0]?.scores).toEqual([]);
    expect(result.cases[2]?.trials[0]?.scores[0]).toMatchObject({
      name: 'tool-policy',
      version: '3',
      value: 0,
      pass: false,
    });
    expect(result.summary.ok).toBe(false);
  });
});
