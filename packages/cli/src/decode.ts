import type { CaseOutcome, Verdict } from '@trialkit/core';
import type { CaseRecord, RunPolicy } from './types.js';

/** The event schema version that this reader understands (spec/schemas/events.schema.json). */
const SCHEMA_VERSION = 1;
const CASE_OUTCOMES: readonly unknown[] = [
  'pass',
  'fail',
  'error',
  'skip',
  'xfail',
  'xpass',
] satisfies CaseOutcome[];

export interface StartedEvent {
  type: 'RunStarted';
  runId: string;
  time: string;
  evalName: string;
  dataset: { id: string; hash: string; size: number };
  policy: RunPolicy;
  labels: Record<string, string>;
}

export interface TrialEvent {
  type: 'TrialCompleted';
  runId: string;
  durationMs: number;
  usage: { input: number; output: number } | null;
  /** `scorer` is `<name>@<version>`. */
  scores: { scorer: string; value: number }[];
}

/** The fields of the events that the report uses. */
export type DecodedEvent =
  | StartedEvent
  | TrialEvent
  | { type: 'CaseCompleted'; runId: string; record: CaseRecord }
  | { type: 'RunCompleted'; runId: string };

/** A line that is JSON, but not a valid event. */
export class InvalidEvent extends Error {}

type Json = Record<string, unknown>;

/**
 * Checks the fields that the report uses. Returns undefined for the event types that the report
 * does not use, also for types that a later schema version adds. Throws `InvalidEvent`.
 */
export function decodeEvent(value: unknown): DecodedEvent | undefined {
  const event = object(value, 'event');
  if (event.schemaVersion !== SCHEMA_VERSION) {
    throw new InvalidEvent(`schemaVersion ${JSON.stringify(event.schemaVersion)} is not supported`);
  }
  const type = field(event, 'type', isString);
  const runId = field(event, 'runId', isId);
  try {
    if (type === 'RunStarted') return { type, runId, ...runStarted(event) };
    if (type === 'TrialCompleted') return { type, runId, ...trialCompleted(event) };
    if (type === 'CaseCompleted') return { type, runId, record: caseRecord(event) };
    if (type === 'RunCompleted') return { type, runId };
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
  const scores = field(event, 'scores', isArray).map((item) => {
    const score = object(item, 'score');
    const name = field(score, 'name', isString, 'score name');
    const version = field(score, 'version', isString, 'score version');
    return { scorer: `${name}@${version}`, value: field(score, 'value', isUnit, 'score value') };
  });
  return { durationMs: field(event, 'durationMs', isDuration), usage: usage(event.usage), scores };
}

function usage(value: unknown): { input: number; output: number } | null {
  if (value === undefined) return null;
  const usage = object(value, 'usage');
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  if (!(isCount(input) && isCount(output))) throw new InvalidEvent('invalid usage');
  return { input, output };
}

function caseRecord(event: Json): CaseRecord {
  const { reason } = event;
  if (reason !== undefined && typeof reason !== 'string') throw new InvalidEvent('invalid reason');
  return {
    caseId: field(event, 'caseId', isString),
    outcome: field(event, 'outcome', isCaseOutcome),
    passes: field(event, 'passes', isCount),
    failures: field(event, 'failures', isCount),
    errors: field(event, 'errors', isCount),
    ...(reason !== undefined && { reason }),
  };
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
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidEvent(`invalid ${path}: not an object`);
  }
  return value as Json;
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isId = (value: unknown): value is string => isString(value) && value.length > 0;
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
const isCaseOutcome = (value: unknown): value is CaseOutcome => CASE_OUTCOMES.includes(value);
