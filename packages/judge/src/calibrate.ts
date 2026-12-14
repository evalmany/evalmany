import {
  type CaseResult,
  type EvalCase,
  type Interval,
  runEval,
  type Score,
  type Scorer,
  type ScoreValue,
  type Span,
  type TokenUsage,
  wilson,
} from '@trialkit/core';
import { optionNames, rejectUnknownKeys, snapshotPlainEvent } from '@trialkit/core/internal';
import { describeValue, isPlainObject, misuseError } from '@trialkit/core/util';
import { isPromptSource, type PromptSource } from './engine.js';
import { type LabelFile, readLabelFile } from './label-file.js';
import { dataProperty, SnapshotProblem, snapshotSpans } from './snapshot.js';

const DEFAULT_CONCURRENCY = 4;
/** The most calls for each output. See `CalibrateOptions.repeats` for why. */
const MAX_REPEATS = 20;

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
  concurrency?: number | undefined;
  /**
   * Aborts the calibration: running judge calls stop, no new call starts, and `calibrate` rejects
   * with the reason of the signal.
   */
  signal?: AbortSignal | undefined;
  /**
   * Aborts a judge call that takes longer. The case is then listed in `errors`. An integer from 1
   * to 2147483647. Default: 120000 (2 minutes).
   */
  trialTimeoutMs?: number | undefined;
  /**
   * How many times the judge scores each output. An integer from 1 to 20. Default: 1. With more
   * than 1, the report has a `stability` block. The outputs stay fixed, so the spread is the
   * judge's. `agreement`, `kappa`, `confusion`, `results` and `disagreements` use the first call
   * only. The calls cost tokens: n outputs make n x `repeats` calls. 20 is the cap because the
   * interval of `stability` narrows with the number of outputs, not with the repeats, so a
   * larger count only multiplies the cost, and a mistyped one must not spend it.
   */
  repeats?: number | undefined;
}

const OPTIONS = optionNames<CalibrateOptions>({
  concurrency: true,
  signal: true,
  trialTimeoutMs: true,
  repeats: true,
});

/** A case that the judge scored: the human label and the label of the judge. */
export interface CalibrationResult {
  caseId: string;
  human: boolean | string;
  judgeLabel: boolean | string;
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

/** A case whose judge calls gave more than one label: the labels in call order. */
export interface UnstableCase {
  caseId: string;
  human: boolean | string;
  judgeLabels: (boolean | string)[];
}

/**
 * A case where a call after the first gave no verdict: it threw, timed out, skipped or gave an
 * unusable score. `call` is its number, from 2. The calls before it gave verdicts.
 */
export interface StabilityError extends CalibrationError {
  call: number;
}

/** How much the judge repeats itself on the same outputs. See `CalibrationReport.stability`. */
export interface Stability {
  /** The calls for each output: the `repeats` option. */
  repeats: number;
  /** The cases where every one of the `repeats` calls gave a verdict. */
  n: number;
  /** Of those, the cases where every call gave the same label. */
  stable: number;
  /** `stable / n`, from 0 to 1. `NaN` when n is 0. */
  rate: number;
  /**
   * The 95% Wilson interval of `rate` over the n cases, the statistic of `agreementInterval`. From
   * 0 to 1 when n is 0. Gate on `interval.low`.
   */
  interval: Interval;
  /** The n - stable cases that flipped, in the order of `labeled`. */
  unstable: UnstableCase[];
  /** The cases where a later call gave no verdict, in the order of `labeled`. */
  errors: StabilityError[];
}

/**
 * The judge that gave the verdicts, as each score records it in `data.judge`. Text-model identities
 * use the requested client id, not the returned model snapshot: a provider may return a dated
 * snapshot. Decision identities also compare `replyModel` and `questionsHash`.
 */
export interface JudgeIdentity {
  /** `<id>@<version>` of the template, for example `faithfulness@1`. */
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
  /** For decision judges, the reply model and hash of the normalized questions. */
  replyModel?: string;
  questionsHash?: string;
}

export interface CalibrationReport {
  /**
   * The judge that gave the n verdicts, as its scores record it in `data.judge`. Compare it with
   * `data.judge` of the scores of an eval to check that they come from the calibrated
   * configuration. `null` when n is 0, or when the scorer records no judge.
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
  /**
   * The 95% interval of `kappa`: `agreementInterval` mapped through kappa = (agreement - chance) /
   * (1 - chance), with the chance agreement of the labels that judge and human gave, and cut at -1.
   * It takes the share of each label as fixed, so it leaves out their own spread; in simulations it
   * covered the true kappa 92% to 99% of the time from 12 cases. A judge that passes every output
   * has kappa 0 and an interval around 0, so gate on `kappaInterval.low` next to the agreement.
   * From -1 to 1 when `kappa` is not defined.
   */
  kappaInterval: Interval;
  /** `confusion[human][judge]` is the number of cases. Booleans are `"true"` and `"false"`. */
  confusion: Record<string, Record<string, number>>;
  /** Every case that the judge scored, in the order of `labeled`: `n` entries. */
  results: CalibrationResult[];
  /** The scored cases where the labels differ. */
  disagreements: Disagreement[];
  /**
   * The scored cases, in the order of `labeled`, whose first score has `data.orderConsistent`
   * `false`: the two orders of a pairwise judge disagreed, so its `tie` records a disagreement, not
   * equal responses. Position bias or a judge whose replies vary can cause it. Empty for a judge
   * that records no `orderConsistent`.
   */
  orderFlips: string[];
  /** Unfound quotes on first scores. Only present for a match classifier with a verdict. */
  unfoundQuotes?: number;
  errors: CalibrationError[];
  /** The tokens that the judge calls used, including the calls that threw. */
  usage: TokenUsage & { inputTokens: number; outputTokens: number };
  /**
   * How stable the verdicts are: present only when `repeats` is above 1. A case needs a verdict
   * for every call to count in `n`. The cases where a later call gave none are in
   * `stability.errors`; `errors` above lists the cases whose first call gave none.
   */
  stability?: Stability;
}

type Label = boolean | string;
/** A case that the judge scored. It is a disagreement when `human` and `judge` differ. */
type Pair = Disagreement;

/** The result of one judge call: a verdict, or why the call gave none. */
type Call = { score: Score; label: Label } | { message: string };

/** One verdict of the judge: its label, and the judge that its score records. */
interface Verdict {
  label: Label;
  identity: JudgeIdentity | undefined;
}

/**
 * A case whose first call gave a verdict. `calls` holds the verdicts of the calls in order, the
 * first one included, up to the first call that gave none. That call is `missing`.
 */
interface Scored {
  pair: Pair;
  calls: readonly [Verdict, ...Verdict[]];
  missing: StabilityError | undefined;
  /** The first score has `data.orderConsistent` `false`. */
  flipped: boolean;
  unfoundQuotes: number | undefined;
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
 * `settingsHash`, `promptSource`, `replyModel` or `questionsHash` of `data.judge`, or when only some
 * of their scores record it.
 *
 * With `repeats` above 1 the judge scores each output that many times, and the report has a
 * `stability` block. Everything else in the report comes from the first call, so the `agreement`
 * interval does not count the same output twice. The identity check and `usage` cover every call.
 * A call that gives no verdict ends the calls for its case: the judge is not called again for it.
 * Rejects with a `RangeError` before any call when `repeats` is not an integer from 1 to 20.
 */
export async function calibrate<I, O, E>(
  judge: Scorer<I, O, E>,
  labeled: readonly LabeledOutput<I, O, E>[] | LabelFile,
  options: CalibrateOptions = {},
): Promise<CalibrationReport> {
  rejectUnknownKeys('calibrate', options, OPTIONS);
  const { concurrency = DEFAULT_CONCURRENCY, repeats = 1, signal, trialTimeoutMs } = options;
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > MAX_REPEATS) {
    throw new RangeError(
      `repeats must be an integer from 1 to ${MAX_REPEATS}, got ${describeValue(repeats)}`,
    );
  }
  const fromFile = 'jsonl' in labeled;
  const items = fromFile ? (readLabelFile(labeled) as LabeledOutput<I, O, E>[]) : labeled;
  for (const { evalCase, label } of items) {
    if (typeof label !== 'boolean' && typeof label !== 'string')
      throw new TypeError(
        `calibrate: case ${describeValue(evalCase.id)} label ${describeValue(label)} must be a boolean or string; pass a human verdict or class label`,
      );
  }
  const outputs = new Map(items.map((item) => [item.evalCase.id, item] as const));
  // The trial where the judge threw, by case. Core ends that trial in `fail` unless the error is
  // about infrastructure or a misuse, with a failing score that is not the verdict of the judge.
  const threwAt = new Map<string, number>();
  // The cases where a call gave no verdict. A later call would cost tokens for a case that is
  // already an error, so the trial skips it before it calls the judge.
  const halted = new Set<string>();
  const watched: Scorer<I, O, E> = {
    name: judge.name,
    version: judge.version,
    async score(args) {
      const { evalCase, ctx } = args;
      if (halted.has(evalCase.id)) ctx.skip('an earlier call of the judge gave no verdict');
      try {
        const returned = await judge.score(args);
        const score = readOnce(returned);
        const { label } = outputs.get(evalCase.id) as LabeledOutput<I, O, E>;
        if (score === undefined || judgeLabel(score, label) === undefined) {
          halted.add(evalCase.id);
        }
        return score ?? returned;
      } catch (error) {
        threwAt.set(evalCase.id, ctx.trial);
        halted.add(evalCase.id);
        throw error;
      }
    },
  };
  // `O` stays generic here, so core cannot check that the judge takes every output; the judge
  // and the outputs come from the same labeled items, so the run takes the output as `unknown`.
  const run = await runEval<I, unknown, E>(
    {
      name: 'calibration',
      dataset: { id: 'calibration', cases: items.map(({ evalCase }) => evalCase) },
      // The ids are unique (`runEval` checks), so each case finds its own output.
      task: (_input, ctx) => {
        const item = outputs.get(ctx.caseId) as LabeledOutput<I, O, E>;
        try {
          const spans = dataProperty(item, 'spans', 'labeled', true) as LabeledOutput['spans'];
          if (spans != null) {
            for (const span of snapshotSpans(spans, 'calibrate')) ctx.span(span);
          }
        } catch (error) {
          if (!(error instanceof SnapshotProblem)) throw error;
          throw misuseError(`calibrate: ${error.message}`);
        }
        return fromFile ? snapshotPlainEvent(item.output) : item.output;
      },
      scorers: [watched],
      // Every call runs: an early stop would end the repeats of a case whose verdict is decided.
      // An error ends the calls of its case (`errorRetries` is 0).
      trials: repeats,
      earlyStop: false,
    },
    { concurrency, signal, trialTimeoutMs },
  );
  // The cases that the abort cut short have no score. A report over the rest would mislead.
  signal?.throwIfAborted();
  const results = new Map(run.cases.map((result) => [result.caseId, result] as const));
  const compared = items.map(({ evalCase, label }) =>
    compare(evalCase.id, label, results.get(evalCase.id), threwAt.get(evalCase.id), repeats),
  );
  const scored = compared.filter((result): result is Scored => 'pair' in result);
  const pairs = scored.map(({ pair }) => pair);
  let quoteCount: number | undefined;
  for (const { unfoundQuotes: count } of scored) {
    if (count !== undefined) quoteCount = (quoteCount ?? 0) + count;
  }
  return {
    judge: sharedJudge(scored),
    ...agreementStats(pairs),
    results: pairs.map(({ caseId, human, judgeLabel: label }) => ({
      caseId,
      human,
      judgeLabel: label,
    })),
    disagreements: pairs.filter((pair) => pair.human !== pair.judgeLabel),
    orderFlips: scored.filter(({ flipped }) => flipped).map(({ pair }) => pair.caseId),
    ...(quoteCount !== undefined && { unfoundQuotes: quoteCount }),
    errors: compared.filter((result): result is CalibrationError => 'message' in result),
    usage: run.summary.usage,
    ...(repeats > 1 && { stability: stabilityOf(scored, repeats) }),
  };
}

/**
 * Puts the scores of the judge next to the human label, with the judge that each score records.
 * The verdict of a case is the first score of its first trial, and this is the one place that says
 * so. A case where the first call gave no score, or threw, is an error. A later call that gave
 * none ends the verdicts of the case, and is its `missing` call.
 */
function compare(
  caseId: string,
  human: Label,
  result: CaseResult | undefined,
  threwAt: number | undefined,
  repeats: number,
): Scored | CalibrationError {
  const first = callOf(human, result, 1, threwAt);
  if ('message' in first) return { caseId, message: first.message };
  const calls: [Verdict, ...Verdict[]] = [verdictOf(first)];
  let missing: StabilityError | undefined;
  for (let call = 2; call <= repeats && missing === undefined; call += 1) {
    const next = callOf(human, result, call, threwAt);
    if ('message' in next) missing = { caseId, message: next.message, call };
    else calls.push(verdictOf(next));
  }
  const { reason } = first.score;
  return {
    pair: { caseId, human, judgeLabel: first.label, ...(reason !== undefined && { reason }) },
    calls,
    missing,
    flipped: orderFlipped(first.score),
    unfoundQuotes: unfoundQuotes(first.score, calls[0].identity),
  };
}

/** The verdict of one call (the trial with that number), or why it gave none. */
function callOf(
  human: Label,
  result: CaseResult | undefined,
  call: number,
  threwAt: number | undefined,
): Call {
  const trial = result?.trials[call - 1];
  const score = trial?.scores[0];
  if (score === undefined || threwAt === call) {
    // The judge threw or timed out (the error of its trial, or the failing score of a throw that
    // is not about infrastructure), or it called `ctx.skip` (the case).
    const message =
      (threwAt === call ? score?.reason : undefined) ??
      trial?.error?.message ??
      result?.reason ??
      'the judge gave no score';
    return { message };
  }
  const label = judgeLabel(score, human);
  if (label === undefined) {
    return {
      message: `the score has no data.label, but the human label is a string: ${describeValue(human)}. Use a classifier judge for string labels`,
    };
  }
  return { score, label };
}

function verdictOf({ score, label }: { score: Score; label: Label }): Verdict {
  return { label, identity: recordedJudge(score) };
}

/** Whether the score says that the two orders of a pairwise judge disagreed. */
function orderFlipped({ data }: Score): boolean {
  if (!isPlainObject(data)) return false;
  const { orderConsistent } = data;
  return orderConsistent === false;
}

function unfoundQuotes({ data }: Score, judge: JudgeIdentity | undefined): number | undefined {
  if (judge?.template !== 'classifier-match@1' && judge?.template !== 'classifier-matches@1')
    return undefined;
  if (!(isPlainObject(data) && Array.isArray(data['matches']))) return undefined;
  let count = 0;
  for (const match of data['matches']) {
    if (isPlainObject(match) && match['found'] === false) count++;
  }
  return count;
}

/**
 * How stable the judge is: of the cases where every call gave a verdict, the share where every
 * call gave the label of the first. The statistic of `agreementInterval`: `wilson` of core.
 */
function stabilityOf(scored: readonly Scored[], repeats: number): Stability {
  const complete = scored.filter(({ missing }) => missing === undefined);
  const unstable = complete
    .filter(({ calls }) => calls.some(({ label }) => label !== calls[0].label))
    .map(({ pair, calls }) => ({
      caseId: pair.caseId,
      human: pair.human,
      judgeLabels: calls.map(({ label }) => label),
    }));
  const n = complete.length;
  const stable = n - unstable.length;
  return {
    repeats,
    n,
    stable,
    rate: stable / n,
    interval: wilson(stable, n),
    unstable,
    errors: scored.flatMap(({ missing }) => missing ?? []),
  };
}

/** The label of the judge, of the same kind as the human label. A string label needs `data.label`. */
function judgeLabel(score: ScoreValue, human: Label): Label | undefined {
  if (typeof human === 'boolean') return score.pass;
  const { data } = score;
  if (!isPlainObject(data)) return undefined;
  const { label } = data;
  return typeof label === 'string' ? label : undefined;
}

/**
 * A returned score as a plain object, with `value`, `pass`, `reason` and `data` each read once, so
 * that a getter cannot give core and the verdict two different answers. Core reads the fields of
 * any object, a class instance too, and records a plain score with those fields and `data` as
 * given. A value that is not an object goes on as it is, for core to refuse (its trial ends in
 * `error`, and nothing follows it), and counts as no label.
 */
function readOnce(result: unknown): ScoreValue | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const { value, pass, reason, data } = result as Record<string, unknown>;
  return { value, pass, reason, data } as ScoreValue;
}

/** What a score records about its judge in `data.judge`. Undefined when it records none. */
function recordedJudge({ data }: Score): JudgeIdentity | undefined {
  if (!isPlainObject(data)) return undefined;
  const { judge: record } = data;
  if (!isPlainObject(record)) return undefined;
  const {
    template,
    model,
    promptHash,
    settingsHash,
    promptSource: recorded,
    questionsHash,
    replyModel,
  } = record;
  // Older records have the built-in source. Decision records also identify the reply model.
  const promptSource = recorded ?? 'built-in';
  if (
    typeof template !== 'string' ||
    typeof model !== 'string' ||
    typeof promptHash !== 'string' ||
    typeof settingsHash !== 'string' ||
    !isPromptSource(promptSource)
  )
    return undefined;
  if (questionsHash !== undefined) {
    if (typeof questionsHash !== 'string' || typeof replyModel !== 'string') return undefined;
    return { template, model, promptHash, settingsHash, promptSource, questionsHash, replyModel };
  }
  return { template, model, promptHash, settingsHash, promptSource };
}

/**
 * The judge that gave all the verdicts, or null when no score records one. Throws a TypeError when
 * two verdicts come from different judges, or when only some of their scores record one: the
 * calibration of a mix of judges is the calibration of none of them. The verdicts run in the order
 * of `labeled`, and the calls of a case in call order. The message names the first verdict that
 * differs from the first one.
 */
function sharedJudge(scored: readonly Scored[]): JudgeIdentity | null {
  let first: Located | undefined;
  for (const { pair, calls } of scored) {
    for (const [index, verdict] of calls.entries()) {
      const other = { caseId: pair.caseId, call: index + 1, ...verdict };
      if (first === undefined) {
        first = other;
        continue;
      }
      const change = firstChange(first, other);
      if (change !== undefined) {
        const between = other.call === 1 ? 'cases' : 'calls';
        throw new TypeError(`calibrate: the judge changed between ${between}: ${change}`);
      }
    }
  }
  return first?.identity ?? null;
}

const IDENTITY_KEYS = [
  'template',
  'model',
  'promptHash',
  'settingsHash',
  'promptSource',
  'questionsHash',
  'replyModel',
] as const;

/** A verdict with the case and the call that gave it. */
type Located = Verdict & { caseId: string; call: number };

/** The first difference between the judges of two verdicts, or undefined when there is none. */
function firstChange(a: Located, b: Located): string | undefined {
  const { identity: left } = a;
  const { identity: right } = b;
  // A first call is named by its case, a later call also by its number.
  const where = ({ caseId, call }: Located) =>
    `case ${describeValue(caseId)}${call > 1 ? ` call ${call}` : ''}`;
  const show = (field: string, first: string, second: string) =>
    `${field} is ${first} for ${where(a)} and ${second} for ${where(b)}`;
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
 * Agreement, its interval, Cohen's kappa, its interval and the confusion matrix. Let n be the number
 * of cases, T the number on the diagonal, and S the sum over the labels of (cases the human gave the
 * label) x (cases the judge gave it). Then agreement = T / n, and kappa = (agreement - chance) / (1 -
 * chance) with chance = S / n^2. The code multiplies both sides by n^2, so kappa = (n T - S) /
 * (n^2 - S) and the division is the only rounding. The interval of the agreement is `wilson(T, n)`
 * of core, and each end of it goes through the same map, (n^2 x end - S) / (n^2 - S), cut at -1.
 */
function agreementStats(
  pairs: readonly Pair[],
): Pick<
  CalibrationReport,
  'n' | 'agreement' | 'agreementInterval' | 'kappa' | 'kappaInterval' | 'confusion'
> {
  const n = pairs.length;
  // One pass: each pair counts in its cell and in the totals of its row and its column.
  const cells = new Map<string, Map<string, number>>();
  const humanTotals = new Map<string, number>();
  const judgeTotals = new Map<string, number>();
  const mixed =
    pairs.some(({ human }) => typeof human === 'boolean') &&
    pairs.some(({ human }) => typeof human === 'string');
  for (const { human, judgeLabel: label } of pairs) {
    const row = mixed ? `${typeof human}:${String(human)}` : String(human);
    const column = mixed ? `${typeof label}:${String(label)}` : String(label);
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
  const kappa = (n * agreed - byChance) / (n * n - byChance);
  const agreementInterval = wilson(agreed, n);
  const scale = (end: number) => (n * n * end - byChance) / (n * n - byChance);
  return {
    n,
    agreement: agreed / n,
    agreementInterval,
    kappa,
    kappaInterval: Number.isNaN(kappa)
      ? { low: -1, high: 1 }
      : { low: Math.max(-1, scale(agreementInterval.low)), high: scale(agreementInterval.high) },
    confusion,
  };
}
