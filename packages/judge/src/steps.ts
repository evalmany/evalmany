import type { EvalCase, ModelClient, Scorer, TrialContext } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { canonicalJson, misuseError, sha256Hex } from '@trialkit/core/util';
import { type Conversation, readConversation } from './conversation.js';
import {
  askJudge,
  checkFunction,
  checkModel,
  checkName,
  type JudgeRecorder,
  type JudgeSetup,
  judgeRecorder,
} from './engine.js';
import { checkOptions, defaultText, type JudgeOptions, referenceFrom, textFrom } from './judge.js';
import { temperatureOption } from './options.js';
import { parseGrade, replyUnreadable } from './reply.js';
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
  model: ModelClient;
  /** Reviewed, frozen steps. Nonempty, ordered, nonblank strings; copied at creation. */
  steps: readonly string[];
  /** Inclusive, disjoint integer ranges from 1 through 10. Default: no restriction. */
  scoreBands?: readonly ScoreBand[] | undefined;
  /** A number from 0 to 1. Default: 0.5. Strict mode overrides it with 1. */
  threshold?: number | undefined;
  /** Only grade 10 scores 1; all other grades score 0. Default: false. */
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
  const picked = { ...options, rubric: fixed.rubric };
  checkOptions(who, picked, undefined, undefined);
  const reference = referenceFrom(who, picked, false);
  const { input, output, context } = options;
  return stepScorer<I, O, E>(options, stepsV1, fixed, (evalCase, result) =>
    renderTemplate(stepsV1, {
      rubric: fixed.rubric,
      input: input
        ? textFrom(who, 'input', input(evalCase.input), evalCase.id)
        : defaultText(who, 'input', evalCase.input, evalCase.id),
      output: output
        ? textFrom(who, 'output', output(result), evalCase.id)
        : defaultText(who, 'output', result, evalCase.id),
      expected: reference(evalCase) ?? '(none)',
      context: context
        ? textFrom(who, 'context', context(evalCase, result), evalCase.id)
        : '(none)',
    }),
  );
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
      return renderTemplate(conversationStepsV1, { rubric: fixed.rubric, output: read.text });
    },
  );
}

interface Policy {
  rubric: string;
  stepsJson: string;
  bands: readonly Readonly<ScoreBand>[];
  threshold: number;
  strict: boolean;
}

function policy(who: string, options: StepsOptions): Policy {
  checkName(who, options.name);
  if (options.name !== undefined) stepsText(who, 'name', options.name);
  checkModel(who, options.model);
  temperatureOption(who, options.temperature);
  const steps = frozenSteps(who, options.steps);
  const bands = scoreBands(who, options.scoreBands);
  const threshold = stepsThreshold(who, options.threshold);
  const strict = stepsStrict(who, options.strict);
  if (strict && !gradeInBands(10, bands))
    throw new RangeError(`${who}: strict requires scoreBands to include grade 10`);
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
  fixed: Policy,
  render: (evalCase: EvalCase<I, E>, output: O) => { system: string; user: string },
): Scorer<I, O, E> {
  const { threshold, strict, bands, stepsJson } = fixed;
  const setup: JudgeSetup = {
    model: options.model,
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
    version: `${template.id}@${template.version}`,
    async score({
      evalCase,
      output,
      ctx,
    }: {
      evalCase: EvalCase<I, E>;
      output: O;
      ctx: TrialContext;
    }) {
      const prompt = render(evalCase, output);
      const reply = await askJudge(setup, prompt, ctx);
      const { grade, reason } = parseGrade(reply);
      if (!gradeInBands(grade, bands))
        throw replyUnreadable('judge', `grade ${grade} is outside scoreBands`);
      const value = strict ? Number(grade === 10) : (grade - 1) / 9;
      return {
        value,
        pass: value >= threshold,
        reason,
        data: { grade, judge: await record(prompt.system, reply.model) },
      };
    },
  };
}
