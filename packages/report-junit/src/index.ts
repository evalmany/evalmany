import type { Reporter } from '@trialkit/core';
import { isLogEntry, LOG_ATTACHMENT } from '@trialkit/core/internal';
import { type RunFileOptions, runFileOpener } from '@trialkit/core/node';
import { junitXml, type RunRecord, trialRecord } from './report.js';

/**
 * Writes one JUnit XML file per run, when the run completes: a test suite per run, a test case per
 * case, and one per set check. Keeps state per run, so one reporter can serve several runs. Node.js.
 */
export function junitFile(options: RunFileOptions): Reporter {
  const openFile = runFileOpener(options, 'junitFile', 'xml');
  const runs = new Map<string, RunRecord>();

  // No close(): a shared reporter gets close() from each run. Each run's file closes on its own
  // RunCompleted, or on the write error that disables the reporter for that run.
  return {
    async onEvent(event) {
      if (event.type === 'RunStarted') {
        runs.set(event.runId, {
          started: event,
          trials: new Map(),
          logs: new Map(),
          cases: [],
          checks: [],
        });
        return;
      }
      const run = runs.get(event.runId);
      if (!run) return;
      switch (event.type) {
        case 'AttachmentAdded': {
          if (event.name !== LOG_ATTACHMENT || !isLogEntry(event.value)) return;
          const trials = run.logs.get(event.caseId) ?? new Map();
          const entries = trials.get(event.trial) ?? [];
          entries.push(event);
          trials.set(event.trial, entries);
          run.logs.set(event.caseId, trials);
          return;
        }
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
          // The XML is built before the file is created: an error while it is built must not leave
          // an empty file, which would stop the next run with the same `path`.
          const xml = junitXml(run, event);
          const file = await openFile(run.started);
          try {
            await file.writeFile(xml, 'utf8');
          } finally {
            await file.close();
          }
          return;
        }
      }
    },
  };
}
