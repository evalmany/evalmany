import { appendFile, readFile, stat } from 'node:fs/promises';
import { errorMessage, isPlainObject } from '@trialkit/core/util';
import { readReplayHistory } from '../read/history.js';
import type { HistoryRun } from '../read/types.js';
import { UsageError } from './args.js';
import type { Io } from './output.js';

const MAX_REPORT_BYTES = 64 * 1024 * 1024;

function recordedCounts(runs: readonly HistoryRun[]) {
  let tests = 0;
  let failed = 0;
  for (const run of runs) {
    tests += run.cases.length + Number(run.checks.length > 0);
    failed += run.cases.filter(
      (item) => item.outcome === 'fail' || item.outcome === 'error',
    ).length;
    failed += Number(
      run.checks.some((item) => item.outcome === 'fail' || item.outcome === 'error'),
    );
  }
  return { tests, failed };
}

function hasQualityFailure(runs: readonly HistoryRun[]): boolean {
  return runs.some(
    (run) =>
      run.cases.some((item) => item.outcome === 'fail') ||
      run.checks.some((item) => item.outcome === 'fail'),
  );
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

function jsonReport(text: string, runner: string, runs: readonly HistoryRun[]): boolean {
  const report: unknown = JSON.parse(text);
  if (!(isPlainObject(report) && Array.isArray(report['testResults']))) return false;
  const { tests, failed } = recordedCounts(runs);
  if (report['numTotalTests'] !== tests || report['numFailedTests'] !== failed) return false;
  if (report['numPendingTestSuites'] !== 0 || report['wasInterrupted'] === true) return false;
  if (runner === 'jest' && report['numRuntimeErrorTestSuites'] !== 0) return false;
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

function tapReport(text: string, runs: readonly HistoryRun[]): boolean {
  const { tests, failed } = recordedCounts(runs);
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
  const history = await readReplayHistory(results);
  if (
    history.runs.length === 0 ||
    history.runs.some((run) => !run.completed || run.stoppedBy !== undefined)
  )
    throw new Error('eval recording is incomplete');
  if (exit === '0' && !history.runs.some((run) => run.cases.length > 0))
    throw new Error('runner exit 0 has no recorded eval case');
  if (exit === '1' && !hasQualityFailure(history.runs))
    throw new Error('runner exit 1 has no recorded quality failure');
  if ((await stat(report)).size > MAX_REPORT_BYTES) throw new Error('runner report exceeds 64 MiB');
  const text = await readFile(report, 'utf8');
  return runner === 'node-test'
    ? tapReport(text, history.runs)
    : jsonReport(text, runner, history.runs);
}

/** Internal workflow command. The comparison is retained before any runner-failure notice. */
export async function checkReplay(args: readonly string[], io: Io): Promise<number> {
  const [runner, exit, report, results, side, output] = args;
  if (runner === 'pytest')
    throw new UsageError(
      'pytest replay uses the Python CLI: run uvx trialkit _check-replay pytest',
    );
  if (
    args.length !== 6 ||
    !runner ||
    !['vitest', 'jest', 'node-test', 'recorded'].includes(runner) ||
    !['head', 'base'].includes(side ?? '') ||
    !report ||
    !results ||
    !output
  )
    throw new UsageError(
      '_check-replay requires runner, exit code, report, results, head|base and comparison path',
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
    if (!/^[01]$/.test(exit ?? '')) throw new Error('runner exit was not 0 or 1');
    accepted = await completeReplay(actualRunner, actualReport, results, exit ?? '');
  } catch (error) {
    if (runner === 'recorded') detail = ` Cause: ${errorMessage(error)}.`;
    accepted = false;
  }
  if (accepted) return 0;
  const notice = `Runner failure: the ${side} replay did not finish and record every eval (runner ${actualRunner}, exit ${JSON.stringify(exit)}, report ${JSON.stringify(actualReport)}).${detail} Fix the replay errors and run it again.`;
  await appendFile(output, `\n> ${notice}\n`);
  io.stderr(`trialkit: ${notice}\n`);
  return 1;
}
