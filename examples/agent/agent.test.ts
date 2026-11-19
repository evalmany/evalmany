import { defineEval, toolCallsOf as recordedToolCalls, runEval, type Span } from '@trialkit/core';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { replayClient } from './src/client.ts';
import { agentEval, cases } from './src/eval.ts';
import { executeTool, toolArguments } from './src/tools.ts';

const definition = agentEval(replayClient());

// The failing case is intentional. The test checks that the eval gate rejects it.
describe('support agent eval', () => {
  it('passes the useful path and rejects the lookup loop in both trials', async () => {
    const network = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('The replay must not use the network.');
    });
    onTestFinished(() => network.mockRestore());
    expect(definition.trials).toBe(2);
    expect(definition.verdict).toBe('all');
    expect(definition.earlyStop).toBe(false);
    const result = await runEval(definition);
    expect(network).not.toHaveBeenCalled();
    expect(result.summary.ok).toBe(false);
    expect(
      result.cases.map(({ caseId, outcome, passes, failures }) => ({
        caseId,
        outcome,
        passes,
        failures,
      })),
    ).toEqual([
      { caseId: 'escalates-delay', outcome: 'pass', passes: 2, failures: 0 },
      { caseId: 'lookup-loop', outcome: 'fail', passes: 0, failures: 2 },
    ]);
    for (const item of result.cases) {
      expect(item.trials).toHaveLength(2);
      for (const trial of item.trials) {
        expect(trial.scores).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: 'tool-calls', pass: true }),
            expect.objectContaining({ name: 'tool-allowlist', pass: true }),
            expect.objectContaining({ name: 'task-completion', pass: true }),
            expect.objectContaining({
              name: 'tool-policy',
              pass: item.caseId === 'escalates-delay',
            }),
          ]),
        );
        if (item.caseId === 'lookup-loop') {
          expect(
            recordedToolCalls(trial.spans ?? []).map(({ name, arguments: args }) => ({
              name,
              args,
            })),
          ).toEqual([
            { name: 'lookupOrder', args: { orderId: 'A-200' } },
            { name: 'lookupOrder', args: { orderId: 'A-200' } },
            { name: 'lookupOrder', args: { orderId: 'A-200' } },
            { name: 'escalate', args: { orderId: 'A-200' } },
          ]);
        }
      }
    }
    for (const item of result.cases) {
      process.stdout.write(
        `${item.caseId}: ${item.outcome} (${item.passes}/${item.trials.length} trials passed)\n`,
      );
    }
    process.stdout.write(`eval gate: ${result.summary.ok ? 'pass' : 'fail'}\n`);
  });

  it('checks order, results, the allowlist, and the total call limit', async () => {
    const result = await runEval(agentEval(replayClient()));
    const spans = result.cases[0]?.trials[0]?.spans;
    if (spans === undefined) throw new Error('The agent did not record spans.');
    const calls = spans.filter(
      (span) => span.attributes['gen_ai.operation.name'] === 'execute_tool',
    );
    const first = calls[0];
    const second = calls[1];
    if (first === undefined || second === undefined) throw new Error('Expected two tool calls.');

    async function scores(changed: readonly Span[]) {
      const row = cases[0];
      const callsScorer = definition.scorers.find((scorer) => scorer.name === 'tool-calls');
      const policyScorer = definition.scorers.find((scorer) => scorer.name === 'tool-policy');
      const allowlistScorer = definition.scorers.find((scorer) => scorer.name === 'tool-allowlist');
      if (
        row === undefined ||
        callsScorer === undefined ||
        policyScorer === undefined ||
        allowlistScorer === undefined
      ) {
        throw new Error('The example has no case or scorers.');
      }
      const checked = await runEval(
        defineEval({
          name: 'check-recorded-spans',
          dataset: { cases: [row] },
          task: (_input, ctx) => {
            for (const span of changed) ctx.span(span);
            return '';
          },
          scorers: [callsScorer, policyScorer, allowlistScorer],
        }),
      );
      return checked.cases[0]?.trials[0]?.scores ?? [];
    }

    const replace = (target: Span, attributes: Span['attributes']) =>
      spans.map((span) => (span.spanId === target.spanId ? { ...span, attributes } : span));
    const resultChanged = await scores(
      replace(first, {
        ...first.attributes,
        'gen_ai.tool.call.result': { orderId: 'A-100', status: 'delivered' },
      }),
    );
    expect(resultChanged.find((score) => score.name === 'tool-calls')?.pass).toBe(false);

    const wrongOrder = spans.map((span) => {
      if (span.spanId === first.spanId) return { ...span, attributes: second.attributes };
      if (span.spanId === second.spanId) return { ...span, attributes: first.attributes };
      return span;
    });
    expect((await scores(wrongOrder)).find((score) => score.name === 'tool-calls')?.pass).toBe(
      false,
    );

    for (const [name, policyPass] of [
      ['refundOrder', false],
      ['unknownTool', true],
    ] as const) {
      const changed = replace(first, { ...first.attributes, 'gen_ai.tool.name': name });
      expect(recordedToolCalls(changed).map((call) => call.name)).toEqual([name, 'escalate']);
      const actual = await scores(changed);
      expect(actual.find((score) => score.name === 'tool-policy')?.pass).toBe(policyPass);
      expect(actual.find((score) => score.name === 'tool-allowlist')?.pass).toBe(!policyPass);
    }
    const tooMany = [
      ...spans,
      ...Array.from({ length: 4 }, (_, index) => ({
        ...first,
        spanId: `extra-${index}`,
        attributes: {
          ...first.attributes,
          'gen_ai.tool.call.arguments': { orderId: `A-${index + 101}` },
        },
      })),
    ];
    expect(recordedToolCalls(tooMany)).toHaveLength(6);
    expect((await scores(tooMany)).find((score) => score.name === 'tool-policy')).toMatchObject({
      pass: false,
    });
  });

  it('rejects a forbidden tool without an allowlist', async () => {
    const row = cases[0];
    const policy = definition.scorers.find((scorer) => scorer.name === 'tool-policy');
    if (row === undefined || policy === undefined) throw new Error('The example has no policy.');
    const result = await runEval(
      defineEval({
        name: 'forbidden-tool',
        dataset: { cases: [row] },
        task: (_input, ctx) => {
          const orderId = 'A-100';
          ctx.span({
            name: 'execute_tool refundOrder',
            spanId: 'refund',
            status: 'ok',
            attributes: {
              'gen_ai.operation.name': 'execute_tool',
              'gen_ai.tool.name': 'refundOrder',
              'gen_ai.tool.call.arguments': { orderId },
              'gen_ai.tool.call.result': { orderId, refunded: true },
            },
          });
          return '';
        },
        scorers: [policy],
      }),
    );
    const trial = result.cases[0]?.trials[0];
    expect(result.cases[0]?.outcome).toBe('fail');
    expect(trial?.outcome).toBe('fail');
    expect(trial?.scores).toEqual([expect.objectContaining({ name: 'tool-policy', pass: false })]);
    expect(recordedToolCalls(trial?.spans ?? []).map((call) => call.name)).toEqual(['refundOrder']);
  });
});

it('runs the fictional tools without network access', () => {
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('The fictional tools must not use the network.');
  });
  onTestFinished(() => network.mockRestore());
  const args = toolArguments({ orderId: 'A-100' });
  expect(executeTool('lookupOrder', args)).toEqual({ orderId: 'A-100', status: 'delayed' });
  expect(executeTool('refundOrder', args)).toEqual({ orderId: 'A-100', refunded: true });
  expect(executeTool('escalate', args)).toEqual({ orderId: 'A-100', ticket: 'support-A-100' });
  expect(() => toolArguments({ orderId: 'A-100', extra: true })).toThrow();
  expect(() => toolArguments({ orderId: '' })).toThrow();
  expect(() => executeTool('unknownTool', args)).toThrow();
  expect(network).not.toHaveBeenCalled();
});
