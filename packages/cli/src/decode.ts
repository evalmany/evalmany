import type { CaseOutcome, CheckOutcome, RunStarted, Verdict } from '@trialkit/core';
import type { ReadEvent } from '@trialkit/core/node';
import { isPlainObject } from '@trialkit/core/util';
import type { CaseRecord, CheckRecord, JudgeField, RunPolicy, StoppedBy } from './types.js';

const CASE_OUTCOMES: readonly unknown[] = [
  'pass',
  'fail',
  'error',
  'skip',
  'xfail',
  'xpass',
] satisfies CaseOutcome[];

const CHECK_OUTCOMES: readonly unknown[] = [
  'pass',
  'fail',
  'error',
  'skip',
] satisfies CheckOutcome[];

export interface StartedEvent {
  type: 'RunStarted';
  runId: string;
  time: string;
  evalName: string;
  dataset: { id: string; hash: string; size: number };
  policy: RunPolicy;
  labels: Record<string, string>;
}

/** The values of `data.judge` that a score carries. A field is set only when it is a string. */
export type JudgeFields = Partial<Record<JudgeField, string>>;

/** The fields of `data.judge` that decide whether two judges compare (spec/judge-templates). */
export const JUDGE_FIELDS: readonly JudgeField[] = ['template', 'model', 'promptHash'];

export interface TrialScore {
  name: string;
  version: string;
  value: number;
  judge: JudgeFields;
}

export interface TrialEvent {
  type: 'TrialCompleted';
  runId: string;
  durationMs: number;
  usage: { input: number; output: number } | null;
  scores: TrialScore[];
}

export interface CompletedEvent {
  type: 'RunCompleted';
  runId: string;
  /** `summary.ok`. */
  ok: boolean;
  /** `summary.stoppedBy`, when the run stopped early. */
  stoppedBy?: StoppedBy;
}

/** The fields of the events that the reports use. */
export type DecodedEvent =
  | StartedEvent
  | TrialEvent
  | { type: 'CaseStarted'; runId: string; caseId: string; tags: string[] }
  | { type: 'CaseCompleted'; runId: string; record: Omit<CaseRecord, 'tags'> }
  | { type: 'CheckCompleted'; runId: string; record: CheckRecord }
  | CompletedEvent;

/** A line that is JSON, but not a valid event. */
export class InvalidEvent extends Error {}

type Json = Record<string, unknown>;

/**
 * Checks the fields that the reports use. Returns undefined for the event types that the reports
 * do not use, also for types that a later schema version adds. Throws `InvalidEvent`. The reader
 * (`readRuns`) has checked `type`, `runId` and `schemaVersion`.
 */
export function decodeEvent(event: RunStarted): StartedEvent;
export function decodeEvent(event: ReadEvent): DecodedEvent | undefined;
export function decodeEvent(event: ReadEvent): DecodedEvent | undefined {
  const { type, runId } = event;
  const json = event as unknown as Json;
  try {
    if (type === 'RunStarted') return { type, runId, ...runStarted(json) };
    if (type === 'TrialCompleted') return { type, runId, ...trialCompleted(json) };
    if (type === 'CaseStarted') return { type, runId, ...caseStarted(json) };
    if (type === 'CaseCompleted') return { type, runId, record: caseRecord(json) };
    if (type === 'CheckCompleted') return { type, runId, record: checkRecord(json) };
    if (type === 'RunCompleted') return { type, runId, ...runCompleted(json) };
    return undefined;
  } catch (error) {
    if (error instanceof InvalidEvent) throw new InvalidEvent(`${type}: ${error.message}`);
    throw error;
  }
}

function runStarted(event: Json): Omit<StartedEvent, 'type' | 'runId'> {
  const dataset = object(event.dataset, 'dataset');
  return {
    time: field(event, 'time', isTime),
    evalName: field(event, 'evalName', isString),
    dataset: {
      id: field(dataset, 'id', isString, 'dataset.id'),
      hash: field(dataset, 'hash', isString, 'dataset.hash'),
      size: field(dataset, 'size', isCount, 'dataset.size'),
    },
    policy: policy(event.policy),
    labels: labels(event.labels),
  };
}

function policy(value: unknown): RunPolicy {
  const policy = object(value, 'policy');
  return {
    attempts: field(policy, 'attempts', isPositiveCount, 'policy.attempts'),
    verdict: verdict(policy.verdict),
    earlyStop: field(policy, 'earlyStop', isBoolean, 'policy.earlyStop'),
    errorRetries: field(policy, 'errorRetries', isCount, 'policy.errorRetries'),
  };
}

function verdict(value: unknown): Verdict {
  if (value === 'all' || value === 'majority') return value;
  const verdict = object(value, 'policy.verdict');
  return { atLeast: field(verdict, 'atLeast', isPositiveCount, 'policy.verdict.atLeast') };
}

function labels(value: unknown): Record<string, string> {
  const labels = object(value, 'labels');
  for (const [name, text] of Object.entries(labels)) {
    if (typeof text !== 'string') throw new InvalidEvent(`invalid label ${JSON.stringify(name)}`);
  }
  return labels as Record<string, string>;
}

function trialCompleted(event: Json): Omit<TrialEvent, 'type' | 'runId'> {
  const scores = field(event, 'scores', isArray).map((item): TrialScore => {
    const score = object(item, 'score');
    return {
      name: field(score, 'name', isString, 'score name'),
      version: field(score, 'version', isString, 'score version'),
      value: field(score, 'value', isUnit, 'score value'),
      judge: judgeFields(score.data),
    };
  });
  return { durationMs: field(event, 'durationMs', isDuration), usage: usage(event.usage), scores };
}

/** The strings of `data.judge`. The data is free-form, so anything else is ignored. */
function judgeFields(data: unknown): JudgeFields {
  const judge = isPlainObject(data) ? data.judge : undefined;
  const fields: JudgeFields = {};
  if (!isPlainObject(judge)) return fields;
  for (const name of JUDGE_FIELDS) {
    const value = judge[name];
    if (typeof value === 'string') fields[name] = value;
  }
  return fields;
}

function usage(value: unknown): { input: number; output: number } | null {
  if (value === undefined) return null;
  const usage = object(value, 'usage');
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  if (!(isCount(input) && isCount(output))) throw new InvalidEvent('invalid usage');
  return { input, output };
}

function caseStarted(event: Json): { caseId: string; tags: string[] } {
  return {
    caseId: field(event, 'caseId', isString),
    tags: field(event, 'tags', isStringArray),
  };
}

function caseRecord(event: Json): Omit<CaseRecord, 'tags'> {
  const { reason, inputHash } = event;
  if (reason !== undefined && typeof reason !== 'string') throw new InvalidEvent('invalid reason');
  // A hash in another form from a later writer still compares by equality, so any non-empty text goes.
  if (inputHash !== undefined && (typeof inputHash !== 'string' || inputHash === '')) {
    throw new InvalidEvent('invalid inputHash');
  }
  return {
    caseId: field(event, 'caseId', isString),
    outcome: field(event, 'outcome', isCaseOutcome),
    passes: field(event, 'passes', isCount),
    failures: field(event, 'failures', isCount),
    errors: field(event, 'errors', isCount),
    ...(reason !== undefined && { reason }),
    ...(inputHash !== undefined && { inputHash }),
  };
}

function checkRecord(event: Json): CheckRecord {
  const { reason } = event;
  if (reason !== undefined && typeof reason !== 'string') throw new InvalidEvent('invalid reason');
  return {
    name: field(event, 'name', isString),
    outcome: field(event, 'outcome', isCheckOutcome),
    ...(reason !== undefined && { reason }),
  };
}

function runCompleted(event: Json): Omit<CompletedEvent, 'type' | 'runId'> {
  const summary = object(event.summary, 'summary');
  const ok = field(summary, 'ok', isBoolean, 'summary.ok');
  const { stoppedBy } = summary;
  if (stoppedBy === undefined) return { ok };
  if (!isStoppedBy(stoppedBy)) throw new InvalidEvent('invalid summary.stoppedBy');
  return { ok, stoppedBy };
}

function field<T>(
  object: Json,
  name: string,
  check: (value: unknown) => value is T,
  path = name,
): T {
  const value = object[name];
  if (!check(value)) throw new InvalidEvent(`invalid ${path}`);
  return value;
}

function object(value: unknown, path: string): Json {
  if (!isPlainObject(value)) throw new InvalidEvent(`invalid ${path}: not an object`);
  return value;
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isTime = (value: unknown): value is string =>
  isString(value) && !Number.isNaN(Date.parse(value));
const isCount = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0;
const isPositiveCount = (value: unknown): value is number =>
  Number.isInteger(value) && Number(value) >= 1;
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const isDuration = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isUnit = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= 1;
const isArray = (value: unknown): value is unknown[] => Array.isArray(value);
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isString);
const isCaseOutcome = (value: unknown): value is CaseOutcome => CASE_OUTCOMES.includes(value);
const isCheckOutcome = (value: unknown): value is CheckOutcome => CHECK_OUTCOMES.includes(value);
// Any non-empty string: a newer writer may add a reason, and the report only shows it.
const isStoppedBy = (value: unknown): value is StoppedBy =>
  typeof value === 'string' && value !== '';
