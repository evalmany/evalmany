import type { Span } from '@trialkit/core';
import { expect, it } from 'vitest';
import { type ConversationTurn, toolDecisions } from '../src/index.js';

it('indexes ownership without rescanning every turn for every other decision', () => {
  const counts: number[] = [];
  for (const n of [16, 64]) {
    let reads = 0;
    const counted = (turn: ConversationTurn) =>
      new Proxy(turn, {
        get(target, key, receiver) {
          if (key === 'role') reads += 1;
          return Reflect.get(target, key, receiver);
        },
      });
    const turns: ConversationTurn[] = [counted({ id: 'u', role: 'user', content: 'Read.' })];
    const spans: Span[] = [];
    for (let index = 0; index < n; index += 1) {
      const call = `c${index}`;
      const decision = `d${index}`;
      turns.push(
        counted({
          id: `a${index}`,
          role: 'assistant',
          content: '',
          availableTools: [{ name: 'f', description: 'Read.', inputSchema: {} }],
          toolCalls: [{ id: call, name: 'f', arguments: {} }],
          spanIds: [decision, call],
        }),
        counted({
          id: `t${index}`,
          role: 'tool',
          content: 'r',
          callId: call,
          status: 'ok',
          spanIds: [call],
        }),
      );
      spans.push(
        {
          name: 'decision',
          spanId: decision,
          status: 'ok',
          attributes: { 'gen_ai.operation.name': 'chat' },
        },
        {
          name: 'f',
          spanId: call,
          status: 'ok',
          attributes: {
            'gen_ai.operation.name': 'execute_tool',
            'gen_ai.tool.call.id': call,
            'gen_ai.tool.name': 'f',
            'gen_ai.tool.call.arguments': {},
            'gen_ai.tool.call.result': 'r',
          },
        },
      );
    }
    const projected = toolDecisions({ turns }, spans);
    expect(projected).toHaveLength(n);
    expect(projected.every((decision) => decision.spans.length === 2)).toBe(true);
    counts.push(reads);
  }
  console.info('projection role reads at 16/64 decisions', counts);
  // Prefix evidence itself is quadratic in output size. Ownership must not add cubic scans.
  expect(counts[1]).toBeLessThanOrEqual((counts[0] ?? 0) * 20);
});
