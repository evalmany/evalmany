import { readFileSync } from 'node:fs';
import type { CaseOutcome, CheckOutcome, TrialkitEvent } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { inputHash } from '../src/case-hash.js';
import { validateRun } from '../src/child/runner.js';
import type { StudioRequest } from '../src/protocol.js';

const selected = [{ id: 'a', input: 'one' }];
const request: Extract<StudioRequest, { action: 'run' }> = {
  protocol: 1,
  action: 'run',
  config: {},
  cases: selected,
  trials: 1,
  dir: '/runs',
  tempDir: '/scratch',
};

/** A completed run in which the selected case passed, optionally stopped by a limit. */
function stoppedRun(stoppedBy?: string): TrialkitEvent[] {
  const base = { schemaVersion: 1, runId: 'run', time: '2026-11-13T00:00:00.000Z' };
  return [
    { ...base, type: 'RunStarted' },
    {
      ...base,
      type: 'CaseCompleted',
      caseId: 'a',
      outcome: 'pass',
      passes: 1,
      failures: 0,
      errors: 0,
      inputHash: inputHash('one'),
    },
    { ...base, type: 'RunCompleted', summary: { ok: false, ...(stoppedBy ? { stoppedBy } : {}) } },
  ] as unknown as TrialkitEvent[];
}

const exits = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/studio-protocol/runner-exits.json', import.meta.url),
    'utf8',
  ),
) as {
  title: string;
  caseOutcome: CaseOutcome;
  check?: { outcome: CheckOutcome; reason?: string };
  code: number | null;
  accepted: boolean;
}[];

it.each(exits)('$title', ({ caseOutcome, check, code, accepted }) => {
  const events = stoppedRun();
  const result = events[1];
  if (result?.type !== 'CaseCompleted') throw new Error('Missing case');
  result.outcome = caseOutcome;
  if (check) {
    events.splice(2, 0, {
      schemaVersion: result.schemaVersion,
      runId: result.runId,
      time: result.time,
      type: 'CheckCompleted',
      name: 'all',
      ...check,
    });
  }
  const validate = () => validateRun(events, code, request, selected, {});
  if (accepted) {
    expect(validate()).toEqual({ runId: 'run', discovered: [] });
  } else {
    expect(validate).toThrow(`test runner exited ${code} without a recorded failure`);
  }
});

// The studio sets the budget, the error limit and the run time limit in `runOptions`: a stop by one
// of them explains exit code 1 of a runner whose eval fails its closing hook. No other stop does.
describe('validateRun and the exit code of a runner after a stop', () => {
  it.each(['tokenBudget', 'maxErrors', 'runTimeout'])('accepts exit code 1 after %s', (cause) => {
    expect(validateRun(stoppedRun(cause), 1, request, selected, {})).toEqual({
      runId: 'run',
      discovered: [],
    });
  });

  it.each(['signal', 'error', 'newCause'])('refuses exit code 1 after %s', (cause) => {
    expect(() => validateRun(stoppedRun(cause), 1, request, selected, {})).toThrow(
      'test runner exited 1 without a recorded failure',
    );
  });

  it.each([
    { cause: 'tokenBudget', reason: 'token budget of 5 reached' },
    { cause: 'maxErrors', reason: 'error limit of 2 reached' },
    { cause: 'runTimeout', reason: 'run timed out after 100 ms' },
  ])('accepts an unstarted case only when $cause explains its skip', ({ cause, reason }) => {
    const events = stoppedRun(cause);
    const previous = events[1];
    if (previous?.type !== 'CaseCompleted') throw new Error('Missing case');
    const { schemaVersion, runId, time, caseId } = previous;
    events[1] = {
      schemaVersion,
      runId,
      time,
      type: 'CaseCompleted',
      caseId,
      outcome: 'skip',
      reason,
      passes: 0,
      failures: 0,
      errors: 0,
    };
    const options = { tokenBudget: 5, maxErrors: 2, runTimeoutMs: 100 };
    expect(validateRun(events, 1, request, selected, options).runId).toBe('run');
    const last = events.at(-1);
    if (last?.type !== 'RunCompleted') throw new Error('Missing run end');
    last.summary.stoppedBy = cause === 'maxErrors' ? 'tokenBudget' : 'maxErrors';
    expect(() => validateRun(events, 1, request, selected, options)).toThrow();
  });
});
