import type {
  DecisionAnswer,
  DecisionClient,
  DecisionQuestion,
  EvalCase,
  JsonValue,
  ScoreArgs,
  Scorer,
  Span,
} from '@evalmany/core';
import { configText, rejectUnknownKeys } from '@evalmany/core/internal';
import {
  canonicalJson,
  describeValue,
  isPlainObject,
  misuseError,
  sha256Hex,
} from '@evalmany/core/util';
import { askDecisions, confidenceOf, decisionClientOf, probability } from './decision-run.js';
import { checkWellFormed } from './options.js';

/**
 * A question and its local scoring rule. `weight` is positive and finite; default: 1.
 * Score `levels` run from worst to best. Choice `options` map labels to credits in [0, 1];
 * `null` excludes a label from scoring. See `spec/decisions.md` for the full policy.
 */
export type DecisionJudgeQuestion =
  | { kind: 'yesNo'; text: string; weight?: number | undefined }
  | { kind: 'score'; text: string; levels: readonly string[]; weight?: number | undefined }
  | {
      kind: 'choice';
      text: string;
      options: Readonly<Record<string, number | null>>;
      weight?: number | undefined;
    };

export interface DecisionJudgeOptions<I = unknown, O = unknown, E = unknown> {
  /** The app-owned decision client that answers the questions. */
  decisions: DecisionClient;
  /** Nonempty questions with local weights and scoring rules; weights are not sent to the client. */
  questions: readonly DecisionJudgeQuestion[];
  /** Scorer name. Default: `decision`. */
  name?: string | undefined;
  /** Scorer version. Default: `1`. Change it when the state picker changes. */
  version?: string | undefined;
  /** Select JSON state. Default: `{ input, output }`; expected data is not sent by default. */
  state?: ((evalCase: EvalCase<I, E>, output: O, spans: readonly Span[]) => unknown) | undefined;
  /** Minimum weighted score to pass, from 0 to 1. Default: 0.5. Ignored in strict mode. */
  threshold?: number | undefined;
  /**
   * Require the best modal answer for every applicable question and return 0 or 1.
   * Default: false.
   */
  strict?: boolean | undefined;
}

type Question = DecisionJudgeQuestion & { name: string; weight: number };
interface Breakdown {
  name: string;
  text: string;
  kind: DecisionJudgeQuestion['kind'];
  weight: number;
  value: number | null;
  applicable: boolean;
  probabilities: Record<string, number> | readonly number[];
  confidence: number;
  passed?: boolean | null;
}
const OPTIONS = ['decisions', 'questions', 'name', 'version', 'state', 'threshold', 'strict'];

function nonblank(value: unknown, option: string): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '')
    throw new TypeError(
      `decisionJudge: ${option} must be a nonblank string, got ${describeValue(value)}`,
    );
  checkWellFormed(`decisionJudge: ${option}`, value);
}

function checkedLevels(levels: unknown, where: string): string[] {
  const items = Array.isArray(levels) ? levels : undefined;
  const count = items?.length ?? 0;
  if (items === undefined || !Number.isInteger(count) || count < 2 || count > 10)
    throw new TypeError(
      `decisionJudge: ${where}.levels must have 2 to 10 distinct nonblank strings, got ${describeValue(levels)}`,
    );
  const checked: string[] = [];
  for (let index = 0; index < count; index++) {
    const level = Object.hasOwn(items, index) ? items[index] : undefined;
    const option = `${where}.levels[${index}]`;
    nonblank(level, option);
    if (checked.includes(level))
      throw new TypeError(`decisionJudge: ${option} must be distinct, got ${describeValue(level)}`);
    checked.push(level);
  }
  return checked;
}

function checkedOptions(options: unknown, where: string): Record<string, number | null> {
  const entries = isPlainObject(options) ? Object.entries(options) : undefined;
  if (
    entries === undefined ||
    entries.length < 2 ||
    entries.some(
      ([label, credit]) => label.trim() === '' || (credit !== null && !probability(credit)),
    )
  )
    throw new TypeError(
      `decisionJudge: ${where}.options must map at least 2 nonblank labels to credits in [0, 1] or null, got ${describeValue(entries ?? options)}`,
    );
  for (const [label] of entries) checkWellFormed(`decisionJudge: ${where}.options`, label);
  return Object.fromEntries(entries) as Record<string, number | null>;
}

function questionOf(question: unknown, index: number): Question {
  const where = `questions[${index}]`;
  if (!isPlainObject(question))
    throw new TypeError(
      `decisionJudge: ${where} must be an object, got ${describeValue(question)}`,
    );
  const { kind, text, weight: suppliedWeight, levels, options } = question;
  if (kind !== 'yesNo' && kind !== 'score' && kind !== 'choice')
    throw new TypeError(
      `decisionJudge: ${where}.kind must be yesNo, score or choice, got ${describeValue(kind)}`,
    );
  const keys = ['kind', 'text', 'weight'];
  if (kind === 'score') keys.push('levels');
  if (kind === 'choice') keys.push('options');
  rejectUnknownKeys(`decisionJudge: ${where}`, question, keys);
  nonblank(text, `${where}.text`);
  const weight = suppliedWeight === undefined ? 1 : suppliedWeight;
  if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0)
    throw new TypeError(
      `decisionJudge: ${where}.weight must be positive and finite, got ${describeValue(weight)}`,
    );
  const name = `q${index + 1}`;
  if (kind === 'score') return { kind, text, name, weight, levels: checkedLevels(levels, where) };
  if (kind === 'choice')
    return { kind, text, name, weight, options: checkedOptions(options, where) };
  return { kind, text, name, weight };
}

function questionsOf(raw: readonly DecisionJudgeQuestion[]): Question[] {
  const count = Array.isArray(raw) ? raw.length : 0;
  if (!Number.isInteger(count) || count < 1 || count > 0xffff_ffff)
    throw new TypeError(
      `decisionJudge: questions must be a nonempty array, got ${describeValue(raw)}`,
    );
  const questions: Question[] = [];
  for (let index = 0; index < count; index++) {
    const question = Object.hasOwn(raw, index) ? raw[index] : undefined;
    questions.push(questionOf(question, index));
  }
  return questions;
}

function requestQuestions(questions: readonly Question[]): DecisionQuestion[] {
  return questions.map((q) => {
    if (q.kind === 'yesNo') return { kind: q.kind, name: q.name, text: q.text };
    if (q.kind === 'score') return { kind: q.kind, name: q.name, text: q.text, levels: q.levels };
    return { kind: q.kind, name: q.name, text: q.text, options: Object.keys(q.options).sort() };
  });
}

function choiceBreakdown(
  q: Extract<Question, { kind: 'choice' }>,
  probabilities: Readonly<Record<string, number>>,
): { value: number | null; passed: boolean | null } {
  const labels = Object.keys(q.options).sort();
  let excluded = 0;
  let mass = 0;
  let credited = 0;
  let best = -1;
  let bestCredit = 0;
  for (const label of labels) {
    const credit = q.options[label] as number | null;
    const p = probabilities[label] as number;
    if (credit === null) excluded += p;
    else {
      mass += p;
      credited += p * credit;
      // Strict mode uses the modal applicable label; ties keep the first UTF-16-sorted label.
      if (p > best) {
        best = p;
        bestCredit = credit;
      }
    }
  }
  // At least half the mass on excluded labels makes the question not applicable.
  // Otherwise renormalize over applicable labels.
  const value = excluded >= 0.5 ? null : credited / mass;
  return {
    value,
    passed: value === null ? null : bestCredit === 1,
  };
}

function breakdown(q: Question, answer: DecisionAnswer, strict: boolean): Breakdown {
  let value: number | null;
  let probabilities: Readonly<Record<string, number>> | readonly number[];
  const confidence = confidenceOf(answer);
  let passed: boolean | null;
  if (answer.kind === 'yesNo') {
    const p = answer.probability;
    value = p;
    probabilities = { yes: p, no: 1 - p };
    // Strict mode accepts yes at probability 0.5, including a tie.
    passed = p >= 0.5;
  } else if (answer.kind === 'score') {
    const ps = answer.probabilities;
    probabilities = ps;
    value = Math.min(1, ps.reduce((sum, p, index) => sum + index * p, 0) / (ps.length - 1));
    const top = Math.max(...ps);
    // Strict mode uses the modal level; ties keep the first (lowest-index) level.
    passed = ps.indexOf(top) === ps.length - 1;
  } else {
    probabilities = answer.probabilities;
    ({ value, passed } = choiceBreakdown(
      q as Extract<Question, { kind: 'choice' }>,
      probabilities,
    ));
  }
  return {
    name: q.name,
    text: q.text,
    kind: q.kind,
    weight: q.weight,
    value,
    applicable: value !== null,
    probabilities,
    confidence,
    ...(strict && { passed }),
  };
}

export function gradeDecisionRows(
  rows: readonly Breakdown[],
  strict: boolean,
  threshold: number,
): { value: number; pass: boolean } {
  if (strict) {
    const pass = rows.every((row) => !row.applicable || row.passed);
    return { value: Number(pass), pass };
  }
  let scale = 0;
  for (const row of rows) if (row.applicable) scale = Math.max(scale, row.weight);
  let total = 0;
  let weights = 0;
  for (const row of rows) {
    if (row.value === null) continue;
    const weight = row.weight / scale;
    total += row.value * weight;
    weights += weight;
  }
  // No applicable question has no failed requirement, so its score is 1.
  const value = weights === 0 ? 1 : Math.min(1, total / weights);
  return { value, pass: value >= threshold };
}

export function decisionReason(
  rows: readonly Breakdown[],
  verdict: 'score' | 'label',
  pass: boolean,
): string {
  const applicability = rows
    .map((row) => `${row.name}: ${row.applicable ? 'applicable' : 'not applicable'}.`)
    .join(' ');
  return `${applicability} Decision ${verdict}: ${pass ? 'pass' : 'fail'}.`;
}

/** Prepare one checked decision runner for the generic or metric judge. */
export function prepareDecision<I, O, E>(
  options: DecisionJudgeOptions<I, O, E>,
  preserveMcp = false,
) {
  rejectUnknownKeys('decisionJudge', options, OPTIONS);
  const client = decisionClientOf(options.decisions, 'decisionJudge: decisions');
  const { state } = options;
  const name = options.name === undefined ? 'decision' : options.name;
  const version = options.version === undefined ? '1' : options.version;
  nonblank(name, 'name');
  nonblank(version, 'version');
  if (state !== undefined && typeof state !== 'function')
    throw new TypeError(`decisionJudge: state must be a function, got ${describeValue(state)}`);
  const threshold = options.threshold === undefined ? 0.5 : options.threshold;
  if (!probability(threshold))
    throw new TypeError(
      `decisionJudge: threshold must be a finite number from 0 to 1, got ${describeValue(threshold)}`,
    );
  const strict = options.strict === undefined ? false : options.strict;
  if (typeof strict !== 'boolean')
    throw new TypeError(`decisionJudge: strict must be a boolean, got ${describeValue(strict)}`);
  const questions = questionsOf(options.questions);
  const request = Object.freeze(
    requestQuestions(questions).map((q) => {
      if (q.kind === 'score') Object.freeze(q.levels);
      if (q.kind === 'choice') Object.freeze(q.options);
      return Object.freeze(q);
    }),
  );
  let questionHash: Promise<string> | undefined;
  return {
    name,
    version,
    threshold,
    strict,
    async run({ evalCase, output, ctx, spans }: ScoreArgs<I, O, E>) {
      const selected = state
        ? state(evalCase, output, spans ?? ctx.spans)
        : { input: evalCase.input, output };
      let json: JsonValue;
      try {
        // The metric already checked and copied MCP. Encoding it again can change its values.
        const fields = selected as Record<string, JsonValue>;
        const mcp = preserveMcp ? fields['mcp'] : undefined;
        if (mcp !== undefined) delete fields['mcp'];
        json = JSON.parse(configText(selected, 0)) as JsonValue;
        if (mcp !== undefined) (json as Record<string, JsonValue>)['mcp'] = mcp;
      } catch {
        throw misuseError(`decisionJudge: state must be JSON for case ${evalCase.id}`);
      }
      const { answers, model } = await askDecisions({
        client,
        state: json,
        questions: request,
        signal: ctx.signal,
        addUsage: (usage) => ctx.addUsage(usage),
      });
      const rows: Breakdown[] = [];
      let confidence = 1;
      for (const q of questions) {
        const row = breakdown(q, answers.get(q.name) as DecisionAnswer, strict);
        rows.push(row);
        confidence = Math.min(confidence, row.confidence);
      }
      questionHash ??= sha256Hex(canonicalJson(questions));
      const questionsHash = `sha256:${await questionHash}`;
      ctx.signal.throwIfAborted();
      return { rows, confidence, questionsHash, model: client.id, replyModel: model };
    },
  };
}

/** Scores one bounded decision request per trial, then applies the local question weights. */
export function decisionJudge<I = unknown, O = unknown, E = unknown>(
  options: DecisionJudgeOptions<I, O, E>,
): Scorer<I, O, E> {
  const { name, version, threshold, strict, run } = prepareDecision(options);
  let settingsDigest: Promise<string> | undefined;
  return {
    name,
    version,
    async score(args) {
      const { rows, confidence, model, replyModel, questionsHash } = await run(args);
      const { value, pass } = gradeDecisionRows(rows, strict, threshold);
      settingsDigest ??= sha256Hex(canonicalJson({ threshold, strict }));
      const settingsHash = `sha256:${await settingsDigest}`;
      args.ctx.signal.throwIfAborted();
      return {
        value,
        pass,
        reason: decisionReason(rows, 'score', pass),
        data: {
          questions: rows,
          confidence,
          ...(!strict && { threshold }),
          judge: {
            template: `decision@${version}`,
            model,
            replyModel,
            promptHash: questionsHash,
            questionsHash,
            settingsHash,
            promptSource: 'built-in',
          },
        },
      };
    },
  };
}
