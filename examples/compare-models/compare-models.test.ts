// `pnpm test` replays the cassettes: no network, no key, no fee. It does not gate on the answers of
// the models, because a case that a model gets wrong is a result of the comparison. It checks that
// the replay gives every case a verdict, and that it gives the outcomes of the latest recorded run.
// A cassette that no longer fits the prompt, the tickets, the questions or the checks fails here.
import { readRuns } from '@trialkit/core/node';
import { expect, it } from 'vitest';
import { compareModels, historyDir, SETS, type SetName, withoutVerdict } from './compare-models.ts';

/** The outcome and the trial counts of each case, and the outcome of each set check, of a run. */
function verdicts(
  cases: { caseId: string; outcome: string; passes: number; failures: number }[],
  checks: { name: string; outcome: string }[],
) {
  return {
    cases: Object.fromEntries(
      cases.map(({ caseId, outcome, passes, failures }) => [caseId, { outcome, passes, failures }]),
    ),
    checks: Object.fromEntries(checks.map(({ name, outcome }) => [name, outcome])),
  };
}

/** The verdicts of the latest recorded run of a model in a set. */
async function recordedVerdicts(set: SetName, model: string) {
  const runs = [];
  for await (const { file, runs: fileRuns, problems } of readRuns([historyDir(set, model)])) {
    expect(problems, file).toEqual([]);
    runs.push(...fileRuns);
  }
  runs.sort((a, b) => a.events[0].time.localeCompare(b.events[0].time));
  const latest = runs.at(-1);
  expect(latest?.complete, `the latest run of ${model} is complete`).toBe(true);
  const events = latest?.events ?? [];
  return verdicts(
    events.flatMap((event) => (event.type === 'CaseCompleted' ? [event] : [])),
    events.flatMap((event) => (event.type === 'CheckCompleted' ? [event] : [])),
  );
}

it.each(Object.keys(SETS) as SetName[])(
  'replays the latest recorded run of each model in %s',
  async (set) => {
    const results = await compareModels(set, 'replay');
    for (const [model, result] of Object.entries(results)) {
      expect(withoutVerdict(result), `the cases of ${model} without a verdict`).toEqual([]);
      expect(
        verdicts(result.cases, result.checks),
        `the replay of ${model} against its latest recorded run`,
      ).toEqual(await recordedVerdicts(set, model));
    }
  },
);

it('records the served model and the price of every trial of the routing set', async () => {
  const results = await compareModels('routing', 'replay');
  for (const [model, result] of Object.entries(results)) {
    for (const { caseId, trials } of result.cases) {
      for (const { trial, metrics, attachments } of trials) {
        const where = `${model}, ${caseId}, trial ${trial}`;
        expect(metrics?.costUsd, `the price of ${where}`).toBeTypeOf('number');
        expect(
          attachments.find(({ name }) => name === 'servedModel')?.value,
          `the served model of ${where}`,
        ).toBeTypeOf('string');
      }
    }
  }
});
