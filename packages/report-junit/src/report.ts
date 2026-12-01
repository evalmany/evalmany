import type {
  AttachmentAdded,
  CaseCompleted,
  CheckCompleted,
  ErrorInfo,
  RunCompleted,
  RunStarted,
  TrialCompleted,
  TrialOutcome,
} from '@trialkit/core';
import { formatLogs } from '@trialkit/core/internal';
import { attributes, escapeText, seconds } from './xml.js';

/** What the reporter keeps of a trial: enough for the report, without the score data. */
export interface TrialRecord {
  trial: number;
  outcome: TrialOutcome;
  durationMs: number;
  /** The scores that did not pass. */
  failing: { name: string; value: number; reason: string | undefined }[];
  error?: ErrorInfo;
}

/** The events of one run, collected until `RunCompleted`. */
export interface RunRecord {
  started: RunStarted;
  /** Trials by case id, in the order they ended. */
  trials: Map<string, TrialRecord[]>;
  logs: Map<string, Map<number, AttachmentAdded[]>>;
  cases: CaseCompleted[];
  checks: CheckCompleted[];
}

export function trialRecord({
  trial,
  outcome,
  durationMs,
  scores,
  error,
}: TrialCompleted): TrialRecord {
  return {
    trial,
    outcome,
    durationMs,
    failing: scores
      .filter((score) => !score.pass)
      .map(({ name, value, reason }) => ({ name, value, reason })),
    ...(error && { error }),
  };
}

/** One `testcase`. `kind` is the child element that marks its outcome; `pass` has none. */
interface TestCase {
  name: string;
  /** The synthetic run verdict uses a classname distinct from every case and check. */
  runVerdict?: true;
  /** Set checks must not share an identity with a user-named case. */
  setCheck?: true;
  /** Milliseconds. Undefined for set checks: their events have no duration. */
  durationMs?: number;
  kind: 'pass' | 'failure' | 'error' | 'skipped';
  message?: string;
  /** Element text: the details of the failing trials, or the value of a set check. */
  body?: string | undefined;
  /** The `system-out` note of a passing test case. */
  output?: string;
}

/** The JUnit XML document of one run. Each case and each set check is one `testcase`. */
export function junitXml(run: RunRecord, completed: RunCompleted): string {
  const testCases = [
    ...run.cases.map((c) =>
      caseTestCase(c, run.trials.get(c.caseId) ?? [], run.logs.get(c.caseId)),
    ),
    ...run.checks.map(checkTestCase),
  ];
  if (
    completed.summary.stoppedBy !== undefined ||
    !(completed.summary.ok || testCases.some(({ kind }) => kind === 'failure' || kind === 'error'))
  ) {
    testCases.push({
      name: 'run',
      runVerdict: true,
      kind: 'failure',
      message:
        completed.summary.stoppedBy === undefined
          ? 'run did not pass'
          : `run stopped early (${completed.summary.stoppedBy})`,
    });
  }
  const count = (kind: TestCase['kind']) =>
    String(testCases.filter((testCase) => testCase.kind === kind).length);
  const { evalName, dataset, labels, runId, configHash } = run.started;
  const properties = [
    `      <property${attributes({ name: 'dataset.hash', value: dataset.hash })}/>`,
    `      <property${attributes({ name: 'trialkit.run_id', value: runId })}/>`,
    `      <property${attributes({ name: 'trialkit.ok', value: String(completed.summary.ok) })}/>`,
    ...(completed.summary.stoppedBy === undefined
      ? []
      : [
          `      <property${attributes({ name: 'trialkit.stopped_by', value: completed.summary.stoppedBy })}/>`,
        ]),
    ...(configHash === undefined
      ? []
      : [`      <property${attributes({ name: 'trialkit.config_hash', value: configHash })}/>`]),
    ...Object.entries(labels).map(
      ([name, value]) => `      <property${attributes({ name: `label.${name}`, value })}/>`,
    ),
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites>',
    `  <testsuite${attributes({
      name: evalName,
      tests: String(testCases.length),
      failures: count('failure'),
      errors: count('error'),
      skipped: count('skipped'),
      time: seconds(completed.summary.durationMs),
      timestamp: run.started.time,
    })}>`,
    '    <properties>',
    ...properties,
    '    </properties>',
    ...testCases.map((testCase) => renderTestCase(evalName, testCase)),
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}

function caseTestCase(
  c: CaseCompleted,
  trials: TrialRecord[],
  logs: Map<number, AttachmentAdded[]> | undefined,
): TestCase {
  const durationMs = trials.reduce((sum, trial) => sum + trial.durationMs, 0);
  const logText = [...(logs ?? [])]
    .flatMap(([trial, entries]) => formatLogs(entries).map((line) => `trial ${trial}: ${line}`))
    .join('\n');
  const output = [c.outcome === 'xpass' ? (c.reason ?? 'known failure passed') : '', logText]
    .filter(Boolean)
    .join('\n');
  const base = { name: c.caseId, durationMs, ...(output && { output }) };
  switch (c.outcome) {
    case 'pass':
      return { ...base, kind: 'pass' };
    case 'xpass':
      return { ...base, kind: 'pass' };
    case 'fail':
      return {
        ...base,
        kind: 'failure',
        message: c.reason ?? 'case failed',
        body: trialDetails(trials),
      };
    case 'error':
      return {
        ...base,
        kind: 'error',
        message: c.reason ?? 'case errored',
        body: trialDetails(trials),
      };
    case 'skip':
      return { ...base, kind: 'skipped', message: c.reason ?? 'skipped' };
    case 'xfail':
      return { ...base, kind: 'skipped', message: `known failure: ${c.reason ?? ''}` };
  }
}

function checkTestCase(c: CheckCompleted): TestCase {
  const name = `set checks > ${c.name}`;
  const value = c.value === undefined ? undefined : `value ${c.value}`;
  switch (c.outcome) {
    case 'pass':
      return { name, setCheck: true, kind: 'pass' };
    case 'fail':
      return {
        name,
        setCheck: true,
        kind: 'failure',
        message: c.reason ?? 'check failed',
        body: value,
      };
    case 'error':
      return {
        name,
        setCheck: true,
        kind: 'error',
        message: c.reason ?? 'check errored',
        body: value,
      };
    case 'skip':
      return { name, setCheck: true, kind: 'skipped', message: c.reason ?? 'skipped' };
  }
}

/** One block per trial that did not pass: its outcome, the failing scores, and the error. */
function trialDetails(trials: TrialRecord[]): string {
  return trials
    .filter((trial) => trial.outcome !== 'pass')
    .map((trial) => {
      const lines = [`trial ${trial.trial}: ${trial.outcome}`];
      for (const { name, value, reason } of trial.failing) {
        lines.push(`  ${name}: value ${value}${reason ? `, ${reason}` : ''}`);
      }
      if (trial.error) lines.push(describeError(trial.error));
      return lines.join('\n');
    })
    .join('\n');
}

/** `Name: message`, then the cause chain, then the stack. */
function describeError(error: ErrorInfo): string {
  const cause = error.cause ? `\n  caused by ${describeError(error.cause)}` : '';
  const stack = error.stack ? `\n${error.stack}` : '';
  return `${error.name}: ${error.message}${cause}${stack}`;
}

function renderTestCase(classname: string, testCase: TestCase): string {
  const caseClassname = testCase.setCheck ? `${classname} [set checks]` : classname;
  const open = `    <testcase${attributes({
    classname: testCase.runVerdict ? `${classname} [run verdict]` : caseClassname,
    name: testCase.name,
    time: testCase.durationMs === undefined ? undefined : seconds(testCase.durationMs),
  })}`;
  const children: string[] = [];
  if (testCase.kind !== 'pass') {
    const message = attributes({ message: testCase.message });
    children.push(
      testCase.body
        ? `      <${testCase.kind}${message}>${escapeText(testCase.body)}</${testCase.kind}>`
        : `      <${testCase.kind}${message}/>`,
    );
  }
  if (testCase.output !== undefined) {
    children.push(`      <system-out>${escapeText(testCase.output)}</system-out>`);
  }
  if (children.length === 0) return `${open}/>`;
  return [`${open}>`, ...children, '    </testcase>'].join('\n');
}
