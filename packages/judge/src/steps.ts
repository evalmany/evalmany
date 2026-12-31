import type { DecisionClient, EvalCase, ModelClient, Scorer, TrialContext } from '@evalmany/core';
import { optionNames, rejectUnknownKeys } from '@evalmany/core/internal';
import { canonicalJson, misuseError, sha256Hex } from '@evalmany/core/util';
import { type Conversation, readConversation } from './conversation.js';
import { decisionClientOf } from './decision-run.js';
import {
  askJudge,
  checkFunction,
  checkModel,
  checkName,
  type JudgeRecorder,
  type JudgeSetup,
  judgeRecorder,
} from './engine.js';
import { checkPickers, defaultText, type JudgeOptions, referenceFrom, textFrom } from './judge.js';
import { temperatureOption } from './options.js';
import { parseGrade, replyUnreadable } from './reply.js';
import { decisionStepScorer, type StepsPolicy } from './steps-decisions.js';
import {
  frozenSteps,
  gradeInBands,
  type ScoreBand,
  scoreBands,
  stepsStrict,
  stepsText,
  stepsThreshold,
} from './steps-options.js';
import { type JudgeTemplate, renderTemplate } from './template.js';
import { conversationStepsV1, stepsV1 } from './templates.js';

/** Score controls shared by output and conversation step judges. */
export interface StepsOptions {
  /** Exactly one of model or decisions must grade. */
  model?: ModelClient | undefined;
  /** Probability-weighted grading through the core decision port. Default: none. */
  decisions?: DecisionClient | undefined;
  /** Reviewed, frozen steps. Nonempty, ordered, nonblank strings; copied at creation. */
  steps: readonly string[];
  /** Inclusive, disjoint integer ranges from 1 through 10. Default: no restriction. */
  scoreBands?: readonly ScoreBand[] | undefined;
  /** A number from 0 to 1. Default: 0.5. Strict mode overrides it with 1. */
  threshold?: number | undefined;
  /** Only grade 10 (the modal level with decisions) scores 1. Default: false. */
  strict?: boolean | undefined;
  /** Default: the grading template id. */
  name?: string | undefined;
  /** A number from 0 to 2. Default: no request field. */
  temperature?: number | undefined;
}

export type StepsJudgeOptions<I = unknown, O = unknown, E = unknown> = StepsOptions &
  Pick<JudgeOptions<I, O, E>, 'input' | 'output' | 'expected' | 'context'>;

export interface ConversationStepsJudgeOptions<O = Conversation> extends StepsOptions {
  /** Select a complete conversation. Default: the task output. */
  output?: ((output: O) => Conversation | undefined) | undefined;
}

const COMMON = {
  model: true,
  decisions: true,
  steps: true,
  scoreBands: true,
  threshold: true,
  strict: true,
  name: true,
  temperature: true,
} as const;
const OUTPUT_OPTIONS = optionNames<StepsJudgeOptions>({
  ...COMMON,
  input: true,
  output: true,
  expected: true,
  context: true,
});
const CONVERSATION_OPTIONS = optionNames<ConversationStepsJudgeOptions>({
  ...COMMON,
  output: true,
});

/** Grades one output with a fixed policy. It never generates steps during an eval. */
export function stepsJudge<I = unknown, O = unknown, E = unknown>(
  options: StepsJudgeOptions<I, O, E>,
): Scorer<I, O, E> {
  const who = 'stepsJudge';
  rejectUnknownKeys(who, options, OUTPUT_OPTIONS);
  const fixed = policy(who, options);
  checkPickers(who, options);
  const reference = referenceFrom(who, options, false);
  const { input, output, context } = options;
  return stepScorer<I, O, E>(options, stepsV1, fixed, (evalCase, result) => ({
    input: input
      ? textFrom(who, 'input', input(evalCase.input), evalCase.id)
      : defaultText(who, 'input', evalCase.input, evalCase.id),
    output: output
      ? textFrom(who, 'output', output(result), evalCase.id)
      : defaultText(who, 'output', result, evalCase.id),
    expected: reference(evalCase) ?? '(none)',
    context: context ? textFrom(who, 'context', context(evalCase, result), evalCase.id) : '(none)',
  }));
}

/** Grades every assistant decision of a complete Conversation against the same frozen steps. */
export function conversationStepsJudge<O = Conversation>(
  options: ConversationStepsJudgeOptions<O>,
): Scorer<unknown, O, unknown> {
  const who = 'conversationStepsJudge';
  rejectUnknownKeys(who, options, CONVERSATION_OPTIONS);
  const fixed = policy(who, options);
  checkFunction(who, 'output', options.output);
  const { output } = options;
  return stepScorer<unknown, O, unknown>(
    options,
    conversationStepsV1,
    fixed,
    (evalCase, result) => {
      const read = readConversation(output ? output(result) : result);
      if ('reason' in read)
        throw misuseError(`${who}: invalid conversation for case ${evalCase.id}: ${read.reason}`);
      return { output: read.text };
    },
  );
}

function policy(who: string, options: StepsOptions): StepsPolicy {
  checkName(who, options.name);
  if (options.name !== undefined) stepsText(who, 'name', options.name);
  if ((options.model === undefined) === (options.decisions === undefined))
    throw new TypeError(`${who}: supply exactly one of model or decisions`);
  if (options.decisions === undefined) checkModel(who, options.model);
  else {
    decisionClientOf(options.decisions, `${who}: decisions`);
    if (options.temperature !== undefined)
      throw new TypeError(`${who}: temperature is only valid with model`);
  }
  temperatureOption(who, options.temperature);
  const steps = frozenSteps(who, options.steps);
  const bands = scoreBands(who, options.scoreBands);
  const threshold = stepsThreshold(who, options.threshold);
  const strict = stepsStrict(who, options.strict);
  if (strict && !gradeInBands(10, bands))
    throw new RangeError(`${who}: strict requires scoreBands to include grade 10`);
  if (
    options.decisions !== undefined &&
    bands.length > 0 &&
    bands.reduce((count, band) => count + band.max - band.min + 1, 0) < 2
  )
    throw new RangeError(
      `${who}: scoreBands must permit at least two grades with decisions, got ${canonicalJson(bands)}`,
    );
  return {
    rubric: canonicalJson({ steps, scoreBands: bands }),
    stepsJson: canonicalJson(steps),
    bands,
    threshold: strict ? 1 : threshold,
    strict,
  };
}

function stepScorer<I, O, E>(
  options: StepsOptions,
  template: JudgeTemplate,
  fixed: StepsPolicy,
  evidence: (evalCase: EvalCase<I, E>, output: O) => Record<string, string>,
): Scorer<I, O, E> {
  if (options.decisions !== undefined)
    return decisionStepScorer(options.decisions, template, fixed, options.name, evidence);
  const model = options.model;
  if (model === undefined) throw new TypeError('stepsJudge: model is required');
  const { threshold, strict, bands, stepsJson } = fixed;
  const setup: JudgeSetup = {
    model,
    template,
    temperature: options.temperature,
    promptSource: 'built-in',
    evidenceRule: template.id === 'steps' ? 'canonical-json' : 'conversation@1',
    classifier: undefined,
  };
  let recorded: Promise<JudgeRecorder> | undefined;
  async function record(system: string, replyModel: string) {
    recorded ??= sha256Hex(stepsJson).then((hex) =>
      judgeRecorder(setup, { stepsHash: `sha256:${hex}`, scoreBands: bands, threshold, strict }),
    );
    return (await recorded)(system, replyModel);
  }
  return {
    name: options.name ?? template.id,
    version: `${template.id}@${template.version}:reply`,
    async score({
      evalCase,
      output,
      ctx,
    }: {
      evalCase: EvalCase<I, E>;
      output: O;
      ctx: TrialContext;
    }) {
      const prompt = renderTemplate(template, {
        rubric: fixed.rubric,
        ...evidence(evalCase, output),
      });
      const reply = await askJudge(setup, prompt, ctx);
      const { grade, reason } = parseGrade(reply);
      if (!gradeInBands(grade, bands))
        throw replyUnreadable('judge', `grade ${grade} is outside scoreBands`);
      const value = strict ? Number(grade === 10) : (grade - 1) / 9;
      const judge = await record(prompt.system, reply.model);
      ctx.signal.throwIfAborted();
      return {
        value,
        pass: value >= threshold,
        reason,
        data: { grade, judge },
      };
    },
  };
}
