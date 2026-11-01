import type { EvalCase, Scorer, ScoreValue, TokenUsage, TrialContext } from '@trialkit/core';
import { isRecord } from './guards.js';
import { show } from './text.js';

const DEFAULT_CONCURRENCY = 4;

/** An output that a person labeled. */
export interface LabeledOutput<I = unknown, O = unknown, E = unknown> {
  evalCase: EvalCase<I, E>;
  output: O;
  /**
   * The human label. A boolean says whether the output passes (compared with `pass` of the
   * score). A string is a class label (compared with `data.label`, which a classifier sets).
   */
  expected: boolean | string;
}

export interface CalibrateOptions {
  /** Judge calls at the same time. An integer >= 1, or Infinity. Default: 4. */
  concurrency?: number;
}

/** A case where the judge and the human gave different labels. */
export interface Disagreement {
  caseId: string;
  human: boolean | string;
  judge: boolean | string;
  /** The reason of the judge's score, when it has one. */
  reason?: string;
}

/** A case where the judge threw. Its message is the error's message. */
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
  disagreements: Disagreement[];
  errors: CalibrationError[];
  /** The tokens that the judge calls used, including the calls that threw. */
  usage: Required<TokenUsage>;
}

type Label = boolean | string;
/** A case that the judge scored. It is a disagreement when `human` and `judge` differ. */
type Pair = Disagreement;

/**
 * Runs the judge on outputs that people labeled, and tells how well the two agree. A case where
 * the judge throws is listed in `errors` and left out of the agreement. A judge with no
 * calibration result is advisory: its verdicts may differ from what people decide.
 */
export async function calibrate<I, O, E>(
  judge: Scorer<I, O, E>,
  labeled: readonly LabeledOutput<I, O, E>[],
  { concurrency = DEFAULT_CONCURRENCY }: CalibrateOptions = {},
): Promise<CalibrationReport> {
  if (
    !(Number.isInteger(concurrency) || concurrency === Number.POSITIVE_INFINITY) ||
    concurrency < 1
  ) {
    throw new RangeError(`concurrency must be an integer >= 1 or Infinity, got ${concurrency}`);
  }
  const usage: Required<TokenUsage> = { inputTokens: 0, outputTokens: 0 };
  const signal = new AbortController().signal;
  const results = await mapConcurrent(labeled, concurrency, (item) =>
    judgeOne(judge, item, calibrationContext(item.evalCase.id, signal, usage)),
  );
  const pairs = results.filter((result): result is Pair => 'judge' in result);
  const errors = results.filter((result): result is CalibrationError => 'message' in result);
  return {
    ...agreementStats(pairs),
    disagreements: pairs.filter((pair) => pair.human !== pair.judge),
    errors,
    usage,
  };
}

async function judgeOne<I, O, E>(
  judge: Scorer<I, O, E>,
  { evalCase, output, expected }: LabeledOutput<I, O, E>,
  ctx: TrialContext,
): Promise<Pair | CalibrationError> {
  try {
    const score = await judge.score({ evalCase, output, ctx });
    const { reason } = score;
    return {
      caseId: evalCase.id,
      human: expected,
      judge: judgeLabel(score, expected),
      ...(reason !== undefined && { reason }),
    };
  } catch (error) {
    return { caseId: evalCase.id, message: error instanceof Error ? error.message : String(error) };
  }
}

/** The judge's label, of the same kind as the human label. */
function judgeLabel(score: ScoreValue, human: Label): Label {
  if (typeof human === 'boolean') return score.pass;
  const label = isRecord(score.data) ? score.data.label : undefined;
  if (typeof label !== 'string') {
    throw new TypeError(
      `the score has no data.label, but the human label is a string: ${show(human)}. Use a classifier judge for string labels`,
    );
  }
  return label;
}

/** The context of a trial that no runner starts: it never aborts and only collects usage. */
function calibrationContext(
  caseId: string,
  signal: AbortSignal,
  usage: Required<TokenUsage>,
): TrialContext {
  return {
    caseId,
    attempt: 1,
    signal,
    attach() {
      // A calibration keeps no attachments.
    },
    metric() {
      // A calibration keeps no metrics.
    },
    addUsage({ inputTokens = 0, outputTokens = 0 }) {
      if (!(Number.isFinite(inputTokens + outputTokens) && inputTokens >= 0 && outputTokens >= 0)) {
        throw new RangeError(
          `addUsage: token counts must be finite and >= 0, got ${inputTokens}, ${outputTokens}`,
        );
      }
      usage.inputTokens += Math.round(inputTokens);
      usage.outputTokens += Math.round(outputTokens);
    },
    skip(reason) {
      throw new Error(`a calibration cannot skip a case: ${reason}`);
    },
  };
}

/** Runs `work` on every item, `limit` at a time. The results keep the order of the items. */
async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  // The workers share one iterator: each `next()` call hands out one item.
  const queue = items.entries();
  const worker = async () => {
    for (const [index, item] of queue) results[index] = await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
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
  const human = pairs.map((pair) => String(pair.human));
  const judge = pairs.map((pair) => String(pair.judge));
  const labels = [...new Set([...human, ...judge])].sort();
  const agreed = human.filter((label, i) => label === judge[i]).length;
  const byChance = labels.reduce(
    (total, label) =>
      total + human.filter((h) => h === label).length * judge.filter((j) => j === label).length,
    0,
  );
  const confusion = Object.fromEntries(
    labels.map((row) => [
      row,
      Object.fromEntries(
        labels.map((column) => [
          column,
          human.filter((label, i) => label === row && judge[i] === column).length,
        ]),
      ),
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
