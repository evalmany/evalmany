// What every judge shares: the model call, the strict reading of the reply and the record that a
// score keeps of the judge. Each kind of judge (rubric, classifier, trajectory, metric) checks its
// options, and gives the engine a `render` function that makes the two prompts of a case. The
// pairwise judge, which asks twice, uses the call and the record without `runJudge`.
import type { EvalCase, ModelClient, ModelReply, Scorer, Span, TrialContext } from '@evalmany/core';
import {
  canonicalJson,
  describeValue,
  misuseError,
  sha256Hex,
  trimText,
} from '@evalmany/core/util';
import { askTextModel } from './model-reply.js';
import { checkWellFormed, isModelClient } from './options.js';
import {
  type LabelMatch,
  type MatchSelection,
  parseChoice,
  parseMatches,
  parseVerdict,
} from './reply.js';
import type { JudgeTemplate } from './template.js';

const PASS_THRESHOLD = 0.5;

/** Where the text of the prompt comes from. */
export const PROMPT_SOURCES = ['built-in', 'override'] as const;
export type PromptSource = (typeof PROMPT_SOURCES)[number];

export function isPromptSource(value: unknown): value is PromptSource {
  return (PROMPT_SOURCES as readonly unknown[]).includes(value);
}

/** What a judge takes from a reply. */
interface Reading {
  value: number;
  pass: boolean;
  reason: string;
  label?: string;
  matches?: LabelMatch[];
}

/** The labels of a judge with their scores, and whether each label passes. */
export type ResolvedClassifier =
  | {
      scores: ReadonlyMap<string, number>;
      passByLabel: Readonly<Record<string, boolean>>;
      expectedLabels?: never;
    }
  | { scores: ReadonlyMap<string, number>; expectedLabels: true; passByLabel?: never };

/** The two prompts of one case. */
export interface Prompt {
  system: string;
  user: string;
  selection?: MatchSelection;
}

/** What a kind of judge gives the engine. Its options were checked before. */
export interface Engine<I, O, E> {
  /** The name of the scorer. */
  name: string;
  template: JudgeTemplate;
  /**
   * `override` when the caller replaced the text of the template, else `built-in`. The score
   * records it. `settingsHash` does not hash the field itself. `promptHash` covers only the system
   * text, so for an override the settings hold `userTemplateHash`, the hash of the user text, and
   * `settingsHash` covers that. The settings of a history from before this field keep their hash.
   */
  promptSource: PromptSource;
  model: ModelClient;
  temperature: number | undefined;
  /**
   * The name of the rule that turns the evidence of a case into prompt text. The score records it
   * as `evidence`, so that a change of the rule shows in `settingsHash`.
   */
  evidenceRule: string;
  /** Only a judge of labels has it. A judge without it reads `{ reason, pass }` replies. */
  classifier: ResolvedClassifier | undefined;
  /** Selects the acceptable labels from the expected value of each case. */
  expectedLabels?:
    | { prefix: string; pick: (expected: E) => string | readonly string[] | undefined }
    | undefined;
  /**
   * The prompts of a case. `spans` are the spans that the trial recorded: core gives them to every
   * scorer, and a direct call of the scorer may leave them out. It throws `misuseError` for
   * evidence that it cannot show: the trial ends in `error` before the model call.
   */
  render(evalCase: EvalCase<I, E>, output: O, spans: readonly Span[] | undefined): Prompt;
}

/** What a judge records of itself in `data.judge`, as the fields of `Engine` describe it. */
export type JudgeSetup = Pick<
  Engine<unknown, unknown, unknown>,
  'template' | 'promptSource' | 'model' | 'temperature' | 'evidenceRule' | 'classifier'
>;

/**
 * A scorer that asks the model once for each case, with the prompts that `render` makes. The score
 * is the verdict, or the label with its score, and records the judge in `data.judge`.
 */
export function runJudge<I, O, E>(engine: Engine<I, O, E>): Scorer<I, O, E> {
  const { name, template, classifier, render, expectedLabels } = engine;
  const recordOf = judgeRecorder(engine);
  return {
    name,
    version: `${template.id}@${template.version}:reply`,
    async score({ evalCase, output, ctx, spans }) {
      const expected =
        expectedLabels === undefined
          ? undefined
          : labelsForCase(
              expectedLabels.prefix,
              classifier as ResolvedClassifier,
              expectedLabels.pick,
              evalCase,
              template.output === 'matches',
            );
      const prompt = render(evalCase, output, spans ?? ctx.spans);
      const reply = await askJudge(engine, prompt, ctx);
      const { label, matches, ...score } = readReply(reply, classifier, expected, prompt.selection);
      const judge = await recordOf(prompt.system, reply.model);
      ctx.signal.throwIfAborted();
      return {
        ...score,
        data: {
          judge,
          ...(label !== undefined && { label }),
          ...(matches !== undefined && { matches }),
          ...(expected !== undefined && { expectedLabels: expected }),
        },
      };
    },
  };
}

/** Validates a per-case label set before making a model call. */
export function labelsForCase<E>(
  prefix: string,
  classifier: ResolvedClassifier,
  picker: (expected: E) => string | readonly string[] | undefined,
  evalCase: EvalCase<unknown, E>,
  allowEmpty = false,
): string[] {
  if (evalCase.expected == null) {
    throw misuseError(
      `${prefix}: expectedLabels needs an expected value for case ${evalCase.id}; the value is missing`,
    );
  }
  const result: unknown = picker(evalCase.expected);
  let labels: unknown[] | undefined;
  if (typeof result === 'string') labels = [result];
  else if (Array.isArray(result)) labels = Array.from(result);
  if (
    labels === undefined ||
    (!allowEmpty && labels.length === 0) ||
    labels.some((label) => typeof label !== 'string' || !classifier.scores.has(label))
  ) {
    const allowed = Array.from(classifier.scores.keys(), (label) => describeValue(label)).join(
      ', ',
    );
    throw misuseError(
      `${prefix}: expectedLabels must return a label of ${allowed} or ${allowEmpty ? 'an array' : 'a nonempty array'} of them for case ${evalCase.id}, got ${describeValue(result)}`,
    );
  }
  const selected = new Set(labels);
  return Array.from(classifier.scores.keys()).filter((label) => selected.has(label));
}

/**
 * Asks the model once, with the two prompts and the reply schema of the template, and adds the
 * usage of the reply to the trial before anything reads the reply: an unreadable reply cost its
 * tokens too. A failed call throws an infrastructure error.
 */
export async function askJudge(
  { model, template, temperature }: Pick<JudgeSetup, 'model' | 'template' | 'temperature'>,
  prompt: Prompt,
  ctx: Pick<TrialContext, 'signal' | 'addUsage'>,
): Promise<ModelReply> {
  return askTextModel(
    model,
    {
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      jsonSchema: { name: template.id, schema: template.schema },
      ...(temperature !== undefined && { temperature }),
    },
    ctx,
    'judge',
  );
}

/** Builds the immutable identity record of one judged response. */
export type JudgeRecorder = (
  system: string,
  replyModel: string,
) => Promise<Record<string, unknown>>;

/**
 * Makes the `data.judge` record of a score from the system prompt that the judge sent and the model
 * that replied. The settings are hashed once, at the first record, so a reply that is unreadable
 * never costs a hash.
 */
export function judgeRecorder(
  setup: JudgeSetup,
  extraSettings: Readonly<Record<string, unknown>> = {},
): JudgeRecorder {
  const { template, model, temperature, evidenceRule, classifier, promptSource } = setup;
  const settings = {
    temperature: temperature ?? null,
    evidence: evidenceRule,
    ...extraSettings,
    ...(classifier && {
      choices: Object.freeze(Object.fromEntries(classifier.scores)),
      ...(classifier.expectedLabels
        ? { expectedLabels: true }
        : { passByLabel: classifier.passByLabel }),
    }),
  };
  let recorded: Promise<RecordedSettings> | undefined;
  const templateName = `${template.id}@${template.version}`;
  // A judge grades many cases with the same system prompt, so one slot is enough. The slot holds
  // the promise, so calls that overlap share one digest; a different prompt replaces the slot.
  let lastSystem: string | undefined;
  let lastHash: Promise<string> | undefined;
  const hashOf = (system: string): Promise<string> => {
    if (system === lastSystem && lastHash !== undefined) return lastHash;
    const hash = sha256Hex(system.toWellFormed()).then((hex) => `sha256:${hex}`);
    lastSystem = system;
    lastHash = hash;
    return hash;
  };
  return async (system, replyModel) => {
    recorded ??= recordSettings(settings, promptSource === 'override' ? template.user : undefined);
    const { settings: shown, hash } = await recorded;
    return {
      model: model.id,
      replyModel,
      template: templateName,
      promptHash: await hashOf(system),
      promptSource,
      ...shown,
      settingsHash: hash,
    };
  };
}

/** The settings that a score records, and the hash of their canonical JSON. */
interface RecordedSettings {
  settings: Readonly<Record<string, unknown>>;
  hash: string;
}

/**
 * `promptHash` covers the system prompt only, and a built-in template fixes its user text. A
 * caller who replaced `user` (`userText`) changes what the model reads without a change of the
 * prompt hash, so the settings also hold the hash of that text, as `userTemplateHash`: two
 * overrides that differ in `user` alone have another `settingsHash`. A built-in judge adds nothing.
 */
async function recordSettings(
  settings: Readonly<Record<string, unknown>>,
  userText: string | undefined,
): Promise<RecordedSettings> {
  const recorded =
    userText === undefined
      ? settings
      : { ...settings, userTemplateHash: `sha256:${await sha256Hex(userText)}` };
  return { settings: recorded, hash: `sha256:${await sha256Hex(canonicalJson(recorded))}` };
}

/** Expected labels override pass, not the numeric score. */
function readReply(
  reply: ModelReply,
  classifier: ResolvedClassifier | undefined,
  expected: readonly string[] | undefined,
  selection: MatchSelection | undefined,
): Reading {
  if (classifier === undefined) {
    const { reason, pass } = parseVerdict(reply);
    return { value: pass ? 1 : 0, pass, reason };
  }
  if (selection) {
    const { reason, matches } = parseMatches(reply, classifier.scores, selection);
    const value = matches.reduce(
      (min, item) => Math.min(min, classifier.scores.get(item.label) as number),
      matches.length ? 1 : 0,
    );
    const pass = matchesPass(matches, selection.mode, classifier, expected);
    const first = matches[0];
    return {
      value,
      pass,
      reason,
      matches,
      ...(selection.mode === 'one' && first && { label: first.label }),
    };
  }
  const { reason, label, value } = parseChoice(reply, classifier.scores);
  const pass = expected ? expected.includes(label) : classifier.passByLabel?.[label] === true;
  return { value, pass, reason, label };
}

function matchesPass(
  matches: readonly LabelMatch[],
  mode: MatchSelection['mode'],
  classifier: ResolvedClassifier,
  expected: readonly string[] | undefined,
): boolean {
  if (!matches.length) return expected?.length === 0;
  if (!expected) return matches.every(({ label }) => classifier.passByLabel?.[label]);
  if (mode === 'one') return matches.some(({ label }) => expected.includes(label));
  // Both sets have already been put in choice order.
  return (
    matches.length === expected.length &&
    matches.every(({ label }, index) => expected[index] === label)
  );
}

/** Throws a TypeError when the option is set and is not a function. */
export function checkFunction(judge: string, option: string, value: unknown): void {
  if (value !== undefined && typeof value !== 'function') {
    throw new TypeError(`${judge}: ${option} must be a function, got ${describeValue(value)}`);
  }
}

export function checkName(judge: string, name: unknown): void {
  if (name !== undefined && (typeof name !== 'string' || name === '')) {
    throw new TypeError(`${judge}: name must be a non-empty string, got ${describeValue(name)}`);
  }
  if (typeof name === 'string') checkWellFormed(`${judge}: name`, name);
}

export function checkModel(judge: string, model: unknown): asserts model is ModelClient {
  if (!isModelClient(model)) {
    throw misuseError(
      `${judge}: model must be a ModelClient (an id and a generate function), got ${describeValue(model)}`,
    );
  }
}

/**
 * A template that compares two responses (its evidence names `responseA` and `responseB`) is for
 * `pairwiseJudge`: no other judge fills both slots, or asks in both orders.
 */
export function refusePairwise(judge: string, template: JudgeTemplate): void {
  if (template.evidence?.includes('responseA')) {
    throw new TypeError(
      `${judge}: template ${template.id}@${template.version} compares two responses, so use pairwiseJudge`,
    );
  }
}

export function rubricText(judge: string, rubric: unknown): string {
  if (typeof rubric !== 'string' || trimText(rubric) === '') {
    throw new TypeError(
      `${judge}: rubric must be a non-empty string, got ${describeValue(rubric)}`,
    );
  }
  checkWellFormed(`${judge}: rubric`, rubric);
  return rubric;
}

/** The labels as the system prompt lists them, one for each line. */
export function choicesText(scores: ReadonlyMap<string, number>): string {
  return Array.from(scores.keys(), (label) => `- ${JSON.stringify(label)}`).join('\n');
}

/**
 * Asks the `passLabel` rule about every label once. Without a rule, a label passes at a score of 0.5.
 * `judge` is the name of the public function, for the message.
 */
export function resolvePassByLabel<Label extends string>(
  judge: string,
  scores: ReadonlyMap<Label, number>,
  pass: ((label: Label) => boolean) | undefined,
): Readonly<Record<Label, boolean>> {
  const passed: Record<Label, boolean> = Object.create(null);
  for (const [label, score] of scores) {
    const value = pass === undefined ? score >= PASS_THRESHOLD : pass(label);
    if (typeof value !== 'boolean') {
      throw new TypeError(
        `${judge}: passLabel must return a boolean for label ${describeValue(label)}, got ${describeValue(value)}`,
      );
    }
    passed[label] = value;
  }
  return Object.freeze(passed);
}
