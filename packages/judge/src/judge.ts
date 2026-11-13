import type { EvalCase, ModelClient, ModelReply, ModelRequest, Scorer } from '@trialkit/core';
import {
  canonicalJson,
  describeValue,
  isPlainObject,
  misuseError,
  sha256Hex,
  trimText,
} from '@trialkit/core/util';
import {
  isModelClient,
  modelCallFailed,
  parseChoice,
  parseVerdict,
  temperatureOption,
} from './reply.js';
import {
  checkLabel,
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
/**
 * How the text of a non-string input or output comes about when the judge has no picker for it.
 * The judge records it in its settings, so that a change of the rule shows in `settingsHash`.
 */
const EVIDENCE = 'canonical-json';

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
   * The input that the judge sees, picked from the input of the case. Default: the case input. A
   * string stays as it is; any other value becomes canonical JSON (sorted keys). Misuse ends the
   * trial in `error` before the model call: a `null`, `undefined` or unrenderable input without a
   * picker, and a picker that returns `undefined` or a non-string.
   */
  input?: (input: I) => string | undefined;
  /**
   * The text that the judge grades, picked from the output. Default: the output, written as for
   * `input`. Misuse ends the trial in `error` before the model call: a `null`, `undefined` or
   * unrenderable output without a picker, and a picker that returns `undefined` or a non-string.
   */
  output?: (output: O) => string | undefined;
  /**
   * The background that the output is checked against, for example the sources that a retrieval
   * found. The prompt shows it in a `<context>` tag, apart from the output, so the judge does not
   * grade it. It gets the case and the output of the task. Default: none, and the prompt has no
   * context. A result that is `undefined` or not a string is misuse and ends the trial in `error`.
   * The score records the template version (`rubric@2`), and the prompt hash covers the text that
   * explains the context.
   */
  context?: (evalCase: EvalCase<I, E>, output: O) => string | undefined;
  /**
   * The reference answer: a string for every case, or a function of the `expected` of the case. The
   * function is not called for a case whose `expected` is `undefined` or `null`: `null` means no
   * reference. A result that is `undefined` or not a string is misuse and ends the trial in
   * `error`. Default: the `expected` of the case when it is a string. Any other value is not sent:
   * the judge shows `(none)`.
   */
  expected?: string | ((expected: E) => string | undefined);
  /**
   * A number from 0 to 2. Default: none, so the request has no `temperature` and the model uses its
   * own (a reasoning model such as gpt-5 rejects `temperature: 0`).
   */
  temperature?: number;
}

/** A process judge always grades recorded spans, not an output picker or separate context. */
export type TrajectoryJudgeOptions<E = unknown, I = unknown> = Pick<
  JudgeOptions<I, unknown, E>,
  'model' | 'rubric' | 'name' | 'template' | 'input' | 'expected' | 'temperature'
>;

export interface ClassifierJudgeOptions<I, O, E> extends JudgeOptions<I, O, E> {
  /** The labels that the judge can pick, each with its score from 0 to 1. */
  choices: Readonly<Record<string, number>>;
  /** Pure label rule, resolved once per label at creation. Default: score at least 0.5. */
  pass?: (label: string) => boolean;
}

/** What a judge takes from a reply. */
interface Reading {
  value: number;
  pass: boolean;
  reason: string;
  label?: string;
}

/** The labels of a classifier with their scores, and the rule that tells which labels pass. */
interface ClassifierSetup {
  scores: ReadonlyMap<string, number>;
  pass: ((label: string) => boolean) | undefined;
}

/** A classifier after its `pass` rule ran once for each label. */
interface ResolvedClassifier {
  scores: ReadonlyMap<string, number>;
  passByLabel: Readonly<Record<string, boolean>>;
}

interface Setup {
  /** The name of the public function, for error messages. */
  judge: 'rubricJudge' | 'classifierJudge' | 'trajectoryJudge';
  name: string;
  template: JudgeTemplate;
  /** The placeholder values that are the same for every case. */
  vars: TemplateVars;
  /** Only a classifier has it. A judge without it reads `{ reason, pass }` replies. */
  classifier?: ClassifierSetup;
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
  });
}

/** Grades the ordered recorded trajectory with the rubric judge's strict verdict pipeline. */
export function trajectoryJudge<I = unknown, O = unknown, E = unknown>(
  options: TrajectoryJudgeOptions<E, I>,
): Scorer<I, O, E> {
  const selected: JudgeOptions<I, string, E> = { model: options.model, rubric: options.rubric };
  if (options.name !== undefined) selected.name = options.name;
  if (options.input !== undefined) selected.input = options.input;
  if (options.expected !== undefined) selected.expected = options.expected;
  if (options.temperature !== undefined) selected.temperature = options.temperature;
  const judge = judgeScorer(selected, {
    judge: 'trajectoryJudge',
    name: options.name ?? 'trajectory',
    template: templateFor('trajectoryJudge', options.template ?? trajectoryV1, 'verdict'),
    vars: { rubric: rubricText('trajectoryJudge', options.rubric) },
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
  return judgeScorer(options, {
    judge: 'classifierJudge',
    name: options.name ?? 'classifier',
    template: templateFor(
      'classifierJudge',
      options.template ?? (options.context === undefined ? classifierV1 : classifierV2),
      'choice',
    ),
    classifier: { scores, pass: options.pass },
    vars: {
      rubric: rubricText('classifierJudge', options.rubric),
      choices: Array.from(scores.keys(), (label) => `- ${JSON.stringify(label)}`).join('\n'),
    },
  });
}

/** Strings stay unchanged; every other default must be non-null canonical JSON. */
function defaultText(
  judge: string,
  picker: 'input' | 'output',
  value: unknown,
  caseId: string,
): string {
  if (typeof value === 'string') return value;
  try {
    if (value === undefined || value === null) throw new TypeError('the value is absent');
    return canonicalJson(value);
  } catch (cause) {
    throw misuseError(
      `${judge}: cannot render the ${picker} for case ${caseId}; add an explicit ${picker} picker`,
      { cause },
    );
  }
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
  if (typeof text !== 'string') {
    throw misuseError(
      `${judge}: the ${picker} picker must return a string for case ${caseId}, got ${describeValue(text)}`,
    );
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
    evalCase.expected === undefined || evalCase.expected === null
      ? undefined
      : textFrom(judge, 'expected', expected(evalCase.expected), evalCase.id);
}

/** Throws a TypeError when the option is set and is not a function. */
function checkFunction(judge: string, option: string, value: unknown): void {
  if (value !== undefined && typeof value !== 'function') {
    throw new TypeError(`${judge}: ${option} must be a function, got ${describeValue(value)}`);
  }
}

/**
 * Checks the types of the options, so that a bad option throws when the judge is made. `pass` is
 * the rule of a classifier; another judge has none.
 */
function checkOptions<I, O, E>(judge: string, options: JudgeOptions<I, O, E>, pass: unknown): void {
  const { name, model, input, output, expected, context } = options;
  if (name !== undefined && (typeof name !== 'string' || name === '')) {
    throw new TypeError(`${judge}: name must be a non-empty string, got ${describeValue(name)}`);
  }
  if (!isModelClient(model)) {
    throw new TypeError(
      `${judge}: model must be a ModelClient (an id and a generate function), got ${describeValue(model)}`,
    );
  }
  checkFunction(judge, 'input', input);
  checkFunction(judge, 'output', output);
  checkFunction(judge, 'context', context);
  checkFunction(judge, 'pass', pass);
  if (expected !== undefined && typeof expected !== 'string' && typeof expected !== 'function') {
    throw new TypeError(
      `${judge}: expected must be a string or a function, got ${describeValue(expected)}`,
    );
  }
}

function judgeScorer<I, O, E>(options: JudgeOptions<I, O, E>, setup: Setup): Scorer<I, O, E> {
  const { judge, name, template, vars, classifier } = setup;
  checkOptions(judge, options, classifier?.pass);
  const { model, temperature, input, output, context } = options;
  temperatureOption(judge, temperature);
  checkContextPlaceholder(judge, template, context);
  checkExpectedOption(judge, template, options.expected);
  checkFixedLabels(judge, template, classifier?.scores);
  const reference = referenceFrom(judge, options);
  // The pass rule is code of the caller, so it runs after every check that needs none of it.
  const resolved = classifier && {
    scores: classifier.scores,
    passByLabel: resolvePassByLabel(classifier.scores, classifier.pass),
  };
  const settings = {
    temperature: temperature ?? null,
    evidence: EVIDENCE,
    ...(resolved && {
      choices: Object.freeze(Object.fromEntries(resolved.scores)),
      passByLabel: resolved.passByLabel,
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
    async score({ evalCase, output: result, ctx }) {
      const expected = reference(evalCase);
      if (
        template.requires?.includes('expected') &&
        (expected === undefined || trimText(expected) === '')
      ) {
        throw misuseError(
          `${judge}: template ${templateName} requires a nonblank expected reference for case ${evalCase.id}`,
        );
      }
      const prompt = renderTemplate(template, {
        ...vars,
        input: input
          ? textFrom(judge, 'input', input(evalCase.input), evalCase.id)
          : defaultText(judge, 'input', evalCase.input, evalCase.id),
        output: output
          ? textFrom(judge, 'output', output(result), evalCase.id)
          : defaultText(judge, 'output', result, evalCase.id),
        expected: expected ?? NO_EXPECTED,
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
      const { label, ...score } = readReply(reply, resolved);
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

/**
 * The `context` option and the `{{context}}` placeholder go together. One without the other
 * loses text or leaves a hole.
 */
function checkContextPlaceholder(judge: string, template: JudgeTemplate, context: unknown): void {
  const shown = hasPlaceholder(template, 'context');
  const id = `${template.id}@${template.version}`;
  if (judge === 'trajectoryJudge' && shown) {
    throw new TypeError(
      `${judge}: template ${id} has {{context}}, but this judge does not accept a context option. Use a verdict template without {{context}}, for example trajectoryV1`,
    );
  }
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
  if (typeof rubric !== 'string' || trimText(rubric) === '') {
    throw new TypeError(
      `${judge}: rubric must be a non-empty string, got ${describeValue(rubric)}`,
    );
  }
  return rubric;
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
    checkLabel('classifierJudge', label);
    if (!(typeof score === 'number' && score >= 0 && score <= 1)) {
      throw new RangeError(
        `classifierJudge: the score of ${describeValue(label)} must be from 0 to 1, got ${describeValue(score)}`,
      );
    }
    scores.set(label, score);
  }
  return scores;
}

function checkExpectedOption(judge: string, template: JudgeTemplate, expected: unknown): void {
  const id = `${template.id}@${template.version}`;
  if (expected !== undefined && !hasPlaceholder(template, 'expected')) {
    throw new TypeError(
      `${judge}: template ${id} has no {{expected}} placeholder, so the expected option has no effect`,
    );
  }
  if (
    template.requires?.includes('expected') &&
    typeof expected === 'string' &&
    trimText(expected) === ''
  ) {
    throw new TypeError(`${judge}: template ${id} requires a nonblank expected reference`);
  }
}

function checkFixedLabels(
  judge: string,
  template: JudgeTemplate,
  scores: ReadonlyMap<string, number> | undefined,
): void {
  const fixed = template.labels;
  if (fixed === undefined || fixed.length === 0) return;
  const actual = Array.from(scores?.keys() ?? []);
  if (actual.length !== fixed.length || actual.some((label, index) => label !== fixed[index])) {
    throw new TypeError(
      `${judge}: template ${template.id}@${template.version} requires labels ${describeValue(fixed)} in that order`,
    );
  }
}

/** Asks the `pass` rule about every label once. Without a rule, a label passes at a score of 0.5. */
function resolvePassByLabel(
  scores: ReadonlyMap<string, number>,
  pass: ((label: string) => boolean) | undefined,
): Readonly<Record<string, boolean>> {
  const passed: Record<string, boolean> = Object.create(null);
  for (const [label, score] of scores) {
    const value = pass === undefined ? score >= PASS_THRESHOLD : pass(label);
    if (typeof value !== 'boolean') {
      throw new TypeError(
        `classifierJudge: pass must return a boolean for label ${describeValue(label)}, got ${describeValue(value)}`,
      );
    }
    passed[label] = value;
  }
  return Object.freeze(passed);
}
