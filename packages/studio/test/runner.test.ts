import type { TrialkitEvent } from '@trialkit/core';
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
};

/** A completed run in which the selected case passed and the run stopped for this cause. */
function stoppedRun(stoppedBy: string): TrialkitEvent[] {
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
    { ...base, type: 'RunCompleted', summary: { ok: false, stoppedBy } },
  ] as unknown as TrialkitEvent[];
}

// The studio sets the budget, the error limit and the run time limit in `runOptions`: a stop by one
// of them explains exit code 1 of a runner whose eval fails its closing hook. No other stop does.
describe('validateRun and the exit code of a runner after a stop', () => {
  it.each(['tokenBudget', 'maxErrors', 'runTimeout'])('accepts exit code 1 after %s', (cause) => {
    expect(validateRun(stoppedRun(cause), 1, request, selected)).toEqual({
      runId: 'run',
      discovered: [],
    });
  });

  it.each(['signal', 'error', 'newCause'])('refuses exit code 1 after %s', (cause) => {
    expect(() => validateRun(stoppedRun(cause), 1, request, selected)).toThrow(
      'test runner exited 1 without a recorded failure',
    );
  });
});
