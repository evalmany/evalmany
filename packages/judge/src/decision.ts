import type {
  DecisionAnswer,
  DecisionClient,
  DecisionQuestion,
  EvalCase,
  JsonValue,
  Scorer,
  Span,
} from '@trialkit/core';
import { configText, rejectUnknownKeys } from '@trialkit/core/internal';
import {
  canonicalJson,
  describeValue,
  isPlainObject,
  misuseError,
  sha256Hex,
} from '@trialkit/core/util';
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
  client: DecisionClient;
  /** Nonempty questions with local weights and scoring rules; weights are not sent to the client. */
  questions: readonly DecisionJudgeQuestion[];
  /** Scorer name. Default: `decision`. */
  name?: string | undefined;
  /** Scorer version. Default: `1`. Change it when the state picker changes. */
  version?: string | undefined;
  /** Select JSON state. Default: `{ input, output }`; expected data is not sent by default. */
  state?: ((evalCase: EvalCase<I, E>, output: O, spans: readonly Span[]) => unknown) | undefined;
  /** The weighted score needed to pass, from 0 to 1. Default: 0.5. Ignored in strict mode. */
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
const OPTIONS = ['client', 'questions', 'name', 'version', 'state', 'threshold', 'strict'];

function nonblank(value: unknown, option: string): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '')
    throw new TypeError(
      `decisionJudge: ${option} must be a nonblank string, got ${describeValue(value)}`,
    );
  checkWellFormed(`decisionJudge: ${option}`, value);
}

function checkedLevels(levels: unknown, where: string): string[] {
  if (!Array.isArray(levels) || levels.length < 2 || levels.length > 10)
    throw new TypeError(
      `decisionJudge: ${where}.levels must have 2 to 10 distinct nonblank strings, got ${describeValue(levels)}`,
    );
  const checked: string[] = [];
  for (let index = 0; index < levels.length; index++) {
    const level = Object.hasOwn(levels, index) ? levels[index] : undefined;
    const option = `${where}.levels[${index}]`;
    nonblank(level, option);
    if (checked.includes(level))
      throw new TypeError(`decisionJudge: ${option} must be distinct, got ${describeValue(level)}`);
    checked.push(level);
  }
  return checked;
}

function checkedOptions(options: unknown, where: string): Record<string, number | null> {
  if (
    !isPlainObject(options) ||
    Object.keys(options).length < 2 ||
    Object.entries(options).some(
      ([label, credit]) => label.trim() === '' || (credit !== null && !probability(credit)),
    )
  )
    throw new TypeError(
      `decisionJudge: ${where}.options must map at least 2 nonblank labels to credits in [0, 1] or null, got ${describeValue(options)}`,
    );
  for (const label of Object.keys(options))
    checkWellFormed(`decisionJudge: ${where}.options`, label);
  // The check above validates every credit; the copy detaches caller-owned options.
  return Object.fromEntries(Object.entries(options)) as Record<string, number | null>;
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
  if (!Array.isArray(raw) || raw.length === 0)
    throw new TypeError(
      `decisionJudge: questions must be a nonempty array, got ${describeValue(raw)}`,
    );
  const questions: Question[] = [];
  for (let index = 0; index < raw.length; index++) {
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
  ps: Record<string, number>,
): Pick<Breakdown, 'value' | 'probabilities' | 'passed'> {
  const labels = Object.keys(q.options).sort();
  const probabilities = Object.fromEntries(labels.map((label) => [label, ps[label] as number]));
  let excluded = 0;
  let mass = 0;
  let credited = 0;
  let best = -1;
  let bestCredit = 0;
  for (const label of labels) {
    const credit = q.options[label] as number | null;
    const p = ps[label] as number;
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
    probabilities,
    passed: value === null ? null : bestCredit === 1,
  };
}

function breakdown(q: Question, answer: Record<string, unknown>, strict: boolean): Breakdown {
  const { probability: yes, probabilities: distribution } = answer;
  let value: number | null;
  let probabilities: Record<string, number> | readonly number[];
  const confidence = confidenceOf(answer as unknown as DecisionAnswer);
  let passed: boolean | null;
  if (q.kind === 'yesNo') {
    const p = yes as number;
    value = p;
    probabilities = { yes: p, no: 1 - p };
    // Strict mode accepts yes at probability 0.5, including a tie.
    passed = p >= 0.5;
  } else if (q.kind === 'score') {
    const ps = distribution as readonly number[];
    probabilities = ps;
    value = Math.min(1, ps.reduce((sum, p, index) => sum + index * p, 0) / (ps.length - 1));
    const top = Math.max(...ps);
    // Strict mode uses the modal level; ties keep the first (lowest-index) level.
    passed = ps.indexOf(top) === ps.length - 1;
  } else {
    const choice = choiceBreakdown(q, distribution as Record<string, number>);
    ({ value, probabilities } = choice);
    passed = choice.passed ?? null;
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

function grade(
  rows: readonly Breakdown[],
  strict: boolean,
  threshold: number,
): {
  value: number;
  pass: boolean;
  reason: string;
  confidence: number;
} {
  const applicable = rows.filter((row) => row.applicable);
  let scale = 0;
  for (const row of applicable) scale = Math.max(scale, row.weight);
  let total = 0;
  let weights = 0;
  for (const row of applicable) {
    const weight = row.weight / scale;
    total += (row.value as number) * weight;
    weights += weight;
  }
  // No applicable question has no failed requirement, so its score is 1.
  let value = weights === 0 ? 1 : Math.min(1, total / weights);
  if (strict) value = Number(applicable.every((row) => row.passed));
  const pass = strict ? value === 1 : value >= threshold;
  const reason = `${rows.map((row) => `${row.name}: ${row.applicable ? 'applicable' : 'not applicable'}.`).join(' ')} Decision score: ${pass ? 'pass' : 'fail'}.`;
  let confidence = 1;
  for (const row of rows) confidence = Math.min(confidence, row.confidence);
  return { value, pass, reason, confidence };
}

/** Scores one bounded decision request per trial, then applies the local question weights. */
export function decisionJudge<I = unknown, O = unknown, E = unknown>(
  options: DecisionJudgeOptions<I, O, E>,
): Scorer<I, O, E> {
  rejectUnknownKeys('decisionJudge', options, OPTIONS);
  const client = decisionClientOf(options.client, 'decisionJudge: client');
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
      `decisionJudge: threshold must be in [0, 1], got ${describeValue(threshold)}`,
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
  let hashes: Promise<[string, string]> | undefined;
  return {
    name,
    version,
    async score({ evalCase, output, ctx, spans }) {
      const selected = state
        ? state(evalCase, output, spans ?? ctx.spans)
        : { input: evalCase.input, output };
      let json: JsonValue;
      try {
        json = JSON.parse(configText(selected, 0)) as JsonValue;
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
      const rows = questions.map((q) =>
        breakdown(q, answers.get(q.name) as Record<string, unknown>, strict),
      );
      const { value, pass, reason, confidence } = grade(rows, strict, threshold);
      hashes ??= Promise.all([
        sha256Hex(canonicalJson(questions)),
        sha256Hex(canonicalJson({ threshold, strict })),
      ]);
      const [questionsHash, settingsHash] = await hashes;
      return {
        value,
        pass,
        reason,
        data: {
          questions: rows,
          confidence,
          judge: {
            template: `decision@${version}`,
            model: client.id,
            replyModel: model,
            promptHash: `sha256:${questionsHash}`,
            questionsHash: `sha256:${questionsHash}`,
            settingsHash: `sha256:${settingsHash}`,
            promptSource: 'built-in',
          },
        },
      };
    },
  };
}
