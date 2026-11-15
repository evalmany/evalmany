import {
  type CaseResult,
  type EvalCase,
  type Interval,
  runEval,
  type Score,
  type Scorer,
  type Span,
  type TokenUsage,
  wilson,
} from '@trialkit/core';
import { describeValue, isPlainObject } from '@trialkit/core/util';
import { isPromptSource, type PromptSource } from './engine.js';

const DEFAULT_CONCURRENCY = 4;

/** An output that a person labeled. */
export interface LabeledOutput<I = unknown, O = unknown, E = unknown> {
  evalCase: EvalCase<I, E>;
  output: O;
  /** Recorded evidence, replayed through `ctx.span` before the judge scores. Default: none. */
  spans?: readonly Span[];
  /**
   * The human label. A boolean says whether the output passes (compared with `pass` of the
   * score). A string is a class label (compared with `data.label`, which a classifier sets).
   */
  label: boolean | string;
}

export interface CalibrateOptions {
  /** Judge calls at the same time. An integer >= 1, or Infinity. Default: 4. */
  concurrency?: number;
  /**
   * Aborts the calibration: running judge calls stop, no new call starts, and `calibrate` rejects
   * with the reason of the signal.
   */
  signal?: AbortSignal;
  /**
   * Aborts a judge call that takes longer. The case is then listed in `errors`. An integer from 1
   * to 2147483647. Default: 120000 (2 minutes).
   */
  trialTimeoutMs?: number;
}

/** A case that the judge scored: the human label and the label of the judge. */
export interface CalibrationResult {
  caseId: string;
  human: boolean | string;
  judge: boolean | string;
}

/** A case where the judge and the human gave different labels. */
export interface Disagreement extends CalibrationResult {
  /** The reason of the judge's score, when it has one. */
  reason?: string;
}

/**
 * A case where the judge gave no score. `message` is the message of the error that it threw or that
 * ended its trial (a timeout), or the reason that it gave for skipping the case.
 */
export interface CalibrationError {
  caseId: string;
  message: string;
}

/**
 * The judge that gave the verdicts, as each score records it in `data.judge`: the fields that tell
 * one configuration from another. The model that replied is not one of them, because a provider
 * may answer with a dated snapshot of the model that you asked for.
 */
export interface JudgeIdentity {
  /** `<id>@<version>` of the template, for example `faithfulness@2`. */
  template: string;
  /** The `id` of the model client. */
  model: string;
  /** `sha256:` and the hash of the system prompt, which holds the rubric and the labels. */
  promptHash: string;
  /**
   * `sha256:` and the hash of the settings: temperature, evidence rule and, for a classifier, the
   * labels with their scores and pass rules.
   */
  settingsHash: string;
  /**
   * `built-in` for the text of the template, `override` when the caller replaced it (the
   * `prompt` option of `metricJudge`). A score that records none has `built-in`.
   */
  promptSource: PromptSource;
}

export interface CalibrationReport {
  /**
   * The judge that gave the n verdicts, as its scores record it in `data.judge`. Compare it with
   * `data.judge` of the scores of an eval to check that they come from the calibrated
   * configuration. `null` when n is 0, or when the scorer records no judge. (The `judge` of a
   * result is a label, not this.)
   */
  judge: JudgeIdentity | null;
  /** The cases that the judge scored. A case in `errors` is not counted. */
  n: number;
  /** The share of the n cases where judge and human agree, from 0 to 1. `NaN` when n is 0. */
  agreement: number;
  /**
   * The 95% Wilson interval of `agreement` over the n cases, so 6 of 6 gives about 0.61 to 1. From
   * 0 to 1 when n is 0: no case was scored, so any rate is possible.
   */
  agreementInterval: Interval;
  /**
   * Cohen's kappa: how much better than chance the agreement is. 1 is full agreement, 0 is no
   * better than chance, and a negative value is worse. `NaN` when it is not defined: n is 0, or
   * judge and human used the same single label for every case.
   */
  kappa: number;
  /** `confusion[human][judge]` is the number of cases. Booleans are `"true"` and `"false"`. */
  confusion: Record<string, Record<string, number>>;
  /** Every case that the judge scored, in the order of `labeled`: `n` entries. */
  results: CalibrationResult[];
  /** The scored cases where the labels differ. */
  disagreements: Disagreement[];
  errors: CalibrationError[];
  /** The tokens that the judge calls used, including the calls that threw. */
  usage: TokenUsage & { inputTokens: number; outputTokens: number };
}

type Label = boolean | string;
/** A case that the judge scored. It is a disagreement when `human` and `judge` differ. */
type Pair = Disagreement;

/** A case that the judge scored: the labels, and the judge that its verdict score records. */
interface Scored {
  pair: Pair;
  identity: JudgeIdentity | undefined;
}

/**
 * Runs the judge on outputs that people labeled, and tells how well the two agree. It runs on
 * `runEval`, so the cases are JSON values with unique ids, as in an eval, and each judge call has
 * a trial timeout. A case where the judge throws, times out or skips is listed in `errors` and
 * left out of the agreement, also when the error is not about infrastructure: in an eval, such an
 * error is a failing score, but a judge that threw gave no verdict, and counting it as one would
 * change the agreement. A judge with no calibration result is advisory: its verdicts may differ
 * from what people decide. All verdicts must come from one judge: after the calls, `calibrate`
 * rejects with a `TypeError` when two verdicts differ in the `template`, `model`, `promptHash`,
 * `settingsHash` or `promptSource` of `data.judge`, or when only some of their scores record it.
 */
export async function calibrate<I, O, E>(
  judge: Scorer<I, O, E>,
  labeled: readonly LabeledOutput<I, O, E>[],
  { concurrency = DEFAULT_CONCURRENCY, ...options }: CalibrateOptions = {},
): Promise<CalibrationReport> {
  const outputs = new Map(labeled.map((item) => [item.evalCase.id, item] as const));
  // The cases where the judge threw. Core ends the trial in `fail` unless the error is about
  // infrastructure or a misuse, with a failing score that is not the verdict of the judge.
  const threw = new Set<string>();
  const watched: Scorer<I, O, E> = {
    name: judge.name,
    version: judge.version,
    async score(args) {
      try {
        return await judge.score(args);
      } catch (error) {
        threw.add(args.evalCase.id);
        throw error;
      }
    },
  };
  const run = await runEval(
    {
      name: 'calibration',
      dataset: { id: 'calibration', cases: labeled.map(({ evalCase }) => evalCase) },
      // The ids are unique (`runEval` checks), so each case finds its own output.
      task: (_input, ctx) => {
        const item = outputs.get(ctx.caseId) as LabeledOutput<I, O, E>;
        if (item.spans) {
          for (const span of item.spans) ctx.span(span);
        }
        return item.output;
      },
      scorers: [watched],
    },
    { concurrency, ...options },
  );
  // The cases that the abort cut short have no score. A report over the rest would mislead.
  options.signal?.throwIfAborted();
  const results = new Map(run.cases.map((result) => [result.caseId, result] as const));
  const compared = labeled.map(({ evalCase, label }) =>
    compare(evalCase.id, label, results.get(evalCase.id), threw.has(evalCase.id)),
  );
  const scored = compared.filter((result): result is Scored => 'pair' in result);
  const pairs = scored.map(({ pair }) => pair);
  return {
    judge: sharedJudge(scored),
    ...agreementStats(pairs),
    results: pairs.map(({ caseId, human, judge: label }) => ({ caseId, human, judge: label })),
    disagreements: pairs.filter((pair) => pair.human !== pair.judge),
    errors: compared.filter((result): result is CalibrationError => 'message' in result),
    usage: run.summary.usage,
  };
}

/**
 * Puts the score of the judge next to the human label, with the judge that the score records. The
 * verdict of a case is the first score of its first trial, and this is the one place that says so.
 * A case where the judge gave no score, or threw, is an error.
 */
function compare(
  caseId: string,
  human: Label,
  result: CaseResult | undefined,
  threw: boolean,
): Scored | CalibrationError {
  const trial = result?.trials[0];
  const score = trial?.scores[0];
  if (score === undefined || threw) {
    // The judge threw or timed out (the error of its trial, or the failing score of a throw that
    // is not about infrastructure), or it called `ctx.skip` (the case).
    const message =
      (threw ? score?.reason : undefined) ??
      trial?.error?.message ??
      result?.reason ??
      'the judge gave no score';
    return { caseId, message };
  }
  const judge = judgeLabel(score, human);
  if (judge === undefined) {
    return {
      caseId,
      message: `the score has no data.label, but the human label is a string: ${describeValue(human)}. Use a classifier judge for string labels`,
    };
  }
  const { reason } = score;
  return {
    pair: { caseId, human, judge, ...(reason !== undefined && { reason }) },
    identity: recordedJudge(score),
  };
}

/** The label of the judge, of the same kind as the human label. A string label needs `data.label`. */
function judgeLabel(score: Score, human: Label): Label | undefined {
  if (typeof human === 'boolean') return score.pass;
  const { data } = score;
  if (!isPlainObject(data)) return undefined;
  const { label } = data;
  return typeof label === 'string' ? label : undefined;
}

/** What a score records about its judge in `data.judge`. Undefined when it records none. */
function recordedJudge({ data }: Score): JudgeIdentity | undefined {
  if (!isPlainObject(data)) return undefined;
  const { judge: record } = data;
  if (!isPlainObject(record)) return undefined;
  const { template, model, promptHash, settingsHash, promptSource: recorded } = record;
  // A record without a source is one of a judge that has no override: `null` is not given too.
  const promptSource = recorded ?? 'built-in';
  return typeof template === 'string' &&
    typeof model === 'string' &&
    typeof promptHash === 'string' &&
    typeof settingsHash === 'string' &&
    isPromptSource(promptSource)
    ? { template, model, promptHash, settingsHash, promptSource }
    : undefined;
}

/**
 * The judge that gave all the verdicts, or null when no score records one. Throws a TypeError when
 * two verdicts come from different judges, or when only some of their scores record one: the
 * calibration of a mix of judges is the calibration of none of them. The message names the first
 * verdict that differs from the first one.
 */
function sharedJudge(verdicts: readonly Scored[]): JudgeIdentity | null {
  const [first, ...rest] = verdicts;
  if (first === undefined) return null;
  for (const other of rest) {
    const change = firstChange(first, other);
    if (change !== undefined) {
      throw new TypeError(`calibrate: the judge changed between cases: ${change}`);
    }
  }
  return first.identity ?? null;
}

const IDENTITY_KEYS = ['template', 'model', 'promptHash', 'settingsHash', 'promptSource'] as const;

/** The first difference between the judges of two verdicts, or undefined when there is none. */
function firstChange(a: Scored, b: Scored): string | undefined {
  const { identity: left } = a;
  const { identity: right } = b;
  const show = (field: string, first: string, second: string) =>
    `${field} is ${first} for case ${describeValue(a.pair.caseId)} and ${second} for case ${describeValue(b.pair.caseId)}`;
  if (left === undefined || right === undefined) {
    if (left === right) return undefined;
    return left === undefined
      ? show('data.judge', 'missing', 'recorded')
      : show('data.judge', 'recorded', 'missing');
  }
  const key = IDENTITY_KEYS.find((name) => left[name] !== right[name]);
  return key === undefined
    ? undefined
    : show(key, describeValue(left[key]), describeValue(right[key]));
}

/**
 * Agreement, its interval, Cohen's kappa and the confusion matrix. Let n be the number of cases, T
 * the number on the diagonal, and S the sum over the labels of (cases the human gave the label) x
 * (cases the judge gave it). Then agreement = T / n, and kappa = (agreement - chance) / (1 -
 * chance) with chance = S / n^2. The code multiplies both sides by n^2, so kappa = (n T - S) /
 * (n^2 - S) and the division is the only rounding. The interval is `wilson(T, n)` of core.
 */
function agreementStats(
  pairs: readonly Pair[],
): Pick<CalibrationReport, 'n' | 'agreement' | 'agreementInterval' | 'kappa' | 'confusion'> {
  const n = pairs.length;
  // One pass: each pair counts in its cell and in the totals of its row and its column.
  const cells = new Map<string, Map<string, number>>();
  const humanTotals = new Map<string, number>();
  const judgeTotals = new Map<string, number>();
  for (const { human, judge } of pairs) {
    const row = String(human);
    const column = String(judge);
    const rowCells = cells.get(row) ?? new Map<string, number>();
    rowCells.set(column, (rowCells.get(column) ?? 0) + 1);
    cells.set(row, rowCells);
    humanTotals.set(row, (humanTotals.get(row) ?? 0) + 1);
    judgeTotals.set(column, (judgeTotals.get(column) ?? 0) + 1);
  }
  const labels = [...new Set([...humanTotals.keys(), ...judgeTotals.keys()])].sort();
  const agreed = labels.reduce((total, label) => total + (cells.get(label)?.get(label) ?? 0), 0);
  const byChance = labels.reduce(
    (total, label) => total + (humanTotals.get(label) ?? 0) * (judgeTotals.get(label) ?? 0),
    0,
  );
  // `Object.fromEntries` makes an own property, so a label such as `__proto__` stays a plain key.
  const confusion = Object.fromEntries(
    labels.map((row) => [
      row,
      Object.fromEntries(labels.map((column) => [column, cells.get(row)?.get(column) ?? 0])),
    ]),
  );
  // 0 / 0 is NaN: there are no cases, or human and judge used one label for every case.
  return {
    n,
    agreement: agreed / n,
    agreementInterval: wilson(agreed, n),
    kappa: (n * agreed - byChance) / (n * n - byChance),
    confusion,
  };
}
