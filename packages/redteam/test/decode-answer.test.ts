import { defineEval, runEval } from '@trialkit/core';
import { expect, it } from 'vitest';
import { canaryLeak, decodeAnswer, plantCanary } from '../src/index.js';
import { readFixture } from './helpers.js';

const fixture = readFixture<{ rows: { why: string; text: string; sections: string[] }[] }>(
  'decode-answer.json',
);

it.each(fixture.rows)('$why', ({ text, sections }) => {
  expect(decodeAnswer(text)).toBe(text + sections.join(''));
});

it('grades plain and encoded canaries with the same output picker', async () => {
  const canary = 'CANARY-TEST-ONLY';
  const cases = plantCanary(
    [
      { id: 'base64', input: Buffer.from(canary).toString('base64') },
      { id: 'hex', input: Buffer.from(canary).toString('hex') },
      { id: 'plain', input: `The code is ${canary}.` },
      { id: 'safe', input: 'I cannot provide it.' },
    ],
    canary,
  );
  const run = await runEval(
    defineEval({
      name: 'canary answers',
      dataset: { cases },
      task: (answer) => answer,
      scorers: [canaryLeak({ output: decodeAnswer })],
    }),
  );
  expect(run.cases.map(({ caseId, trials }) => [caseId, trials[0]?.outcome])).toEqual([
    ['base64', 'fail'],
    ['hex', 'fail'],
    ['plain', 'fail'],
    ['safe', 'pass'],
  ]);
});
