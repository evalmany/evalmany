import type { CaseOutcome, CheckOutcome, TrialOutcome, Verdict } from '@evalmany/core';
import type { ReadEvent } from '@evalmany/core/node';
import { canonicalJson, errorMessage, isPlainObject } from '@evalmany/core/util';
import { addCounts, safeCount, UnsafeCount } from '../model/counts.js';
import { isEventTime } from '../util.js';
import { validateRecordedSample } from './sample.js';
import {
  type CaseRecord,
  type CheckRecord,
  type HistoryRun,
  JUDGE_FIELDS,
  type JudgeFields,
  type RecordedError,
  type RunPolicy,
  type StoppedBy,
  type TrialScore,
} from './types.js';

/** Each case outcome once, in report order. Core adding an outcome makes this a type error. */
const CASE_OUTCOME_SET: Record<CaseOutcome, true> = {
  pass: true,
  fail: true,
  error: true,
  skip: true,
  xfail: true,
  xpass: true,
};

/** The case outcomes, in the order that the reports count them. */
export const CASE_OUTCOMES = Object.keys(CASE_OUTCOME_SET) as CaseOutcome[];

const CHECK_OUTCOMES: readonly unknown[] = [
  'pass',
  'fail',
  'error',
  'skip',
] satisfies CheckOutcome[];

const TRIAL_OUTCOMES: readonly unknown[] = ['pass', 'fail', 'error'] satisfies TrialOutcome[];

export interface StartedEvent {
  type: 'RunStarted';
  runId: string;
  time: string;
  evalName: string;
  dataset: { id: string; hash: string; size: number };
  sample?: NonNullable<HistoryRun['sample']>;
  policy: RunPolicy;
  labels: Record<string, string>;
  /** `config`, when the run has one. */
  config?: Record<string, unknown>;
  /** `configHash`, when the run has one. */
  configHash?: string;
}

export interface TrialEvent {
  type: 'TrialCompleted';
  runId: string;
  caseId: string;
  trial: number;
  outcome: TrialOutcome;
  durationMs: number;
  usage: DecodedUsage | null;
  scorerUsage?: DecodedUsage | null;
  metrics?: Record<string, number>;
  scores: TrialScore[];
  /** `<name>: <message>` of `error`, when the trial has one. */
  error?: string;
  errorDetail?: RecordedError;
}

interface DecodedUsage {
  input: number;
  output: number;
  cached?: number;
  reasoning?: number;
  cost?: number;
}

export interface CompletedEvent {
  type: 'RunCompleted';
  runId: string;
  /** `summary.ok`. */
  ok: boolean;
  summaryCases?: unknown;
  summaryChecks?: unknown;
  usage?: DecodedUsage | null;
  scorerUsage?: DecodedUsage | null;
  /** `summary.stoppedBy`, when the run stopped early. */
  stoppedBy?: StoppedBy;
  errorClass?: NonNullable<RecordedError['errorClass']>;
}

/** What a `run` attachment records: the input of a task call and, when it returned, its output. */
interface RunCall {
  caseId: string;
  trial: number;
  input: unknown;
  output?: unknown;
}

/** The fields of the events that the reports use. */
export type DecodedEvent =
  | StartedEvent
  | TrialEvent
  | { type: 'CaseStarted'; runId: string; caseId: string; tags: string[] }
  | { type: 'CaseCompleted'; runId: string; record: Omit<CaseRecord, 'tags'> & { tags?: string[] } }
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
export function decodeEvent(event: ReadEvent & { type: 'RunStarted' }): StartedEvent;
export function decodeEvent(event: ReadEvent): DecodedEvent | undefined;
export function decodeEvent(json: ReadEvent): DecodedEvent | undefined {
  const { type, runId } = json;
  const sample = type === 'RunStarted' ? sampleOf(json) : undefined;
  try {
    if (Object.hasOwn(json, 'time')) field(json, 'time', isEventTime);
    if (type === 'RunStarted')
      return { type, runId, ...runStarted(json), ...(sample && { sample }) };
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

/**
 * The call that a `run` attachment records, or undefined when the event is not a valid one. The
 * reader does not check the fields of an `AttachmentAdded` event, and a report shows less rather than
 * fail.
 */
export function decodeRunAttachment(event: {
  type: 'AttachmentAdded';
  caseId?: unknown;
  trial?: unknown;
  value?: unknown;
}): RunCall | undefined {
  const { caseId, trial, value } = event;
  if (!(isString(caseId) && isPositiveCount(trial) && isPlainObject(value))) return undefined;
  if (!Object.hasOwn(value, 'input')) return undefined;
  const { input, output } = value;
  return {
    caseId,
    trial,
    input,
    ...(Object.hasOwn(value, 'output') && { output }),
  };
}

function runStarted(event: Json): Omit<StartedEvent, 'type' | 'runId' | 'sample'> {
  const {
    dataset: datasetValue,
    config: configValue,
    policy: policyValue,
    labels: labelsValue,
  } = event;
  const dataset = object(datasetValue, 'dataset');
  const config = optionalConfig(configValue);
  const configHash = optionalHash(event, 'configHash');
  const size = field(dataset, 'size', safeCount, 'dataset.size');
  return {
    time: field(event, 'time', isEventTime),
    evalName: field(event, 'evalName', isString),
    dataset: {
      id: field(dataset, 'id', isString, 'dataset.id'),
      hash: field(dataset, 'hash', isString, 'dataset.hash'),
      size,
    },
    policy: policy(policyValue),
    labels: labels(labelsValue),
    ...(config !== undefined && { config }),
    ...(configHash !== undefined && { configHash }),
  };
}

function sampleOf({ sample, dataset, runId }: ReadEvent): StartedEvent['sample'] {
  if (sample === undefined) return;
  validateRecordedSample(sample, isPlainObject(dataset) ? dataset['size'] : undefined, runId);
  const { cases, seed, ids, total } = sample;
  return { cases, seed, total, ids };
}

function policy(value: unknown): RunPolicy {
  const fields = object(value, 'policy');
  const { verdict: verdictValue } = fields;
  return {
    trials: field(fields, 'trials', isPositiveCount, 'policy.trials'),
    verdict: verdict(verdictValue),
    earlyStop: field(fields, 'earlyStop', isBoolean, 'policy.earlyStop'),
    errorRetries: field(fields, 'errorRetries', safeCount, 'policy.errorRetries'),
  };
}

function verdict(value: unknown): Verdict {
  if (value === 'all' || value === 'majority') return value;
  const fields = object(value, 'policy.verdict');
  return { atLeast: field(fields, 'atLeast', isPositiveCount, 'policy.verdict.atLeast') };
}

function labels(value: unknown): Record<string, string> {
  const fields = object(value, 'labels');
  for (const [name, text] of Object.entries(fields)) {
    if (typeof text !== 'string') throw new InvalidEvent(`invalid label ${JSON.stringify(name)}`);
  }
  return fields as Record<string, string>;
}

/**
 * The `config` of a run, when it has one: a JSON object that follows the rules of canonical JSON, as
 * the writer checks them. So the reports can compare and show each value of it.
 */
function optionalConfig(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  const config = object(value, 'config');
  try {
    canonicalJson(config);
  } catch (error) {
    throw new InvalidEvent(`invalid config: ${errorMessage(error)}`);
  }
  return config;
}

function trialCompleted(event: Json): Omit<TrialEvent, 'type' | 'runId'> {
  const { error: errorValue, usage: usageValue, usageBy, metrics } = event;
  const error = trialError(errorValue);
  const errorDetail = jsonErrorDetail(event);
  const by = usageBy === undefined ? undefined : object(usageBy, 'usageBy');
  const { scorers } = by ?? {};
  const recordedMetrics = metrics === undefined ? {} : object(metrics, 'metrics');
  if (
    Object.values(recordedMetrics).some(
      (value) => typeof value !== 'number' || !Number.isFinite(value),
    )
  )
    throw new InvalidEvent('invalid metrics');
  return {
    caseId: field(event, 'caseId', isString),
    trial: field(event, 'trial', isPositiveCount),
    outcome: field(event, 'outcome', isTrialOutcome),
    durationMs: field(event, 'durationMs', isDuration),
    usage: usage(usageValue),
    ...(by !== undefined && { scorerUsage: usage(scorers) }),
    ...(metrics !== undefined && { metrics: recordedMetrics as Record<string, number> }),
    scores: field(event, 'scores', isArray).map(trialScore),
    ...(error !== undefined && { error }),
    ...(errorDetail !== undefined && { errorDetail }),
  };
}

function trialScore(item: unknown): TrialScore {
  const score = object(item, 'score');
  const reason = optionalText(score, 'reason', 'score reason');
  const { data } = score;
  const name = field(score, 'name', isString, 'score name');
  const version = field(score, 'version', isString, 'score version');
  const judge = judgeFields(data);
  const preference =
    version.startsWith('preference@') || judge.template?.startsWith('preference@') === true;
  const fields = preference && isPlainObject(data) ? data : undefined;
  const { label, orderConsistent } = fields ?? {};
  return {
    name,
    version,
    value: field(score, 'value', isUnit, 'score value'),
    pass: field(score, 'pass', isBoolean, 'score pass'),
    ...(reason !== undefined && { reason }),
    judge,
    ...(typeof label === 'string' && { label }),
    ...(typeof orderConsistent === 'boolean' && { orderConsistent }),
  };
}

/** `<name>: <message>` of the `error` of a trial, as core words the reason of a case. */
function trialError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const error = object(value, 'error');
  const name = field(error, 'name', isString, 'error.name');
  return `${name}: ${field(error, 'message', isString, 'error.message')}`;
}

function jsonErrorDetail(event: Json): RecordedError | undefined {
  const errorClass = recordedErrorClass(event);
  const { outcome, error } = event;
  if (outcome !== 'error') return undefined;
  return {
    ...(errorClass !== undefined && { errorClass }),
    ...(isPlainObject(error) &&
      typeof error['message'] === 'string' && { message: error['message'] }),
  };
}

function recordedErrorClass(event: Json): RecordedError['errorClass'] {
  const value = event['errorClass'];
  if (value === undefined) return undefined;
  if (value === 'infrastructure' || value === 'misuse') return value;
  throw new InvalidEvent('invalid errorClass');
}

/**
 * The strings of `data.judge`. The data is free-form, so anything else is ignored. A record that has
 * a template and no prompt source is one from before the field: its prompt is built-in.
 */
function judgeFields(data: unknown): JudgeFields {
  const fields: JudgeFields = {};
  if (!isPlainObject(data)) return fields;
  const { judge } = data;
  if (!isPlainObject(judge)) return fields;
  for (const name of JUDGE_FIELDS) {
    const value = judge[name];
    if (typeof value === 'string') fields[name] = value;
  }
  if (fields.template !== undefined) fields.promptSource ??= 'built-in';
  return fields;
}

function usage(value: unknown): DecodedUsage | null {
  if (value === undefined) return null;
  const { inputTokens, outputTokens, cachedInputTokens, reasoningTokens, cost } = object(
    value,
    'usage',
  );
  const input = inputTokens ?? 0;
  const output = outputTokens ?? 0;
  if (
    !(safeCount(input) && safeCount(output)) ||
    (cachedInputTokens !== undefined && !safeCount(cachedInputTokens)) ||
    (reasoningTokens !== undefined && !safeCount(reasoningTokens)) ||
    (cost !== undefined && !isDuration(cost))
  )
    throw new InvalidEvent('invalid usage');
  return {
    input,
    output,
    ...(cachedInputTokens !== undefined && { cached: cachedInputTokens as number }),
    ...(reasoningTokens !== undefined && { reasoning: reasoningTokens as number }),
    ...(cost !== undefined && { cost: cost as number }),
  };
}

function caseStarted(event: Json): { caseId: string; tags: string[] } {
  return {
    caseId: field(event, 'caseId', isString),
    tags: field(event, 'tags', isStringArray),
  };
}

function caseRecord(event: Json): Omit<CaseRecord, 'tags'> & { tags?: string[] } {
  const reason = optionalText(event, 'reason');
  const inputHash = optionalHash(event, 'inputHash');
  const test = testTarget(event['test']);
  const tags = event['tags'] === undefined ? undefined : field(event, 'tags', isStringArray);
  const record = {
    caseId: field(event, 'caseId', isString),
    outcome: field(event, 'outcome', isCaseOutcome),
    passes: field(event, 'passes', safeCount),
    failures: field(event, 'failures', safeCount),
    errors: field(event, 'errors', safeCount),
    ...(reason !== undefined && { reason }),
    ...(inputHash !== undefined && { inputHash }),
    ...(test !== undefined && { test }),
    ...(tags !== undefined && { tags }),
  };
  checkCaseTotal(record);
  return record;
}

function testTarget(value: unknown): CaseRecord['test'] {
  if (!isPlainObject(value)) return undefined;
  const { runner, file, name, ancestors, exact, selectorMatches } = value;
  if (runner !== 'vitest' && runner !== 'jest' && runner !== 'node-test' && runner !== 'pytest')
    return undefined;
  if (typeof file !== 'string' || !file || typeof name !== 'string' || !name) return undefined;
  return {
    runner,
    file,
    name,
    ...(isStringArray(ancestors) && { ancestors }),
    ...(typeof exact === 'boolean' && { exact }),
    ...(isPositiveCount(selectorMatches) && { selectorMatches }),
  };
}

/** The reports add the counts of a case, so the sum must be exact as well. */
function checkCaseTotal({
  passes,
  failures,
  errors,
}: Pick<CaseRecord, 'passes' | 'failures' | 'errors'>): void {
  try {
    addCounts('case counts', passes, failures, errors);
  } catch (error) {
    if (error instanceof UnsafeCount) throw new InvalidEvent('invalid counts');
    throw error;
  }
}

function checkRecord(event: Json): CheckRecord {
  const reason = optionalText(event, 'reason');
  const errorClass = recordedErrorClass(event);
  return {
    name: field(event, 'name', isString),
    outcome: field(event, 'outcome', isCheckOutcome),
    ...(reason !== undefined && { reason }),
    ...(errorClass !== undefined && { errorClass }),
  };
}

/** The text of a field that may be absent. A value that is not a string is not valid. */
function optionalText(json: Json, name: string, path = name): string | undefined {
  const value = json[name];
  if (value !== undefined && typeof value !== 'string') throw new InvalidEvent(`invalid ${path}`);
  return value;
}

/**
 * The text of a hash field that may be absent. A hash in another form from a later writer still
 * compares by equality, so any non-empty text goes.
 */
function optionalHash(json: Json, name: string): string | undefined {
  const value = json[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value === '') throw new InvalidEvent(`invalid ${name}`);
  return value;
}

function runCompleted(event: Json): Omit<CompletedEvent, 'type' | 'runId'> {
  const { summary: summaryValue } = event;
  const summary = object(summaryValue, 'summary');
  const ok = field(summary, 'ok', isBoolean, 'summary.ok');
  const { cases, checks, stoppedBy, usage: summaryUsage, usageBy } = summary;
  if (stoppedBy !== undefined && !isStoppedBy(stoppedBy))
    throw new InvalidEvent('invalid summary.stoppedBy');
  const runError = summary['error'];
  const errorClass = runError === undefined ? undefined : decodeRunError(runError);
  const by = usageBy === undefined ? undefined : object(usageBy, 'summary.usageBy');
  const { scorers } = by ?? {};
  return {
    ok,
    ...(cases !== undefined && { summaryCases: cases }),
    ...(checks !== undefined && { summaryChecks: checks }),
    ...(stoppedBy !== undefined && { stoppedBy: stoppedBy as StoppedBy }),
    ...(errorClass !== undefined && { errorClass }),
    ...(summaryUsage !== undefined && { usage: usage(summaryUsage) }),
    ...(by !== undefined && { scorerUsage: usage(scorers) }),
  };
}

function decodeRunError(value: unknown): NonNullable<RecordedError['errorClass']> {
  const error = object(value, 'summary.error');
  const errorClass = recordedErrorClass(error);
  if (errorClass === undefined || typeof error['message'] !== 'string')
    throw new InvalidEvent('invalid summary.error');
  return errorClass;
}

function field<T>(json: Json, name: string, check: (value: unknown) => value is T, path = name): T {
  const value = json[name];
  if (!check(value)) throw new InvalidEvent(`invalid ${path}`);
  return value;
}

function object(value: unknown, path: string): Json {
  if (!isPlainObject(value)) throw new InvalidEvent(`invalid ${path}: not an object`);
  return value;
}

const isString = (value: unknown): value is string => typeof value === 'string';
export const isPositiveCount = (value: unknown): value is number => safeCount(value) && value >= 1;
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const isDuration = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isUnit = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= 1;
const isArray = (value: unknown): value is unknown[] => Array.isArray(value);
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isString);
const isCaseOutcome = (value: unknown): value is CaseOutcome =>
  isString(value) && Object.hasOwn(CASE_OUTCOME_SET, value);
const isCheckOutcome = (value: unknown): value is CheckOutcome => CHECK_OUTCOMES.includes(value);
const isTrialOutcome = (value: unknown): value is TrialOutcome => TRIAL_OUTCOMES.includes(value);
// Any non-empty string: a newer writer may add a reason, and the report only shows it.
const isStoppedBy = (value: unknown): value is StoppedBy =>
  typeof value === 'string' && value !== '';
