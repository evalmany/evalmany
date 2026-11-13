import {
  type CaseResult,
  type EvalCase,
  runEval,
  type Score,
  type Scorer,
  type Span,
  type TokenUsage,
} from '@trialkit/core';
import { describeValue, isPlainObject } from '@trialkit/core/util';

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

export interface CalibrationReport {
  /** The cases that the judge scored. A case in `errors` is not counted. */
  n: number;
  /** The share of the n cases where judge and human agree, from 0 to 1. `NaN` when n is 0. */
  agreement: number;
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

/**
 * Runs the judge on outputs that people labeled, and tells how well the two agree. It runs on
 * `runEval`, so the cases are JSON values with unique ids, as in an eval, and each judge call has
 * a trial timeout. A case where the judge throws, times out or skips is listed in `errors` and
 * left out of the agreement, also when the error is not about infrastructure: in an eval, such an
 * error is a failing score, but a judge that threw gave no verdict, and counting it as one would
 * change the agreement. A judge with no calibration result is advisory: its verdicts may differ
 * from what people decide.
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
  const pairs = compared.filter((result): result is Pair => 'judge' in result);
  return {
    ...agreementStats(pairs),
    results: pairs.map(({ caseId, human, judge: label }) => ({ caseId, human, judge: label })),
    disagreements: pairs.filter((pair) => pair.human !== pair.judge),
    errors: compared.filter((result): result is CalibrationError => 'message' in result),
    usage: run.summary.usage,
  };
}

/**
 * Puts the score of the judge next to the human label. A case where the judge gave no score, or
 * threw, is an error.
 */
function compare(
  caseId: string,
  human: Label,
  result: CaseResult | undefined,
  threw: boolean,
): Pair | CalibrationError {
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
  return { caseId, human, judge, ...(reason !== undefined && { reason }) };
}

/** The label of the judge, of the same kind as the human label. A string label needs `data.label`. */
function judgeLabel(score: Score, human: Label): Label | undefined {
  if (typeof human === 'boolean') return score.pass;
  const { data } = score;
  if (!isPlainObject(data)) return undefined;
  const { label } = data;
  return typeof label === 'string' ? label : undefined;
}

/**
 * Agreement, Cohen's kappa and the confusion matrix. Let n be the number of cases, T the number
 * on the diagonal, and S the sum over the labels of (cases the human gave the label) x (cases the
 * judge gave it). Then agreement = T / n, and kappa = (agreement - chance) / (1 - chance) with
 * chance = S / n^2. The code multiplies both sides by n^2, so kappa = (n T - S) / (n^2 - S) and
 * the division is the only rounding.
 */
function agreementStats(
  pairs: readonly Pair[],
): Pick<CalibrationReport, 'n' | 'agreement' | 'kappa' | 'confusion'> {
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
    kappa: (n * agreed - byChance) / (n * n - byChance),
    confusion,
  };
}
