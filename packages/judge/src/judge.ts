import type { EvalCase, ModelClient, ModelReply, ModelRequest, Scorer } from '@trialkit/core';
import { describeValue, isPlainObject, misuseError, sha256Hex } from '@trialkit/core/util';
import { modelCallFailed, parseChoice, parseVerdict } from './reply.js';
import {
  hasPlaceholder,
  type JudgeTemplate,
  loadTemplate,
  renderTemplate,
  type TemplateOutput,
  type TemplateVars,
} from './template.js';
import { classifierV1, classifierV2, rubricV1, rubricV2, trajectoryV1 } from './templates.js';
import { trajectoryText } from './trajectory.js';

/** What the prompt shows when a case has no reference answer. */
const NO_EXPECTED = '(none)';
const PASS_THRESHOLD = 0.5;
const MAX_TEMPERATURE = 2;

export interface JudgeOptions<I, O, E> {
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
  /**
   * Default: `rubric.v1` for a rubric judge, `classifier.v1` for a classifier; with a `context`
   * option, `rubric.v2` or `classifier.v2`. A template must have the placeholder `{{context}}`
   * exactly when you set `context`, else the judge throws when it is made.
   */
  template?: JudgeTemplate;
  /**
   * The input that the judge sees, picked from the input of the case. Default: the case input; a
   * non-string becomes JSON. An `undefined` result ends the trial in `error`.
   */
  input?: (input: I) => string | undefined;
  /**
   * The text that the judge grades, picked from the output. Default: the output; a non-string
   * becomes JSON. An `undefined` result ends the trial in `error`.
   */
  output?: (output: O) => string | undefined;
  /**
   * The background that the output is checked against, for example the sources that a retrieval
   * found. The prompt shows it in a `<context>` tag, apart from the output, so the judge does not
   * grade it. It gets the case and the output of the task. Default: none, and the prompt has no
   * context. An `undefined` result ends the trial in `error`. The score records the template
   * version (`rubric@2`), and the prompt hash covers the text that explains the context.
   */
  context?: (evalCase: EvalCase<I, E>, output: O) => string | undefined;
  /**
   * The reference answer: a string for every case, or a function of the `expected` of the case. The
   * function is not called for a case without `expected`, and an `undefined` result ends the trial
   * in `error`. Default: the `expected` of the case when it is a string. A value that is not a
   * string is not sent: the judge shows `(none)`.
   */
  expected?: string | ((expected: E) => string | undefined);
  /**
   * A number from 0 to 2. Default: none, so the request has no `temperature` and the model uses its
   * own (a reasoning model such as gpt-5 rejects `temperature: 0`).
   */
  temperature?: number;
}

/** A process judge always grades recorded spans, not an output picker or separate context. */
export type TrajectoryJudgeOptions<E = unknown> = Pick<
  JudgeOptions<unknown, unknown, E>,
  'model' | 'rubric' | 'name' | 'expected' | 'temperature'
>;

export interface ClassifierJudgeOptions<I, O, E> extends JudgeOptions<I, O, E> {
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
  /** The name of the public function, for error messages. */
  judge: 'rubricJudge' | 'classifierJudge' | 'trajectoryJudge';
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
 * JSON throws, and so does a model call that fails (the error is wrapped, see `modelCallFailed`):
 * the trial ends in `error`, never in `pass` or `fail`.
 */
export function rubricJudge<I = unknown, O = unknown, E = unknown>(
  options: JudgeOptions<I, O, E>,
): Scorer<I, O, E> {
  return judgeScorer(options, {
    judge: 'rubricJudge',
    name: options.name ?? 'rubric',
    template: templateFor(
      'rubricJudge',
      options.template ?? (options.context === undefined ? rubricV1 : rubricV2),
      'verdict',
    ),
    vars: { rubric: rubricText('rubricJudge', options.rubric) },
    read(reply) {
      const { reason, pass } = parseVerdict(reply);
      return { value: pass ? 1 : 0, pass, reason };
    },
  });
}

/** Grades the ordered recorded trajectory with the rubric judge's strict verdict pipeline. */
export function trajectoryJudge<I = unknown, O = unknown, E = unknown>(
  options: TrajectoryJudgeOptions<E>,
): Scorer<I, O, E> {
  if (options.name !== undefined && (typeof options.name !== 'string' || options.name === '')) {
    throw new TypeError(
      `trajectoryJudge: name must be a non-empty string, got ${describeValue(options.name)}`,
    );
  }
  const selected: JudgeOptions<I, string, E> = { model: options.model, rubric: options.rubric };
  if (options.expected !== undefined) selected.expected = options.expected;
  if (options.temperature !== undefined) selected.temperature = options.temperature;
  const judge = judgeScorer(selected, {
    judge: 'trajectoryJudge',
    name: options.name ?? 'trajectory',
    template: templateFor('trajectoryJudge', trajectoryV1, 'verdict'),
    vars: { rubric: rubricText('trajectoryJudge', options.rubric) },
    read(reply) {
      const { reason, pass } = parseVerdict(reply);
      return { value: pass ? 1 : 0, pass, reason };
    },
  });
  return {
    name: judge.name,
    version: judge.version,
    score(args) {
      return judge.score({ ...args, output: trajectoryText(judge.name, args.spans) });
    },
  };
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
  checkFunction('classifierJudge', 'pass', options.pass);
  return judgeScorer(options, {
    judge: 'classifierJudge',
    name: options.name ?? 'classifier',
    template: templateFor(
      'classifierJudge',
      options.template ?? (options.context === undefined ? classifierV1 : classifierV2),
      'choice',
    ),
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

/** A string stays as it is. Any other value becomes its JSON text. */
function asText(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
}

/**
 * The text that a picker returned. `undefined` is a mistake in the picker, or in the dataset for a
 * case that lacks what the picker reads, so it throws `misuseError`: the trial ends in `error`.
 */
function textFrom(
  judge: string,
  picker: 'input' | 'output' | 'expected' | 'context',
  text: string | undefined,
  caseId: string,
): string {
  if (text === undefined) {
    throw misuseError(`${judge}: the ${picker} picker returned undefined for case ${caseId}`);
  }
  return text;
}

/**
 * The reference answer of a case. A string `expected` option is the same for every case, also for
 * a case without `expected`. Without the option, a string `expected` of the case is the reference.
 */
function referenceFrom<I, O, E>(
  judge: string,
  options: JudgeOptions<I, O, E>,
): (evalCase: EvalCase<I, E>) => string | undefined {
  const { expected } = options;
  if (typeof expected === 'string') return () => expected;
  if (expected === undefined) {
    return (evalCase) => (typeof evalCase.expected === 'string' ? evalCase.expected : undefined);
  }
  return (evalCase) =>
    evalCase.expected === undefined
      ? undefined
      : textFrom(judge, 'expected', expected(evalCase.expected), evalCase.id);
}

/** Throws a TypeError when the option is set and is not a function. */
function checkFunction(judge: string, option: string, value: unknown): void {
  if (value !== undefined && typeof value !== 'function') {
    throw new TypeError(`${judge}: ${option} must be a function, got ${describeValue(value)}`);
  }
}

function isModelClient(value: unknown): value is ModelClient {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'generate' in value &&
    typeof value.generate === 'function'
  );
}

/** Checks the types of the options, so that a bad option throws when the judge is made. */
function checkOptions<I, O, E>(judge: string, options: JudgeOptions<I, O, E>): void {
  const { name, model, input, output, expected, context } = options;
  if (name !== undefined && typeof name !== 'string') {
    throw new TypeError(`${judge}: name must be a string, got ${describeValue(name)}`);
  }
  if (!isModelClient(model)) {
    throw new TypeError(
      `${judge}: model must be a ModelClient (an id and a generate function), got ${describeValue(model)}`,
    );
  }
  checkFunction(judge, 'input', input);
  checkFunction(judge, 'output', output);
  checkFunction(judge, 'context', context);
  if (expected !== undefined && typeof expected !== 'string' && typeof expected !== 'function') {
    throw new TypeError(
      `${judge}: expected must be a string or a function, got ${describeValue(expected)}`,
    );
  }
}

function judgeScorer<I, O, E>(options: JudgeOptions<I, O, E>, setup: Setup): Scorer<I, O, E> {
  const { judge, name, template, vars, read } = setup;
  checkOptions(judge, options);
  const { model, temperature, input = asText, output = asText, context } = options;
  checkTemperature(judge, temperature);
  checkContextPlaceholder(judge, template, context);
  const reference = referenceFrom(judge, options);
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
    async score({ evalCase, output: result, ctx }) {
      const prompt = renderTemplate(template, {
        ...vars,
        input: textFrom(judge, 'input', input(evalCase.input), evalCase.id),
        output: textFrom(judge, 'output', output(result), evalCase.id),
        expected: reference(evalCase) ?? NO_EXPECTED,
        ...(context && {
          context: textFrom(judge, 'context', context(evalCase, result), evalCase.id),
        }),
      });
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
      const { label, ...score } = read(reply);
      return {
        ...score,
        data: {
          judge: {
            model: model.id,
            replyModel: reply.model,
            template: templateName,
            promptHash: await hashOf(prompt.system),
          },
          ...(label !== undefined && { label }),
        },
      };
    },
  };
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
    throw modelCallFailed(error);
  }
}

/**
 * The `context` option and the `{{context}}` placeholder go together. One without the other
 * loses text or leaves a hole.
 */
function checkContextPlaceholder(judge: string, template: JudgeTemplate, context: unknown): void {
  const shown = hasPlaceholder(template, 'context');
  const id = `${template.id}@${template.version}`;
  if (context !== undefined && !shown) {
    throw new TypeError(
      `${judge}: template ${id} has no {{context}} placeholder, so the context option has no effect. Use a template with {{context}}, for example rubricV2 or classifierV2`,
    );
  }
  if (context === undefined && shown) {
    throw new TypeError(`${judge}: template ${id} has {{context}}, so set the context option`);
  }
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
    throw new TypeError(
      `${judge}: rubric must be a non-empty string, got ${describeValue(rubric)}`,
    );
  }
  return rubric;
}

/** A number from 0 to 2 (NaN and Infinity are out), or nothing: the request then has none. */
function checkTemperature(judge: string, temperature: unknown): void {
  if (temperature === undefined) return;
  if (!(typeof temperature === 'number' && temperature >= 0 && temperature <= MAX_TEMPERATURE)) {
    throw new RangeError(
      `${judge}: temperature must be a number from 0 to ${MAX_TEMPERATURE}, got ${describeValue(temperature)}`,
    );
  }
}

/** A Map, so a label such as `constructor` is never a property of Object.prototype. */
function readChoices(choices: unknown): ReadonlyMap<string, number> {
  if (!isPlainObject(choices)) {
    throw new TypeError(
      `classifierJudge: choices must map each label to a score, got ${describeValue(choices)}`,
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
        `classifierJudge: the score of ${describeValue(label)} must be from 0 to 1, got ${describeValue(score)}`,
      );
    }
    scores.set(label, score);
  }
  return scores;
}
