import type { FileHandle } from 'node:fs/promises';
import type { Reporter } from '@trialkit/core';
import { type RunFileOptions, runFileOpener } from '@trialkit/core/node';
import { junitXml, type RunRecord, trialRecord } from './report.js';

/**
 * Writes one JUnit XML file per run, when the run completes: a test suite per run, a test case per
 * case, and one per set check. Keeps state per run, so one reporter can serve several runs. Node.js.
 */
export function junitFile(options: RunFileOptions): Reporter {
  const openFile = runFileOpener(options, 'junitFile', 'xml');
  const runs = new Map<string, RunRecord & { file: FileHandle }>();

  // No close(): a shared reporter gets close() from each run. Each run's file closes on its own
  // RunCompleted, or on the write error that disables the reporter for that run.
  return {
    async onEvent(event) {
      if (event.type === 'RunStarted') {
        const file = await openFile(event);
        runs.set(event.runId, { started: event, file, trials: new Map(), cases: [], checks: [] });
        return;
      }
      const run = runs.get(event.runId);
      if (!run) return;
      switch (event.type) {
        case 'TrialCompleted': {
          const trials = run.trials.get(event.caseId) ?? [];
          trials.push(trialRecord(event));
          run.trials.set(event.caseId, trials);
          return;
        }
        case 'CaseCompleted':
          run.cases.push(event);
          return;
        case 'CheckCompleted':
          run.checks.push(event);
          return;
        case 'RunCompleted': {
          runs.delete(event.runId);
          try {
            await run.file.writeFile(junitXml(run, event), 'utf8');
          } finally {
            await run.file.close();
          }
          return;
        }
      }
    },
  };
}
