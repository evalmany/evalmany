// `pnpm test` replays the cassettes: no network, no key, no fee. It does not gate on the answers of
// the models, because a case that a model gets wrong is a result of the comparison. It checks that
// the replay gives every case a verdict, and that it gives the outcomes of the latest recorded run.
// A cassette that no longer fits the prompt, the tickets or the checks fails here.
import { readRuns } from '@trialkit/core/node';
import { expect, it } from 'vitest';
import { compareModels, historyDir, withoutVerdict } from './compare-models.ts';

/** The outcome and the trial counts of each case in the latest recorded run of a model. */
async function recordedCases(model: string) {
  const runs = [];
  for await (const { file, runs: fileRuns, problems } of readRuns([historyDir(model)])) {
    expect(problems, file).toEqual([]);
    runs.push(...fileRuns);
  }
  runs.sort((a, b) => a.events[0].time.localeCompare(b.events[0].time));
  const latest = runs.at(-1);
  expect(latest?.complete, `the latest run of ${model} is complete`).toBe(true);
  return Object.fromEntries(
    (latest?.events ?? []).flatMap((event) =>
      event.type === 'CaseCompleted'
        ? [
            [
              event.caseId,
              { outcome: event.outcome, passes: event.passes, failures: event.failures },
            ],
          ]
        : [],
    ),
  );
}

it('replays the latest recorded run of each model', async () => {
  const results = await compareModels('replay');
  for (const [model, result] of Object.entries(results)) {
    expect(withoutVerdict(result), `the cases of ${model} without a verdict`).toEqual([]);
    const replayed = Object.fromEntries(
      result.cases.map(({ caseId, outcome, passes, failures }) => [
        caseId,
        { outcome, passes, failures },
      ]),
    );
    expect(replayed, `the replay of ${model} against its latest recorded run`).toEqual(
      await recordedCases(model),
    );
  }
});
