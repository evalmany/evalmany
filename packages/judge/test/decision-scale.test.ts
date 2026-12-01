import type { DecisionQuestion } from '@trialkit/core';
import { expect, it } from 'vitest';
import { openaiDecisions } from '../src/openai.js';
import { typesafeDecisions } from '../src/typesafe.js';

it.each(['openai', 'typesafe'] as const)(
  '%s maps reverse-order decision answers with linear name reads',
  async (provider) => {
    const measurements: { n: number; reads: number; milliseconds: number }[] = [];
    for (const n of [32, 128]) {
      const rounds: { reads: number; milliseconds: number }[] = [];
      for (let round = 0; round < 3; round += 1) {
        let reads = 0;
        const questions: DecisionQuestion[] = Array.from({ length: n }, (_, index) => ({
          kind: 'yesNo',
          text: 'Correct?',
          get name() {
            reads += 1;
            return `q${index}`;
          },
        }));
        const names = Array.from({ length: n }, (_, index) => `q${n - index - 1}`);
        const answers =
          provider === 'openai'
            ? names.map((name) => ({ name, type: 'predicate', probability: 0.75 }))
            : Object.fromEntries(names.map((name) => [name, { type: 'noul', noul: 0.75 }]));
        const make = provider === 'openai' ? openaiDecisions : typesafeDecisions;
        const client = make({
          apiKey: 'fake',
          model: 'm',
          fetch: async () => new Response(JSON.stringify({ model: 'snapshot', answers })),
        });
        const start = performance.now();
        const reply = await client.decide({ state: {}, questions });
        rounds.push({ reads, milliseconds: performance.now() - start });
        expect(reply.answers.map((answer) => answer.name)).toEqual(names);
        expect(reply.answers).toHaveLength(n);
      }
      measurements.push({
        n,
        reads: rounds[0]?.reads ?? 0,
        milliseconds: Math.min(...rounds.map((round) => round.milliseconds)),
      });
    }
    console.info(provider, measurements);
    for (const { n, reads } of measurements) expect(reads).toBeLessThanOrEqual(2 * n);
  },
);
