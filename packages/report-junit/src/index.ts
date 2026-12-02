import type { Reporter } from '@trialkit/core';
import { isLogEntry, LOG_ATTACHMENT } from '@trialkit/core/internal';
import { type RunFileOptions, runFilePath } from '@trialkit/core/node';
import { publishXml } from './publish.js';
import { caseTestCase, checkTestCase, junitXml, type RunRecord, trialRecord } from './report.js';

/**
 * Writes one JUnit XML file per run, when the run completes: a test suite per run, a test case per
 * case, and one per set check. Keeps state per run, so one reporter can serve several runs. Node.js.
 */
export function junitFile(options: RunFileOptions): Reporter {
  const pathOf = runFilePath(options, 'junitFile', 'xml');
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
        case 'CaseCompleted': {
          run.cases.push(
            caseTestCase(event, run.trials.get(event.caseId) ?? [], run.logs.get(event.caseId)),
          );
          run.trials.delete(event.caseId);
          run.logs.delete(event.caseId);
          return;
        }
        case 'CheckCompleted':
          run.checks.push(checkTestCase(event));
          return;
        case 'RunCompleted': {
          runs.delete(event.runId);
          const xml = junitXml(run, event);
          await publishXml(pathOf(run.started), xml);
          return;
        }
      }
    },
  };
}
