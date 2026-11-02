// `pnpm test` replays the recorded promotion check of the row `candidate`: no network, no key, no
// fee. The replay answers every case of both configs from `cassette.json`, and `trialkit compare`
// decides as it did for the recording. A change to a row of `db.json`, a prompt or a ticket makes a
// request that the cassette does not hold: a case ends in `error`, and this test fails. README.md
// shows how to record again.
import type { RunStarted } from '@trialkit/core';
import { expect, it } from 'vitest';
import { checkPromotion, describeDecision } from './promote.ts';
import { PRODUCTION, readConfig } from './src/db.ts';

it('replays the recorded check: the candidate regresses, so it does not replace production', async () => {
  const started: RunStarted[] = [];
  const { status, runs } = await checkPromotion('candidate', 'replay', [
    {
      onEvent(event) {
        if (event.type === 'RunStarted') started.push(event);
      },
    },
  ]);
  const [production, candidate] = runs;

  // Each run records the config of its row, so that a report can group the runs by config.
  expect(started.map(({ config }) => config)).toEqual([
    readConfig(PRODUCTION),
    readConfig('candidate'),
  ]);
  // The cassette is current: every case of both runs got a verdict.
  for (const { result } of runs) {
    expect(result.cases.filter(({ outcome }) => outcome === 'error')).toEqual([]);
  }
  // The decision is a regression, not a failure to compare: production passes, and the candidate
  // fails a case that must never fail.
  expect(production.result.summary.ok).toBe(true);
  expect(
    candidate.result.cases.filter(
      ({ outcome, tags }) => outcome === 'fail' && tags.includes('regression'),
    ),
  ).not.toEqual([]);
  expect(status).toBe(1);
});

// Neither case starts a run: a row that does not exist has no config, and a config cannot regress
// against itself, so a gate that passed there would pass for nothing.
it.each([
  [PRODUCTION, `The candidate must be another row than "${PRODUCTION}"`],
  ['missing', 'The database has no config "missing"'],
])('rejects the candidate %s before any run', async (candidate, message) => {
  await expect(checkPromotion(candidate, 'replay')).rejects.toThrow(message);
});

// The recorded candidate is blocked, so only this test sees the update of a candidate that passes.
it('prints the update for a candidate that passes: the row, the candidate and the tested hash', () => {
  const text = describeDecision('candidate', 0, `sha256:${'ab'.repeat(32)}`);

  expect(text).toContain('Promote "candidate"');
  expect(text).toContain('set the config of "production" to the config of "candidate"');
  expect(text).toContain('sha256:abababababab…');
});

// Any code but 0 blocks: 1 is a regression or nothing to compare, and 2 is a bad argument.
it.each([1, 2])('prints no update when trialkit compare exits with %i', (status) => {
  const text = describeDecision('candidate', status, `sha256:${'ab'.repeat(32)}`);

  expect(text).toContain('Do not promote "candidate"');
  expect(text).not.toContain('set the config');
});
