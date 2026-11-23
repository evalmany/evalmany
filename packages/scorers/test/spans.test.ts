import { defineEval, runEval, type Scorer, type Span, type SpanAttributes } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { isMisuse } from '../../core/src/errors.js';
import { toolCalls } from '../src/index.js';
import { caseOf, ctx } from './helpers.js';

function tool(attributes: SpanAttributes = {}): Span {
  return {
    name: 'execute_tool lookup',
    spanId: 'tool-1',
    attributes: {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'lookup',
      ...attributes,
    },
    status: 'ok',
  };
}

describe('toolCalls with recorded spans', () => {
  it('prefers spans to the output and never calls its output picker', async () => {
    let picks = 0;
    const scorer = toolCalls({
      expected: [{ name: 'lookup', args: { id: '42' } }],
      output: (_output: string) => {
        picks++;
        throw new Error('the output picker must not run');
      },
    });
    const result = await scorer.score({
      evalCase: caseOf(),
      output: 'plain answer',
      ctx,
      spans: [tool({ 'gen_ai.tool.call.arguments': { id: '42' } })],
    });
    expect(result).toEqual({ value: 1, pass: true, reason: 'matched 1 of 1 calls' });
    expect(picks).toBe(0);
  });

  it('does not fall back to output when spans contain no tool operation', async () => {
    const scorer = toolCalls({ expected: [] });
    const result = await scorer.score({
      evalCase: caseOf(),
      output: [{ name: 'unexpected' }],
      ctx,
      spans: [{ ...tool(), attributes: { 'gen_ai.operation.name': 'chat' } }],
    });
    expect(result).toEqual({ value: 1, pass: true, reason: 'matched 0 of 0 calls' });
  });

  it.each([{ spans: undefined }, { spans: [] }])(
    'keeps the output picker contract with spans $spans',
    async ({ spans }) => {
      let picks = 0;
      const scorer = toolCalls({
        expected: [{ name: 'lookup', args: {} }],
        output: (output: { calls: { name: string }[] }) => {
          picks++;
          return output.calls;
        },
      });
      expect(
        await scorer.score({
          evalCase: caseOf(),
          output: { calls: [{ name: 'lookup' }] },
          ctx,
          ...(spans !== undefined && { spans }),
        }),
      ).toMatchObject({ pass: true, value: 1 });
      expect(picks).toBe(1);
    },
  );

  it.each(['equal', 'subset', 'ignore'] as const)(
    'treats absent arguments as {} with %s',
    async (args) => {
      const scorer = toolCalls({ argsMatch: args, expected: [{ name: 'lookup', args: {} }] });
      expect(
        await scorer.score({ evalCase: caseOf(), output: null, ctx, spans: [tool()] }),
      ).toMatchObject({
        pass: true,
        value: 1,
      });
    },
  );

  it.each(['equal', 'subset'] as const)('refuses explicit null arguments with %s', (args) => {
    const scorer = toolCalls({ argsMatch: args, expected: [{ name: 'lookup' }] });
    expect(() =>
      scorer.score({
        evalCase: caseOf(),
        output: null,
        ctx,
        spans: [tool({ 'gen_ai.tool.call.arguments': null })],
      }),
    ).toThrow('tool-calls: output call 1 (lookup): args must be an object, got null');
  });

  it('ignores explicit null arguments when only names are compared', async () => {
    const scorer = toolCalls({ argsMatch: 'ignore', expected: [{ name: 'lookup' }] });
    expect(
      await scorer.score({
        evalCase: caseOf(),
        output: null,
        ctx,
        spans: [tool({ 'gen_ai.tool.call.arguments': null })],
      }),
    ).toMatchObject({ pass: true });
  });

  it.each(['equal', 'subset', 'ignore'] as const)(
    'refuses a malformed recorded tool name as misuse with %s, whatever the output says',
    async (args) => {
      const scorer = toolCalls({ argsMatch: args, expected: [{ name: 'lookup' }] });
      let thrown: unknown;

      try {
        await scorer.score({
          evalCase: caseOf(),
          output: [{ name: 'lookup' }],
          ctx,
          spans: [tool({ 'gen_ai.tool.name': 4 })],
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toHaveProperty(
        'message',
        'tool-calls: call 1 must have a name that is not empty, got null',
      );
      expect(isMisuse(thrown)).toBe(true);
    },
  );

  it('scores all recorded calls in record order and keeps the args picker shape', async () => {
    const first = tool({ 'gen_ai.tool.call.arguments': { id: '42', extra: true } });
    const second = { ...tool(), spanId: 'tool-2', status: 'error' as const };
    const spans = [first, second];
    const result = await toolCalls({
      order: 'exact',
      argsMatch: 'subset',
      expected: [{ name: 'lookup', args: { id: '42' } }, { name: 'lookup' }],
    }).score({ evalCase: caseOf(), output: 1, ctx, spans });
    expect(result).toMatchObject({ pass: true, value: 1 });
    const wrongOrder = await toolCalls({
      expected: [{ name: 'lookup' }, { name: 'lookup', args: { id: '42', extra: true } }],
    }).score({ evalCase: caseOf(), output: 1, ctx, spans });
    expect(wrongOrder.pass).toBe(false);
  });

  it('scores a recorded trajectory of 300 calls in order, and refuses it with the order any', async () => {
    const spans = Array.from({ length: 300 }, (_, index) => ({
      ...tool(),
      spanId: `tool-${index}`,
    }));
    const expected = Array.from({ length: 300 }, () => ({ name: 'lookup' }));
    const score = (scorer: Scorer<unknown, unknown, unknown>) =>
      scorer.score({ evalCase: caseOf(), output: 1, ctx, spans });
    expect(await score(toolCalls({ expected }))).toEqual({
      value: 1,
      pass: true,
      reason: 'matched 300 of 300 calls',
    });
    const search = toolCalls({ order: 'any', expected: [{ name: 'lookup' }] });
    expect(() => score(search)).toThrow('at most 256 calls');
  });

  it('receives spans from core while the task still returns a primitive', async () => {
    const result = await runEval(
      defineEval({
        name: 'agent',
        dataset: {
          cases: [
            { id: 'lookup', input: 'question', expected: [{ name: 'lookup', args: { id: '42' } }] },
          ],
        },
        task: (_input, trial) => {
          trial.span(tool({ 'gen_ai.tool.call.arguments': { id: '42' } }));
          return 'plain answer';
        },
        scorers: [toolCalls()],
      }),
    );
    expect(result.summary.ok).toBe(true);
    expect(result.cases[0]?.trials[0]?.scores[0]).toMatchObject({
      name: 'tool-calls',
      version: '4',
      pass: true,
      value: 1,
    });
  });
});
