import { appendFile, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { errorMessage, isPlainObject } from '@evalmany/core/util';
import { readReplayHistory } from '../read/history.js';
import type { HistoryRun } from '../read/types.js';
import { UsageError } from './args.js';
import { NODE_TEST_REPORT, NODE_TEST_TAP_FLAGS } from './node-test-report.js';
import type { Io } from './output.js';

const MAX_REPORT_BYTES = 64 * 1024 * 1024;

type RecordedCounts = { tests: number; failed: number };

function recordedCounts(runs: readonly HistoryRun[]) {
  let tests = 0;
  let failed = 0;
  for (const run of runs) {
    tests += run.cases.length + Number(run.checks.length > 0);
    for (const item of run.cases) {
      if (item.outcome === 'error') throw new Error('a recorded eval case ended in error');
      failed += Number(item.outcome === 'fail');
    }
    let checkFailures = 0;
    for (const item of run.checks) {
      if (item.outcome === 'error') throw new Error('a recorded set check ended in error');
      checkFailures += Number(item.outcome === 'fail');
    }
    failed += Number(checkFailures > 0);
  }
  return { tests, failed };
}

function jsonAssertion(test: unknown, runner: string): boolean {
  if (!isPlainObject(test)) return false;
  const status = String(test['status']);
  if ((runner === 'jest' || runner === 'vitest') && status === 'failed') {
    const failures = test['failureMessages'];
    return Array.isArray(failures) && failures.length === 1 && typeof failures[0] === 'string';
  }
  return ['passed', 'failed', 'pending', 'skipped', 'todo', 'disabled'].includes(status);
}

function jsonReport(text: string, runner: string, { tests, failed }: RecordedCounts): boolean {
  const report: unknown = JSON.parse(text);
  if (!(isPlainObject(report) && Array.isArray(report['testResults']))) return false;
  if (report['numTotalTests'] !== tests || report['numFailedTests'] !== failed) return false;
  if (report['numPendingTestSuites'] !== 0 || report['wasInterrupted'] === true) return false;
  if (runner === 'jest') {
    const snapshot = report['snapshot'];
    if (
      report['numRuntimeErrorTestSuites'] !== 0 ||
      !isPlainObject(snapshot) ||
      snapshot['unchecked'] !== 0 ||
      snapshot['filesRemoved'] !== 0
    )
      return false;
  }
  if (report['testResults'].length === 0) return false;
  return report['testResults'].every((file: unknown) => {
    if (!(isPlainObject(file) && Array.isArray(file['assertionResults']))) return false;
    if (file['testExecError'] != null || (runner === 'vitest' && file['message'] !== ''))
      return false;
    if (!['passed', 'failed'].includes(String(file['status']))) return false;
    return (
      file['assertionResults'].length > 0 &&
      file['assertionResults'].every((test: unknown) => jsonAssertion(test, runner))
    );
  });
}

function tapReport(text: string, { tests, failed }: RecordedCounts): boolean {
  const count = (name: string) => {
    const matches = [...text.matchAll(new RegExp(`^# ${name} (\\d+)$`, 'gm'))];
    return matches.length === 1 ? Number(matches[0]?.[1]) : undefined;
  };
  if (!(/^TAP version 13$/m.test(text) && /^# duration_ms [\d.]+\s*$/m.test(text))) return false;
  if (count('tests') !== tests || count('fail') !== failed || count('cancelled') !== 0)
    return false;
  if (/^\s+(?:exitCode|signal):|^Bail out!|^# (?:Error|Warning):/m.test(text)) return false;
  return [...text.matchAll(/^\s+failureType: ['"]([^'"]+)['"]$/gm)].every(
    (match) => match[1] === 'testCodeFailure' || match[1] === 'subtestsFailed',
  );
}

async function recordedReplay(path: string, exit: string | undefined) {
  const record: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!isPlainObject(record) || record['exitCode'] !== Number(exit))
    throw new Error('replay metadata does not match the workflow exit');
  if (typeof record['error'] === 'string') throw new Error(record['error']);
  const runner = record['runner'];
  const report = record['report'];
  if (
    typeof runner !== 'string' ||
    !['vitest', 'jest', 'node-test'].includes(runner) ||
    typeof report !== 'string' ||
    report.length === 0
  )
    throw new Error('replay metadata has no valid runner and report path');
  return { runner, report };
}

async function completeReplay(
  runner: string,
  report: string,
  results: string,
  exit: string,
): Promise<boolean> {
  // A node:test script can exit before creating its required TAP file.
  const tap = runner === 'node-test' ? await stat(report) : undefined;
  if (exit !== '0' && exit !== '1') throw new Error('runner exit was not 0 or 1');
  const history = await readReplayHistory(results);
  if (
    history.runs.length === 0 ||
    history.runs.some((run) => !run.completed || run.stoppedBy !== undefined)
  )
    throw new Error('eval recording is incomplete');
  if (exit === '0' && !history.runs.some((run) => run.cases.length > 0))
    throw new Error('runner exit 0 has no recorded eval case');
  const counts = recordedCounts(history.runs);
  if (exit === '1' && counts.failed === 0)
    throw new Error('runner exit 1 has no recorded quality failure');
  if ((tap ?? (await stat(report))).size > MAX_REPORT_BYTES)
    throw new Error('runner report exceeds 64 MiB');
  const text = await readFile(report, 'utf8');
  return runner === 'node-test' ? tapReport(text, counts) : jsonReport(text, runner, counts);
}

/** Internal workflow command. Write replay failure notices to the caller's notes file. */
export async function checkReplay(args: readonly string[], io: Io): Promise<number> {
  const [runner, exit, report, results, side, notes] = args;
  if (runner === 'pytest')
    throw new UsageError(
      'pytest replay uses the Python CLI: run uvx evalmany _check-replay pytest',
    );
  if (
    args.length !== 6 ||
    !runner ||
    !['vitest', 'jest', 'node-test', 'recorded'].includes(runner) ||
    !['head', 'base'].includes(side ?? '') ||
    !report ||
    !results ||
    !notes
  )
    throw new UsageError(
      '_check-replay requires runner, exit code, report, results, head|base and notes path',
    );
  let accepted = false;
  let actualRunner = runner;
  let actualReport = report;
  let detail = '';
  try {
    if (runner === 'recorded') {
      const recorded = await recordedReplay(report, exit);
      actualRunner = recorded.runner;
      actualReport = recorded.report;
    }
    if (!exit) throw new Error('runner exit was not 0 or 1');
    accepted = await completeReplay(actualRunner, actualReport, results, exit);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (
      actualRunner === 'node-test' &&
      failure?.code === 'ENOENT' &&
      typeof failure.path === 'string' &&
      resolve(failure.path) === resolve(actualReport)
    ) {
      detail = ` The eval script must create ${NODE_TEST_REPORT}; put ${NODE_TEST_TAP_FLAGS} before the test paths.`;
    } else if (runner === 'recorded') {
      detail = ` Cause: ${errorMessage(error)}.`;
    }
    accepted = false;
  }
  if (accepted) return 0;
  const notice = `Runner failure: the ${side} replay did not finish and record every eval (runner ${actualRunner}, exit ${JSON.stringify(exit)}, report ${JSON.stringify(actualReport)}).${detail} Fix the replay errors and run it again.`;
  await appendFile(notes, `\n> ${notice}\n`);
  io.stderr(`evalmany: ${notice}\n`);
  return 1;
}
