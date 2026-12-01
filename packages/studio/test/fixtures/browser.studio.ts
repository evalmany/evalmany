import { appendFileSync, writeFileSync } from 'node:fs';
import { defineEval } from '@trialkit/core';
import { studio } from '../../src/index.js';

export default studio({
  eval: (config: { prompt: string; nullable: unknown }) =>
    defineEval({
      name: 'browser fixture',
      dataset: { cases: [{ id: 'a', input: 'first' }] },
      task: async (input, { caseId, signal }) => {
        appendFileSync('observed.jsonl', `${JSON.stringify({ caseId, input, config })}\n`);
        if (input === 'second') {
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        return `${config.prompt}:${input}`;
      },
      scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
    }),
  config: {
    load: () => ({
      prompt: 'saved',
      nullable: null,
      embedded: 'config\u0000end',
      literal: 'literal \uFFFD \\u0000',
    }),
    save: (config) => writeFileSync('saved-config.json', JSON.stringify(config)),
  },
  cases: {
    load: () => [
      { id: 'a\u0000end', input: 'first\u0000end', expected: 'expected\u0000end' },
      { id: 'b', input: 'second' },
    ],
    save: (cases) => writeFileSync('saved-cases.json', JSON.stringify(cases)),
  },
});
