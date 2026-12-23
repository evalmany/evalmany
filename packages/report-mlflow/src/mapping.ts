import { type ErrorInfo, type Score, wilson } from '@trialkit/core';
import { addPassRateCase, requireTime } from '@trialkit/core/internal';
import { isPlainObject, sha256Hex } from '@trialkit/core/util';
import type { Entry, Metric } from './client.js';
import {
  CASE_OUTCOMES,
  CHECK_OUTCOMES,
  type HistoryEnd,
  type HistoryStart,
  type HistoryTrial,
} from './history.js';

type RateCounts = Parameters<typeof addPassRateCase>[0];
type RatedCase = Parameters<typeof addPassRateCase>[1];

function emptyRates(): RateCounts {
  return { cases: { passes: 0, n: 0 }, trials: { passes: 0, n: 0 } };
}

/** Counts each completed case once in the run and once per distinct original tag. */
export class RateTally {
  readonly total = emptyRates();
  readonly groups = new Map<string, RateCounts>();

  add(result: RatedCase, tags?: readonly string[]): void {
    addPassRateCase(this.total, result);
    if (tags === undefined || tags.length === 0) return;
    const seen = tags.length > 1 ? new Set<string>() : undefined;
    for (const tag of tags) {
      if (seen?.has(tag)) continue;
      seen?.add(tag);
      let group = this.groups.get(tag);
      if (group === undefined) {
        group = emptyRates();
        this.groups.set(tag, group);
      }
      addPassRateCase(group, result);
    }
  }
}

/** The fields of `data.judge` that become params of the run. */
export type Judge = Partial<Record<'model' | 'template' | 'promptHash', string>>;

/** One assessment, ready to send to its trace. */
export interface PendingAssessment {
  traceId: string;
  body: { assessment: Record<string, unknown> };
}

/** The run that an assessment belongs to. */
export interface AssessmentRun {
  mlflowRunId: string;
  /** Who made the assessment of an error: the library that ran the eval, as `<name>@<version>`. */
  source: string;
}

/** The name of the assessment of a trial that ended in `error`: no scorer made it. */
const ERROR_ASSESSMENT = 'trialkit_error';
/** The longest stack trace of an assessment error: https://github.com/mlflow/mlflow/blob/master/mlflow/protos/assessments.proto */
const MAX_STACK = 1000;
/** The metadata key with which MLflow links an assessment to the run that made it. */
const SOURCE_RUN = 'mlflow.assessment.sourceRunId';

/**
 * MLflow accepts ASCII letters, digits, `_`, `-`, `.` and spaces in the key of a metric, a param and
 * a tag. It also accepts `/` and `:`, but a server on Windows rejects `:`, and `/` can make a key
 * that stands for another path. Any other character becomes `_`, one for each code point. The set
 * is fixed text, so a key never depends on the Unicode version of the runtime.
 */
export function safeKey(text: string): string {
  return text.replace(/[^A-Za-z0-9_ .-]/gu, '_');
}

/** MLflow refuses a key of more than 250 characters: `MAX_ENTITY_KEY_LENGTH` in `mlflow/utils/validation.py`. */
const MAX_KEY = 250;
/** The room that a name has in a key: 250 characters, less the fixed text around the name. */
const LABEL_ROOM = MAX_KEY - 'trialkit.label.'.length;
const JUDGE_ROOM = MAX_KEY - 'judge..promptHash'.length;
const TAG_ROOM = MAX_KEY - 'tag..trials.pass_rate.high'.length;
const DIMENSION_HASH_SUFFIX = /_h[0-9a-f]{64}$/;

/** The 32-bit FNV-1a hash of the text as 8 hex digits. It tells names apart; it is no secret. */
function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * The longest start of the text that has at most `units` UTF-16 code units. It never cuts a pair
 * of surrogates in two: the pair stays whole or goes. This is `_cut` of the Python package. A cut
 * pair is a lone surrogate, which is no valid UTF-8 text.
 */
function cutUnits(text: string, units: number): string {
  const last = text.charCodeAt(units - 1);
  const next = text.charCodeAt(units);
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return text.slice(0, splitsPair ? units - 1 : units);
}

/** Keep the legacy shortening and collision handling for unchanged case tags. */
function keySegment(safe: string, room: number, taken: Set<string>): string {
  let segment = safe;
  if (safe.length > room || taken.has(safe)) {
    const hash = `_${shortHash(safe)}`;
    segment = `${safe.slice(0, Math.max(0, room - hash.length))}${hash}`;
    // Only a clash of two 32-bit hashes gets here: a counter settles it.
    for (let n = 2; taken.has(segment); n++) {
      const counter = `${hash}_${n}`;
      segment = `${safe.slice(0, Math.max(0, room - counter.length))}${counter}`;
    }
  }
  taken.add(segment);
  return segment;
}

/** The common key rule, with legacy shortening for already-safe case tags. */
function dimensionSegment(
  name: string,
  room: number,
  legacyTagKeys?: Set<string>,
): string | Promise<string> {
  const safe = safeKey(name);
  if (safe === name && !DIMENSION_HASH_SUFFIX.test(safe)) {
    if (legacyTagKeys !== undefined) return keySegment(safe, room, legacyTagKeys);
    if (safe.length <= room) return safe;
  }
  const prefix = safe.slice(0, room - 66);
  return sha256Hex(JSON.stringify(name)).then((hash) => `${prefix}_h${hash}`);
}

export async function runTags({
  evalName,
  runId,
  dataset,
  labels,
  configHash,
  policy,
}: HistoryStart): Promise<Entry[]> {
  const tags: Entry[] = [
    { key: 'trialkit.eval', value: evalName },
    { key: 'trialkit.run_id', value: runId },
    { key: 'trialkit.dataset.hash', value: dataset.hash },
    ...(configHash === undefined ? [] : [{ key: 'trialkit.config_hash', value: configHash }]),
  ];
  for (const [name, value] of Object.entries(labels)) {
    const segment = dimensionSegment(name, LABEL_ROOM);
    tags.push({
      key: `trialkit.label.${typeof segment === 'string' ? segment : await segment}`,
      value,
    });
  }
  if (policy.earlyStop && policy.trials > 1) {
    tags.push(
      { key: 'trialkit.trials.sampling', value: 'adaptive' },
      {
        key: 'trialkit.trials.interval',
        value: 'inappropriate for adaptive sampling; descriptive observed-trial fraction only',
      },
    );
  }
  return tags;
}

export function runParams({ dataset, policy, library }: HistoryStart): Entry[] {
  const { verdict } = policy;
  return [
    { key: 'dataset.id', value: dataset.id },
    { key: 'policy.trials', value: String(policy.trials) },
    {
      key: 'policy.verdict',
      value: typeof verdict === 'string' ? verdict : `atLeast:${verdict.atLeast}`,
    },
    { key: 'policy.earlyStop', value: String(policy.earlyStop) },
    { key: 'policy.errorRetries', value: String(policy.errorRetries) },
    { key: 'library.name', value: library.name },
    { key: 'library.version', value: library.version },
  ];
}

/** The tags that the end of the run sets. `stopped_by` is there only when the run stopped early. */
export function completionTags({ summary }: HistoryEnd): Entry[] {
  return [
    { key: 'trialkit.ok', value: String(summary.ok) },
    ...(summary.stoppedBy === undefined
      ? []
      : [{ key: 'trialkit.stopped_by', value: summary.stoppedBy }]),
  ];
}

/** The `data.judge` fields of a score, or undefined when `data.judge` is not an object. */
export function judgeOf({ data }: Score): Judge | undefined {
  if (!isPlainObject(data)) return undefined;
  const { judge } = data;
  if (!isPlainObject(judge)) return undefined;
  const { model, template, promptHash } = judge;
  return {
    ...(typeof model === 'string' && { model }),
    ...(typeof template === 'string' && { template }),
    ...(typeof promptHash === 'string' && { promptHash }),
  };
}

/** One param per judge field, so that runs with another template, prompt or judge model show it. */
export async function judgeParams(judges: ReadonlyMap<string, Judge>): Promise<Entry[]> {
  const params: Entry[] = [];
  for (const [name, judge] of judges) {
    const pending = dimensionSegment(name, JUDGE_ROOM);
    const segment = typeof pending === 'string' ? pending : await pending;
    for (const [field, value] of Object.entries(judge))
      params.push({ key: `judge.${segment}.${field}`, value });
  }
  return params;
}

/**
 * The metrics of a run:
 *
 * - `cases.<outcome>` and `checks.<outcome>`: the counts of the run summary.
 * - `tokens.input` and `tokens.output`.
 * - `cases.pass_rate` and `trials.pass_rate`, each with its 95% Wilson bounds (`.low` and
 *   `.high`). They count the cases that ended in `pass` or `fail`, as `rate()` of
 *   `@trialkit/core` does, and the trials of those cases.
 * - The same rate metrics for each case tag, under `tag.<tag>.`.
 *
 * A rate over no case, or over no trial, is left out.
 */
export async function runMetrics(
  tally: RateTally,
  { summary, time }: HistoryEnd,
): Promise<Metric[]> {
  const timestamp = requireTime(time);
  // The event schema leaves `usage` and its two counts optional, so another writer may omit them.
  const usage = summary.usage ?? {};
  const values: [string, number | null | undefined][] = [
    ...counts('cases', summary.cases, CASE_OUTCOMES),
    ...counts('checks', summary.checks, CHECK_OUTCOMES),
    ['tokens.input', usage.inputTokens],
    ['tokens.output', usage.outputTokens],
    ['tokens.cached', usage.cachedInputTokens],
    ['tokens.reasoning', usage.reasoningTokens],
    ['cost', usage.cost],
    ...rates('', tally.total),
  ];
  const taken = new Set<string>();
  for (const [tag, group] of [...tally.groups].sort(([a], [b]) => byCodeUnits(a, b))) {
    const pending = dimensionSegment(tag, TAG_ROOM, taken);
    const segment = typeof pending === 'string' ? pending : await pending;
    values.push(...rates(`tag.${segment}.`, group));
  }
  return values.flatMap(([key, value]) =>
    typeof value === 'number' && Number.isFinite(value) ? [{ key, value, timestamp, step: 0 }] : [],
  );
}

function counts(
  prefix: string,
  record: Record<string, number>,
  allowed: readonly string[],
): [string, number][] {
  const values: [string, number][] = [];
  for (const [outcome, count] of Object.entries(record)) {
    if (allowed.includes(outcome)) values.push([`${prefix}.${outcome}`, count]);
  }
  return values;
}

/** The pass rate of the cases and the pass rate of their trials, each with its bounds. */
function rates(prefix: string, { cases: byCase, trials }: RateCounts): [string, number][] {
  return [
    ...rate(`${prefix}cases`, byCase.passes, byCase.n),
    ...rate(`${prefix}trials`, trials.passes, trials.n),
  ];
}

function rate(name: string, passes: number, n: number): [string, number][] {
  if (n === 0) return [];
  const { low, high } = wilson(passes, n);
  return [
    [`${name}.pass_rate`, passes / n],
    [`${name}.pass_rate.low`, low],
    [`${name}.pass_rate.high`, high],
  ];
}

/** The order of `sort` without a comparator: by UTF-16 code units. */
function byCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

const ASSESSMENT_TIME_PART = /[tz]|(\.[0-9]{9})[0-9]+/g;

/** Protobuf needs uppercase separators and accepts at most nanosecond precision. */
function assessmentTimePart(part: string, nanos?: string): string {
  return nanos ?? part.toUpperCase();
}

/**
 * The assessments of a trial that has a trace: one feedback for each score, or, for a trial that
 * ended in `error`, one feedback that holds the error and no value.
 */
export function assessmentsOf(
  trial: HistoryTrial,
  traceId: string,
  { mlflowRunId, source }: AssessmentRun,
): PendingAssessment[] {
  const metadata = {
    [SOURCE_RUN]: mlflowRunId,
    'trialkit.run_id': trial.runId,
    'trialkit.case_id': trial.caseId,
    'trialkit.trial': String(trial.trial),
  };
  const time = trial.time.replace(ASSESSMENT_TIME_PART, assessmentTimePart);
  const common = { trace_id: traceId, create_time: time, last_update_time: time };

  if (trial.outcome === 'error') {
    const assessment = {
      assessment_name: ERROR_ASSESSMENT,
      ...common,
      source: { source_type: 'CODE', source_id: source },
      feedback: { value: null, error: assessmentError(trial.error) },
      metadata,
    };
    return [{ traceId, body: { assessment } }];
  }
  return trial.scores.map((score) => {
    const assessment = {
      assessment_name: score.name,
      ...common,
      source: {
        source_type: judgeOf(score) === undefined ? 'CODE' : 'LLM_JUDGE',
        source_id: `${score.name}@${score.version}`,
      },
      feedback: { value: score.value },
      ...(score.reason !== undefined && { rationale: score.reason }),
      metadata: { ...metadata, 'trialkit.pass': String(score.pass) },
    };
    return { traceId, body: { assessment } };
  });
}

function assessmentError(error: ErrorInfo | undefined): Record<string, string> {
  if (error === undefined) {
    return { error_code: 'Error', error_message: 'the trial ended in error' };
  }
  return {
    error_code: error.name,
    error_message: error.message,
    ...(error.stack !== undefined && { stack_trace: cutUnits(error.stack, MAX_STACK) }),
  };
}
