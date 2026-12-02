import type { DecisionQuestion } from '@trialkit/core';
import { expect, it } from 'vitest';
import { openaiDecisions } from '../src/openai.js';
import { typesafeDecisions } from '../src/typesafe.js';

it.each(['openai', 'typesafe'] as const)(
  '%s maps reverse-order decision answers with linear name reads',
  async (provider) => {
    for (const n of [32, 128]) {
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
      const reply = await client.decide({ state: {}, questions });
      expect(reply.answers.map((answer) => answer.name)).toEqual(names);
      expect(reply.answers).toHaveLength(n);
      expect(reads).toBeLessThanOrEqual(2 * n);
    }
  },
);
