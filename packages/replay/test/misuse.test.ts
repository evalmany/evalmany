import { defineEval, runEval } from '@trialkit/core';
import { expect, it } from 'vitest';
import { recordingFetch, replayFetch } from '../src/index.js';

it.each(['credential', 'body'] as const)(
  'classifies replay %s refusal as misuse, not quality',
  async (kind) => {
    const replay = replayFetch([]);
    const result = await runEval(
      defineEval({
        name: 'replay misuse',
        dataset: { cases: [{ id: 'one', input: '' }] },
        task: async () => {
          await replay(
            kind === 'credential' ? 'https://model.test/?token=hidden' : 'https://model.test/',
            kind === 'body' ? { method: 'POST', body: new Blob(['x']) } : undefined,
          );
          return '';
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
  },
);

it('does not brand an arbitrary upstream TypeError as misuse', async () => {
  const record = recordingFetch(async () => {
    throw new TypeError('app task error');
  }, []);
  const result = await runEval(
    defineEval({
      name: 'upstream',
      dataset: { cases: [{ id: 'one', input: '' }] },
      task: async () => {
        await record('https://model.test/');
        return '';
      },
      scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
    }),
  );
  expect(result.cases[0]).toMatchObject({ outcome: 'fail', failures: 1, errors: 0 });
});
