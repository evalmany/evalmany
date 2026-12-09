import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromDecisionFunction, fromFunction, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { metricJudge } from '@trialkit/judge';
import { answerRelevanceV1 } from '@trialkit/judge/metrics';
import { expect, test } from 'vitest';
import { compareRuns, readHistory } from '../../packages/cli/dist/esm/index.js';

const model = fromFunction('fake:judge', () => ({
  text: '{"pass":true,"reason":"Relevant."}',
  model: 'extractor-snapshot',
}));
const extractor = fromFunction('fake:judge', ({ messages }) => ({
  text: JSON.stringify({ items: JSON.parse(messages[1].content).answer.split(' ') }),
  model: 'extractor-snapshot',
}));
function decisions(snapshot) {
  return fromDecisionFunction('fake:decision', ({ questions }) => ({
    model: snapshot,
    answers: questions.map(({ name }) => ({ name, kind: 'yesNo', probability: 1 })),
  }));
}

async function history(dir, scorer, answer) {
  const result = await runEval(
    {
      name: 'hybrid-comparison',
      dataset: { cases: [{ id: 'c', input: 'What?' }] },
      task: (request) => ({ request, answer }),
      scorers: [scorer],
    },
    { reporters: [jsonlFile({ dir })] },
  );
  expect(result.summary.ok).toBe(true);
  return (await readHistory([dir])).runs;
}

test('compares a hybrid run separately from other modes and changed model snapshots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'trialkit-hybrid-'));
  try {
    const text = metricJudge(answerRelevanceV1, { model });
    const first = metricJudge(answerRelevanceV1, {
      hybrid: { extractor, decisions: decisions('first') },
    });
    const second = metricJudge(answerRelevanceV1, {
      hybrid: { extractor, decisions: decisions('second') },
    });
    const baseline = await history(join(root, 'base'), first, 'Alpha.');
    const same = await history(join(root, 'same'), first, 'Alpha. Beta.');
    const changedModel = await history(join(root, 'model'), second, 'Alpha.');
    const changedMode = await history(join(root, 'mode'), text, 'Alpha.');
    expect(compareRuns(baseline, same).evals[0]?.differences).toEqual([]);
    expect(compareRuns(baseline, changedModel).evals[0]?.differences).toEqual([
      {
        kind: 'judge',
        name: 'answer-relevance decision reply model',
        base: 'first',
        head: 'second',
      },
    ]);
    expect(compareRuns(baseline, changedMode).evals[0]?.differences).toContainEqual({
      kind: 'scorer',
      name: 'answer-relevance version',
      base: 'answer-relevance-hybrid@1',
      head: 'answer-relevance@1:reply2',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
