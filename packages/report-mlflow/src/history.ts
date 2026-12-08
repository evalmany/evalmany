import type {
  CaseCompleted,
  CaseStarted,
  CheckCompleted,
  RunStarted,
  TokenUsage,
  TrialCompleted,
  TrialStarted,
} from '@trialkit/core';
import { parseTime } from '@trialkit/core/internal';
import type { ReadEvent } from '@trialkit/core/node';
import { describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';

type Timing = Pick<RunStarted, 'runId' | 'time'>;
export type HistoryStart = Omit<RunStarted, 'schemaVersion' | 'dataset' | 'config'> & {
  dataset: Pick<RunStarted['dataset'], 'id' | 'hash'>;
};
export type HistoryTrial = Pick<
  TrialCompleted,
  'type' | 'caseId' | 'trial' | 'outcome' | 'scores' | 'error' | 'traceId'
> &
  Timing;
export type HistoryCase = Pick<
  CaseCompleted,
  'type' | 'caseId' | 'outcome' | 'passes' | 'failures' | 'errors'
> &
  Timing;
export type HistoryCaseStart = Pick<CaseStarted, 'type' | 'caseId' | 'tags'> & Timing;
export type HistoryEnd = Timing & {
  type: 'RunCompleted';
  openCaseIds?: readonly string[];
  summary: {
    cases: Record<string, number>;
    checks: Record<string, number>;
    ok: boolean;
    stoppedBy?: string | undefined;
    usage?: Partial<Record<keyof TokenUsage, number | null | undefined>> | null | undefined;
  };
};
export type HistoryEvent =
  | HistoryStart
  | HistoryCaseStart
  | HistoryTrial
  | HistoryCase
  | HistoryEnd;
type CheckedEvent =
  | HistoryEvent
  | Pick<TrialStarted, 'type' | 'caseId' | 'trial'>
  | Pick<CheckCompleted, 'type' | 'name' | 'outcome'>;

export const CASE_OUTCOMES = ['pass', 'fail', 'error', 'skip', 'xfail', 'xpass'];
export const CHECK_OUTCOMES = ['pass', 'fail', 'error', 'skip'];

type TrialCounts = Record<TrialCompleted['outcome'], number> & { completed?: Set<number> };
const CASE_COUNTS = [
  ['passes', 'pass'],
  ['failures', 'fail'],
  ['errors', 'error'],
] as const;

/** Preflights the whole run and returns only the event shapes used by ingestion. */
export function decodeHistory(events: readonly ReadEvent[]): HistoryEvent[] | string {
  const cases = new Map<string, string>();
  const checks = new Map<string, string>();
  const started = new Set<string>();
  const trials = new Map<string, TrialCounts>();
  const accepted: HistoryEvent[] = [];
  try {
    for (const raw of events) {
      const event = checkEvent(raw);
      if (event === undefined) continue;
      switch (event.type) {
        case 'RunStarted':
          accepted.push(event);
          break;
        case 'CaseStarted':
          if (!cases.has(event.caseId)) started.add(event.caseId);
          accepted.push(event);
          break;
        case 'TrialStarted':
        case 'TrialCompleted':
          recordTrial(trials, event, cases.has(event.caseId));
          if (event.type === 'TrialCompleted') accepted.push(event);
          break;
        case 'CaseCompleted':
          completion(cases, event.caseId, event.outcome, event.type);
          reconcileCase(event, started.has(event.caseId), trials.get(event.caseId));
          trials.delete(event.caseId);
          started.delete(event.caseId);
          accepted.push(event);
          break;
        case 'CheckCompleted':
          completion(checks, event.name, event.outcome, event.type);
          break;
        case 'RunCompleted':
          reconcile('cases', event.summary.cases, cases, CASE_OUTCOMES);
          reconcile('checks', event.summary.checks, checks, CHECK_OUTCOMES);
          reconcileTrials(trials, started, event.openCaseIds);
          accepted.push(event);
          break;
      }
    }
  } catch (error) {
    return errorMessage(error);
  }
  return accepted;
}

function reconcileTrials(
  trials: Map<string, TrialCounts>,
  started: Set<string>,
  openCaseIds: readonly string[] | undefined,
): void {
  const path = 'RunCompleted.openCaseIds';
  if (openCaseIds !== undefined) {
    for (const id of openCaseIds) {
      if (!started.delete(id)) invalid(path, id, 'a distinct open CaseStarted id');
      trials.delete(id);
    }
    for (const id of started)
      throw new Error(`${path} is missing ${describeValue(id)}; restore an intact history`);
  }
  for (const [caseId, counts] of trials) {
    if (counts.completed?.size)
      throw new Error(
        `RunCompleted: missing CaseCompleted for ${describeValue(caseId)} with observed TrialCompleted events; restore an intact history`,
      );
  }
}

function recordTrial(
  trials: Map<string, TrialCounts>,
  event: Pick<TrialStarted, 'type' | 'caseId' | 'trial'> | HistoryTrial,
  caseClosed: boolean,
): void {
  if (caseClosed)
    throw new Error(
      `${event.type} after CaseCompleted for ${describeValue(event.caseId)}; restore an intact history`,
    );
  let counts = trials.get(event.caseId);
  if (counts === undefined) {
    counts = { pass: 0, fail: 0, error: 0 };
    trials.set(event.caseId, counts);
  }
  if (event.type === 'TrialStarted') return;
  const completed = counts.completed ?? new Set<number>();
  if (completed.has(event.trial))
    throw new Error(
      `duplicate TrialCompleted trial ${event.trial} for ${describeValue(event.caseId)}; restore an intact history`,
    );
  completed.add(event.trial);
  counts.completed = completed;
  counts[event.outcome]++;
}

function reconcileCase(
  event: HistoryCase,
  started: boolean,
  counts: TrialCounts | undefined,
): void {
  if (!started && (event.outcome !== 'skip' || counts !== undefined))
    throw new Error(
      `CaseCompleted for ${describeValue(event.caseId)} has no CaseStarted; restore an intact history`,
    );
  for (const [field, outcome] of CASE_COUNTS) {
    const observed = counts?.[outcome] ?? 0;
    if (event[field] !== observed)
      throw new Error(
        `CaseCompleted.${field} for ${describeValue(event.caseId)} is ${event[field]}, but observed ${observed} ${outcome} TrialCompleted events; restore an intact history`,
      );
  }
  if ((event.outcome === 'pass' || event.outcome === 'fail') && event.passes + event.failures === 0)
    throw new Error(
      `CaseCompleted for ${describeValue(event.caseId)} has no counted TrialCompleted verdict; restore an intact history`,
    );
}

function completion(seen: Map<string, string>, id: string, outcome: string, type: string): void {
  if (seen.has(id))
    throw new Error(`duplicate ${type} for ${describeValue(id)}; restore an intact history`);
  seen.set(id, outcome);
}

function reconcile(
  kind: string,
  summary: Record<string, number>,
  seen: Map<string, string>,
  outcomes: string[],
): void {
  const counts = new Map<string, number>();
  for (const outcome of seen.values()) counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  for (const outcome of outcomes) {
    const expected = summary[outcome] ?? 0;
    const actual = counts.get(outcome) ?? 0;
    if (expected !== actual)
      throw new Error(
        `RunCompleted: summary.${kind}.${outcome} is ${expected}, but observed ${actual} distinct completions; restore an intact history`,
      );
  }
}

function invalid(path: string, value: unknown, expected: string): never {
  throw new Error(
    `${path} must be ${expected}, got ${describeValue(value)}; restore an intact history`,
  );
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) invalid(path, value, 'an object');
  return value;
}

function text(value: unknown, path: string): void {
  if (typeof value !== 'string') invalid(path, value, 'a string');
}

function eventTime(value: unknown, path: string): void {
  if (typeof value !== 'string' || parseTime(value) === undefined)
    invalid(path, value, 'an RFC 3339 time with Z or an offset, as 2026-11-01T10:00:00Z');
}

function number(value: unknown, path: string, integer = false): void {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    (integer && !Number.isInteger(value))
  )
    invalid(path, value, integer ? 'a nonnegative integer' : 'a nonnegative finite number');
}

function flag(value: unknown, path: string): void {
  if (typeof value !== 'boolean') invalid(path, value, 'a boolean');
}

function texts(value: unknown, path: string): void {
  if (!Array.isArray(value)) invalid(path, value, 'an array of strings');
  for (const item of value) text(item, path);
}

function checkOutcome(value: unknown, path: string, allowed: string[]): void {
  if (typeof value !== 'string' || !allowed.includes(value))
    invalid(path, value, allowed.join(' | '));
}

function checkEvent(event: ReadEvent): CheckedEvent | undefined {
  const { type: path, time, caseId, tags, outcome, name, trial } = event;
  eventTime(time, `${path}.time`);
  switch (path) {
    case 'RunStarted':
      checkStart(event);
      return event as ReadEvent & HistoryStart;
    case 'CaseStarted':
      text(caseId, `${path}.caseId`);
      texts(tags, `${path}.tags`);
      return event as ReadEvent & HistoryCaseStart;
    case 'TrialCompleted':
      checkTrial(event);
      return event as ReadEvent & HistoryTrial;
    case 'CaseCompleted':
      text(caseId, `${path}.caseId`);
      checkOutcome(outcome, `${path}.outcome`, CASE_OUTCOMES);
      for (const key of ['passes', 'failures', 'errors'] as const)
        number(event[key], `${path}.${key}`, true);
      return event as ReadEvent & HistoryCase;
    case 'CheckCompleted':
      text(name, `${path}.name`);
      checkOutcome(outcome, `${path}.outcome`, CHECK_OUTCOMES);
      return event as ReadEvent & Pick<CheckCompleted, 'type' | 'name' | 'outcome'>;
    case 'RunCompleted':
      checkSummary(event['summary']);
      if (event['openCaseIds'] !== undefined) texts(event['openCaseIds'], `${path}.openCaseIds`);
      return event as ReadEvent & HistoryEnd;
    case 'TrialStarted':
      text(caseId, `${path}.caseId`);
      number(trial, `${path}.trial`, true);
      return event as ReadEvent & Pick<TrialStarted, 'type' | 'caseId' | 'trial'>;
    default:
      return undefined;
  }
}

function checkStart(event: ReadEvent): void {
  const path = 'RunStarted';
  text(event['evalName'], `${path}.evalName`);
  const dataset = object(event['dataset'], `${path}.dataset`);
  for (const key of ['id', 'hash']) text(dataset[key], `${path}.dataset.${key}`);
  const library = object(event['library'], `${path}.library`);
  for (const key of ['name', 'version']) text(library[key], `${path}.library.${key}`);
  const policy = object(event['policy'], `${path}.policy`);
  for (const key of ['trials', 'errorRetries']) number(policy[key], `${path}.policy.${key}`, true);
  flag(policy['earlyStop'], `${path}.policy.earlyStop`);
  if (isPlainObject(policy['verdict']))
    number(policy['verdict']['atLeast'], `${path}.policy.verdict.atLeast`, true);
  else checkOutcome(policy['verdict'], `${path}.policy.verdict`, ['all', 'majority']);
  for (const [key, value] of Object.entries(object(event['labels'], `${path}.labels`)))
    text(value, `${path}.labels.${key}`);
  if (event['configHash'] !== undefined) text(event['configHash'], `${path}.configHash`);
}

function checkTrial(event: ReadEvent): void {
  const path = 'TrialCompleted';
  const { caseId, trial, outcome, scores, traceId } = event;
  text(caseId, `${path}.caseId`);
  number(trial, `${path}.trial`, true);
  checkOutcome(outcome, `${path}.outcome`, ['pass', 'fail', 'error']);
  if (!Array.isArray(scores)) invalid(`${path}.scores`, scores, 'an array');
  for (const value of scores) {
    const score = object(value, `${path}.scores`);
    for (const key of ['name', 'version']) text(score[key], `${path}.scores.${key}`);
    number(score['value'], `${path}.scores.value`);
    flag(score['pass'], `${path}.scores.pass`);
    if (score['reason'] !== undefined) text(score['reason'], `${path}.scores.reason`);
  }
  if (traceId !== undefined) text(traceId, `${path}.traceId`);
  for (let error = event['error']; error !== undefined; ) {
    const info = object(error, `${path}.error`);
    for (const key of ['name', 'message']) text(info[key], `${path}.error.${key}`);
    if (info['stack'] !== undefined) text(info['stack'], `${path}.error.stack`);
    error = info['cause'];
  }
}

function checkSummary(raw: unknown): void {
  const path = 'RunCompleted.summary';
  const summary = object(raw, path);
  flag(summary['ok'], `${path}.ok`);
  for (const [kind, outcomes] of [
    ['cases', CASE_OUTCOMES],
    ['checks', CHECK_OUTCOMES],
  ] as const) {
    for (const [key, value] of Object.entries(object(summary[kind], `${path}.${kind}`))) {
      checkOutcome(key, `${path}.${kind}.${key}`, outcomes);
      number(value, `${path}.${kind}.${key}`, true);
    }
  }
  if (summary['stoppedBy'] !== undefined) text(summary['stoppedBy'], `${path}.stoppedBy`);
  const reported = summary['usage'];
  if (reported === undefined || reported === null) return;
  const usage = object(reported, `${path}.usage`);
  for (const key of [
    'inputTokens',
    'outputTokens',
    'cachedInputTokens',
    'reasoningTokens',
    'cost',
  ]) {
    const value = usage[key];
    if (value !== undefined && value !== null)
      number(value, `${path}.usage.${key}`, key !== 'cost');
  }
}
