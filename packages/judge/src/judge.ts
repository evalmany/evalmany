import type { EvalCase, ModelClient, ModelReply, Scorer } from '@trialkit/core';
import { isRecord } from './guards.js';
import { parseChoice, parseVerdict } from './reply.js';
import {
  type JudgeTemplate,
  loadTemplate,
  renderTemplate,
  type TemplateOutput,
  type TemplateVars,
} from './template.js';
import { classifierV1, rubricV1 } from './templates.js';
import { asText, sha256, show } from './text.js';

/** What the prompt shows when a case has no reference answer. */
const NO_EXPECTED = '(none)';
const PASS_THRESHOLD = 0.5;

export interface JudgeOptions<I = unknown, O = unknown, E = unknown> {
  /** The name of the scorer. Default: `rubric` for a rubric judge, `classifier` for a classifier. */
  name?: string;
  /** The model that judges. Each score records its `id`. */
  model: ModelClient;
  /**
   * The criteria, in plain words. A rubric judge passes an output that meets all of it. A
   * classifier uses it to tell what each label means. It goes into the system prompt, so a change
   * shows in `promptHash`.
   */
  rubric: string;
  /** Default: `rubric.v1` for a rubric judge, `classifier.v1` for a classifier. */
  template?: JudgeTemplate;
  /** The input that the judge sees. Default: the case input; a non-string becomes JSON. */
  input?: (evalCase: EvalCase<I, E>) => string;
  /** The text that the judge grades. Default: the output; a non-string becomes JSON. */
  output?: (output: O) => string;
  /** The reference answer. Default: the case's `expected` as text, or none. */
  expected?: (evalCase: EvalCase<I, E>) => string | undefined;
  /**
   * Default: 0. `null` leaves the temperature out of the request, for a model that does not accept
   * one (the OpenAI gpt-5 models reject `temperature: 0`).
   */
  temperature?: number | null;
}

export type RubricJudgeOptions<I = unknown, O = unknown, E = unknown> = JudgeOptions<I, O, E>;

export interface ClassifierJudgeOptions<I = unknown, O = unknown, E = unknown>
  extends JudgeOptions<I, O, E> {
  /** The labels that the judge can pick, each with its score from 0 to 1. */
  choices: Readonly<Record<string, number>>;
  /** Tells whether a label passes. Default: the score of the label is at least 0.5. */
  pass?: (label: string) => boolean;
}

/** What a judge takes from a reply. */
interface Reading {
  value: number;
  pass: boolean;
  reason: string;
  label?: string;
}

interface Setup {
  name: string;
  template: JudgeTemplate;
  /** The placeholder values that are the same for every case. */
  vars: TemplateVars;
  /** Throws when the reply is unreadable. */
  read(reply: ModelReply): Reading;
}

/**
 * A scorer that asks a model whether the output meets a rubric. The score is 1 for a pass and 0
 * for a fail, and the reason is the model's reason. A reply that is not exactly the template's
 * JSON throws, so the trial ends in `error`, never in `pass` or `fail`.
 */
export function rubricJudge<I = unknown, O = unknown, E = unknown>(
  options: RubricJudgeOptions<I, O, E>,
): Scorer<I, O, E> {
  return judgeScorer(options, {
    name: options.name ?? 'rubric',
    template: templateFor('rubricJudge', options.template ?? rubricV1, 'verdict'),
    vars: { rubric: rubricText('rubricJudge', options.rubric) },
    read(reply) {
      const { reason, pass } = parseVerdict(reply);
      return { value: pass ? 1 : 0, pass, reason };
    },
  });
}

/**
 * A scorer that asks a model to pick one label for the output. The score is the score of the
 * label, and `data.label` is the label. A label that is not in `choices` throws, so the trial
 * ends in `error`.
 */
export function classifierJudge<I = unknown, O = unknown, E = unknown>(
  options: ClassifierJudgeOptions<I, O, E>,
): Scorer<I, O, E> {
  const scores = readChoices(options.choices);
  return judgeScorer(options, {
    name: options.name ?? 'classifier',
    template: templateFor('classifierJudge', options.template ?? classifierV1, 'choice'),
    vars: {
      rubric: rubricText('classifierJudge', options.rubric),
      choices: Array.from(scores.keys(), (label) => `- ${JSON.stringify(label)}`).join('\n'),
    },
    read(reply) {
      const { reason, label, value } = parseChoice(reply, scores);
      const pass = options.pass ? options.pass(label) : value >= PASS_THRESHOLD;
      return { value, pass, reason, label };
    },
  });
}

function judgeScorer<I, O, E>(options: JudgeOptions<I, O, E>, setup: Setup): Scorer<I, O, E> {
  const { name, template, vars, read } = setup;
  const {
    model,
    temperature = 0,
    input = (evalCase) => asText(evalCase.input),
    output = asText,
    expected = (evalCase) =>
      evalCase.expected === undefined ? undefined : asText(evalCase.expected),
  } = options;
  const templateName = `${template.id}@${template.version}`;
  return {
    name,
    version: templateName,
    async score({ evalCase, output: result, ctx }) {
      const prompt = renderTemplate(template, {
        ...vars,
        input: input(evalCase),
        output: output(result),
        expected: expected(evalCase) ?? NO_EXPECTED,
      });
      const reply = await model.generate(
        {
          messages: [
            { role: 'system', content: prompt.system },
            { role: 'user', content: prompt.user },
          ],
          jsonSchema: { name: template.id, schema: template.schema },
          ...(temperature !== null && { temperature }),
        },
        ctx.signal,
      );
      // Count the tokens first: an unreadable reply cost them too.
      if (reply.usage) ctx.addUsage(reply.usage);
      const { label, ...score } = read(reply);
      return {
        ...score,
        data: {
          judge: {
            model: model.id,
            replyModel: reply.model,
            template: templateName,
            promptHash: await sha256(prompt.system),
          },
          ...(label !== undefined && { label }),
        },
      };
    },
  };
}

/** Loads the template again, so that a template object that someone wrote by hand gets checked. */
function templateFor(
  judge: string,
  template: JudgeTemplate,
  output: TemplateOutput,
): JudgeTemplate {
  const loaded = loadTemplate(template);
  if (loaded.output !== output) {
    throw new TypeError(
      `${judge}: template ${loaded.id}@${loaded.version} has output "${loaded.output}", but ${judge} needs "${output}"`,
    );
  }
  return loaded;
}

function rubricText(judge: string, rubric: unknown): string {
  if (typeof rubric !== 'string' || rubric.trim() === '') {
    throw new TypeError(`${judge}: rubric must be a non-empty string, got ${show(rubric)}`);
  }
  return rubric;
}

/** A Map, so a label such as `constructor` is never a property of Object.prototype. */
function readChoices(choices: unknown): ReadonlyMap<string, number> {
  if (!isRecord(choices)) {
    throw new TypeError(
      `classifierJudge: choices must map each label to a score, got ${show(choices)}`,
    );
  }
  const entries = Object.entries(choices);
  if (entries.length === 0) {
    throw new TypeError('classifierJudge: choices needs at least one label');
  }
  const scores = new Map<string, number>();
  for (const [label, score] of entries) {
    if (!(typeof score === 'number' && score >= 0 && score <= 1)) {
      throw new RangeError(
        `classifierJudge: the score of ${show(label)} must be from 0 to 1, got ${show(score)}`,
      );
    }
    scores.set(label, score);
  }
  return scores;
}
