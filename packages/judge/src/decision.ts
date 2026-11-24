import {
  type DecisionClient,
  type DecisionQuestion,
  type DecisionReply,
  type EvalCase,
  infrastructureError,
  type JsonValue,
  type Scorer,
  type Span,
  type TokenUsage,
  type TrialContext,
} from '@trialkit/core';
import { configText, rejectUnknownKeys } from '@trialkit/core/internal';
import {
  canonicalJson,
  describeValue,
  isPlainObject,
  misuseError,
  sha256Hex,
} from '@trialkit/core/util';
import { DecisionResponseError } from './decision-error.js';
import { modelCallFailed } from './reply.js';

/** A question and its local scoring rule. */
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
  client: DecisionClient;
  questions: readonly DecisionJudgeQuestion[];
  name?: string | undefined;
  version?: string | undefined;
  state?: ((evalCase: EvalCase<I, E>, output: O, spans: readonly Span[]) => unknown) | undefined;
  threshold?: number | undefined;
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
const TOLERANCE = 0.000001;

function nonblank(value: unknown, option: string): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '')
    throw new TypeError(
      `decisionJudge: ${option} must be a nonblank string, got ${describeValue(value)}`,
    );
}

function probability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function checkedLevels(levels: unknown, where: string): string[] {
  if (
    !Array.isArray(levels) ||
    levels.length < 2 ||
    levels.length > 10 ||
    levels.some((level) => typeof level !== 'string' || level.trim() === '') ||
    new Set(levels).size !== levels.length
  )
    throw new TypeError(
      `decisionJudge: ${where}.levels must have 2 to 10 distinct nonblank strings, got ${describeValue(levels)}`,
    );
  return [...levels];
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
  return raw.map(questionOf);
}

function requestQuestions(questions: readonly Question[]): DecisionQuestion[] {
  return questions.map((q) => {
    if (q.kind === 'yesNo') return { kind: q.kind, name: q.name, text: q.text };
    if (q.kind === 'score') return { kind: q.kind, name: q.name, text: q.text, levels: q.levels };
    return { kind: q.kind, name: q.name, text: q.text, options: Object.keys(q.options).sort() };
  });
}

function unreadable(problem: string): never {
  throw infrastructureError(`decision judge reply unreadable: ${problem}`);
}

/** Check a client's usage before the trial can classify it as caller misuse. */
function recordUsage(ctx: Pick<TrialContext, 'addUsage'>, raw: unknown): void {
  if (raw === undefined) return;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) unreadable('invalid usage');
  const usage = raw as Record<string, unknown>;
  const fields = [
    'inputTokens',
    'outputTokens',
    'cachedInputTokens',
    'reasoningTokens',
    'cost',
  ] as const;
  if (Object.keys(usage).length && !fields.some((field) => field in usage))
    unreadable('invalid usage');
  const snapshot: TokenUsage = {};
  for (const field of fields) {
    const value = usage[field];
    if (value == null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
      unreadable(`invalid usage ${field}`);
    snapshot[field] = value;
  }
  if (!Number.isFinite((snapshot.inputTokens ?? 0) + (snapshot.outputTokens ?? 0)))
    unreadable('invalid usage token counts');
  ctx.addUsage(snapshot);
}

/** The single validation of the provider-neutral reply, before scoring. */
function distributionValues(
  q: Exclude<Question, { kind: 'yesNo' }>,
  probabilities: unknown,
): unknown[] {
  if (q.kind === 'score') {
    if (!Array.isArray(probabilities) || probabilities.length !== q.levels.length)
      unreadable(`answer ${q.name} has wrong levels`);
    return probabilities;
  }
  if (!isPlainObject(probabilities)) unreadable(`answer ${q.name} has wrong options`);
  const labels = Object.keys(q.options).sort();
  if (
    Object.keys(probabilities).length !== labels.length ||
    labels.some((label) => !Object.hasOwn(probabilities, label))
  )
    unreadable(`answer ${q.name} has wrong options`);
  return labels.map((label) => probabilities[label]);
}

function validateAnswer(q: Question, answer: Record<string, unknown> | undefined): void {
  if (!answer) unreadable(`answer ${q.name} has a missing or wrong kind`);
  const { kind, probability: yes, confidence, probabilities } = answer;
  if (kind !== q.kind) unreadable(`answer ${q.name} has a missing or wrong kind`);
  if (confidence !== undefined && !probability(confidence))
    unreadable(`answer ${q.name} has an invalid confidence`);
  if (q.kind === 'yesNo') {
    if (!probability(yes)) unreadable(`answer ${q.name} has an invalid probability`);
    return;
  }
  const values = distributionValues(q, probabilities);
  if (
    !values.every(probability) ||
    Math.abs((values as number[]).reduce((sum, p) => sum + p, 0) - 1) > TOLERANCE
  )
    unreadable(`answer ${q.name} has an invalid distribution`);
}

function validateReply(
  reply: DecisionReply,
  questions: readonly Question[],
): Map<string, Record<string, unknown>> {
  if (
    !isPlainObject(reply) ||
    typeof reply.model !== 'string' ||
    reply.model === '' ||
    !Array.isArray(reply.answers)
  )
    unreadable('model and answers are required');
  const answers = new Map<string, Record<string, unknown>>();
  for (const raw of reply.answers) {
    if (!isPlainObject(raw)) unreadable('answers must have distinct question names');
    const { name } = raw;
    if (typeof name !== 'string' || answers.has(name))
      unreadable('answers must have distinct question names');
    answers.set(name, raw);
  }
  if (answers.size !== questions.length) unreadable('every question must be answered exactly once');
  for (const q of questions) validateAnswer(q, answers.get(q.name));
  return answers;
}

function choiceBreakdown(
  q: Extract<Question, { kind: 'choice' }>,
  ps: Record<string, number>,
  reportedConfidence: unknown,
): Pick<Breakdown, 'value' | 'probabilities' | 'confidence' | 'passed'> {
  const labels = Object.keys(q.options).sort();
  const probabilities = Object.fromEntries(labels.map((label) => [label, ps[label] as number]));
  let excluded = 0;
  let mass = 0;
  let credited = 0;
  let best = -1;
  let bestCredit = 0;
  let top = 0;
  for (const label of labels) {
    const credit = q.options[label] as number | null;
    const p = ps[label] as number;
    top = Math.max(top, p);
    if (credit === null) excluded += p;
    else {
      mass += p;
      credited += p * credit;
      if (p > best) {
        best = p;
        bestCredit = credit;
      }
    }
  }
  const value = excluded >= 0.5 ? null : credited / mass;
  return {
    value,
    probabilities,
    confidence: (reportedConfidence as number | undefined) ?? Math.abs(2 * top - 1),
    passed: value === null ? null : bestCredit === 1,
  };
}

function breakdown(q: Question, answer: Record<string, unknown>, strict: boolean): Breakdown {
  const { probability: yes, probabilities: distribution, confidence: reportedConfidence } = answer;
  let value: number | null;
  let probabilities: Record<string, number> | readonly number[];
  let confidence: number;
  let passed: boolean | null;
  if (q.kind === 'yesNo') {
    const p = yes as number;
    value = p;
    probabilities = { yes: p, no: 1 - p };
    confidence = Math.abs(2 * p - 1);
    passed = p >= 0.5;
  } else if (q.kind === 'score') {
    const ps = distribution as number[];
    probabilities = [...ps];
    value = Math.min(1, ps.reduce((sum, p, index) => sum + index * p, 0) / (ps.length - 1));
    const top = Math.max(...ps);
    confidence = (reportedConfidence as number | undefined) ?? Math.abs(2 * top - 1);
    passed = ps.indexOf(top) === ps.length - 1;
  } else {
    const choice = choiceBreakdown(q, distribution as Record<string, number>, reportedConfidence);
    ({ value, probabilities, confidence } = choice);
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
  let value = weights === 0 ? 1 : Math.min(1, total / weights);
  if (strict) value = Number(applicable.every((row) => row.passed));
  const pass = strict ? value === 1 : value >= threshold;
  const reason = `${rows.map((row) => `${row.name}: ${row.applicable ? 'applicable' : 'not applicable'}.`).join(' ')} Decision score: ${pass ? 'pass' : 'fail'}.`;
  let confidence = 1;
  for (const row of rows) confidence = Math.min(confidence, row.confidence);
  return { value, pass, reason, confidence };
}

/** Scores one bounded decision request per trial. */
export function decisionJudge<I = unknown, O = unknown, E = unknown>(
  options: DecisionJudgeOptions<I, O, E>,
): Scorer<I, O, E> {
  rejectUnknownKeys('decisionJudge', options, OPTIONS);
  const { client, state } = options;
  if (
    !client ||
    typeof client.id !== 'string' ||
    client.id === '' ||
    typeof client.decide !== 'function'
  )
    throw new TypeError(
      `decisionJudge: client must be a DecisionClient, got ${describeValue(client)}`,
    );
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
      let reply: DecisionReply;
      try {
        reply = await client.decide({ state: json, questions: request }, ctx.signal);
      } catch (error) {
        if (error instanceof DecisionResponseError) recordUsage(ctx, error.usage);
        throw modelCallFailed('judge', error);
      }
      recordUsage(ctx, reply?.usage);
      const answers = validateReply(reply, questions);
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
            replyModel: reply.model,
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
