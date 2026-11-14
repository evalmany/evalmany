// What every judge shares: the model call, the strict reading of the reply and the record that a
// score keeps of the judge. Each kind of judge (rubric, classifier, trajectory, metric) checks its
// options, and gives the engine a `render` function that makes the two prompts of a case.
import type { EvalCase, ModelClient, ModelReply, ModelRequest, Scorer, Span } from '@trialkit/core';
import { canonicalJson, describeValue, sha256Hex, trimText } from '@trialkit/core/util';
import { isModelClient, modelCallFailed, parseChoice, parseVerdict } from './reply.js';
import type { JudgeTemplate } from './template.js';

const PASS_THRESHOLD = 0.5;

/** What a judge takes from a reply. */
interface Reading {
  value: number;
  pass: boolean;
  reason: string;
  label?: string;
}

/** The labels of a judge with their scores, and whether each label passes. */
export interface ResolvedClassifier {
  scores: ReadonlyMap<string, number>;
  passByLabel: Readonly<Record<string, boolean>>;
}

/** The two prompts of one case. */
export interface Prompt {
  system: string;
  user: string;
}

/** What a kind of judge gives the engine. Its options were checked before. */
export interface Engine<I, O, E> {
  /** The name of the scorer. */
  name: string;
  template: JudgeTemplate;
  model: ModelClient;
  temperature: number | undefined;
  /**
   * The name of the rule that turns the evidence of a case into prompt text. The score records it
   * as `evidence`, so that a change of the rule shows in `settingsHash`.
   */
  evidenceRule: string;
  /** Only a judge of labels has it. A judge without it reads `{ reason, pass }` replies. */
  classifier: ResolvedClassifier | undefined;
  /**
   * The prompts of a case. `spans` are the spans that the trial recorded: core gives them to every
   * scorer, and a direct call of the scorer may leave them out. It throws `misuseError` for
   * evidence that it cannot show: the trial ends in `error` before the model call.
   */
  render(evalCase: EvalCase<I, E>, output: O, spans: readonly Span[] | undefined): Prompt;
}

/**
 * A scorer that asks the model once for each case, with the prompts that `render` makes. The score
 * is the verdict, or the label with its score, and records the judge in `data.judge`.
 */
export function runJudge<I, O, E>(engine: Engine<I, O, E>): Scorer<I, O, E> {
  const { name, template, model, temperature, evidenceRule, classifier, render } = engine;
  const settings = {
    temperature: temperature ?? null,
    evidence: evidenceRule,
    ...(classifier && {
      choices: Object.freeze(Object.fromEntries(classifier.scores)),
      passByLabel: classifier.passByLabel,
    }),
  };
  const settingsText = canonicalJson(settings);
  let settingsHash: Promise<string> | undefined;
  const templateName = `${template.id}@${template.version}`;
  // A judge grades many cases with the same system prompt, so one slot is enough. The slot holds
  // the promise, so calls that overlap share one digest; a different prompt replaces the slot.
  let lastSystem: string | undefined;
  let lastHash: Promise<string> | undefined;
  const hashOf = (system: string): Promise<string> => {
    if (system === lastSystem && lastHash !== undefined) return lastHash;
    const hash = sha256Hex(system).then((hex) => `sha256:${hex}`);
    lastSystem = system;
    lastHash = hash;
    return hash;
  };
  return {
    name,
    version: templateName,
    async score({ evalCase, output, ctx, spans }) {
      const prompt = render(evalCase, output, spans);
      const reply = await askModel(
        model,
        {
          messages: [
            { role: 'system', content: prompt.system },
            { role: 'user', content: prompt.user },
          ],
          jsonSchema: { name: template.id, schema: template.schema },
          ...(temperature !== undefined && { temperature }),
        },
        ctx.signal,
      );
      // Count the tokens first: an unreadable reply cost them too.
      if (reply.usage) ctx.addUsage(reply.usage);
      const { label, ...score } = readReply(reply, classifier);
      settingsHash ??= sha256Hex(settingsText).then((hex) => `sha256:${hex}`);
      return {
        ...score,
        data: {
          judge: {
            model: model.id,
            replyModel: reply.model,
            template: templateName,
            promptHash: await hashOf(prompt.system),
            ...settings,
            settingsHash: await settingsHash,
          },
          ...(label !== undefined && { label }),
        },
      };
    },
  };
}

/**
 * A verdict from a `{ reason, pass }` reply, or, for a classifier, a label with its score from a
 * `{ reason, label }` reply. Throws when the reply is unreadable.
 */
function readReply(reply: ModelReply, classifier: ResolvedClassifier | undefined): Reading {
  if (classifier === undefined) {
    const { reason, pass } = parseVerdict(reply);
    return { value: pass ? 1 : 0, pass, reason };
  }
  const { reason, label, value } = parseChoice(reply, classifier.scores);
  return { value, pass: classifier.passByLabel[label] as boolean, reason, label };
}

/** Calls the model. Whatever the call throws is wrapped, so that the trial ends in `error`. */
async function askModel(
  model: ModelClient,
  request: ModelRequest,
  signal: AbortSignal,
): Promise<ModelReply> {
  try {
    return await model.generate(request, signal);
  } catch (error) {
    throw modelCallFailed('judge', error);
  }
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
}

export function checkModel(judge: string, model: unknown): void {
  if (!isModelClient(model)) {
    throw new TypeError(
      `${judge}: model must be a ModelClient (an id and a generate function), got ${describeValue(model)}`,
    );
  }
}

export function rubricText(judge: string, rubric: unknown): string {
  if (typeof rubric !== 'string' || trimText(rubric) === '') {
    throw new TypeError(
      `${judge}: rubric must be a non-empty string, got ${describeValue(rubric)}`,
    );
  }
  return rubric;
}

/** The labels as the system prompt lists them, one for each line. */
export function choicesText(scores: ReadonlyMap<string, number>): string {
  return Array.from(scores.keys(), (label) => `- ${JSON.stringify(label)}`).join('\n');
}

/**
 * Asks the `pass` rule about every label once. Without a rule, a label passes at a score of 0.5.
 * `judge` is the name of the public function, for the message.
 */
export function resolvePassByLabel(
  judge: string,
  scores: ReadonlyMap<string, number>,
  pass: ((label: string) => boolean) | undefined,
): Readonly<Record<string, boolean>> {
  const passed: Record<string, boolean> = Object.create(null);
  for (const [label, score] of scores) {
    const value = pass === undefined ? score >= PASS_THRESHOLD : pass(label);
    if (typeof value !== 'boolean') {
      throw new TypeError(
        `${judge}: pass must return a boolean for label ${describeValue(label)}, got ${describeValue(value)}`,
      );
    }
    passed[label] = value;
  }
  return Object.freeze(passed);
}
