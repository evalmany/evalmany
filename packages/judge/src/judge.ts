import type { EvalCase, ModelClient, Scorer } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import {
  canonicalJson,
  describeValue,
  isPlainObject,
  misuseError,
  trimText,
} from '@trialkit/core/util';
import {
  checkFunction,
  checkModel,
  checkName,
  choicesText,
  type ResolvedClassifier,
  refusePairwise,
  resolvePassByLabel,
  rubricText,
  runJudge,
} from './engine.js';
import { checkWellFormed, temperatureOption } from './options.js';
import {
  checkLabel,
  hasPlaceholder,
  type JudgeTemplate,
  loadTemplate,
  renderTemplate,
  type TemplateOutput,
  type TemplateVars,
} from './template.js';
import {
  classifierContextV1,
  classifierMatchesV1,
  classifierMatchV1,
  classifierV1,
  rubricContextV1,
  rubricV1,
  trajectoryV1,
} from './templates.js';
import { trajectoryText } from './trajectory.js';

/** What the prompt shows when a case has no reference answer. */
const NO_EXPECTED = '(none)';
/**
 * How the text of a non-string input or output comes about when the judge has no picker for it.
 * The judge records it in its settings, so that a change of the rule shows in `settingsHash`.
 */
const EVIDENCE = 'canonical-json';

export interface JudgeOptions<I, O, E> {
  /** Scorer name. Default: `rubric`, `classifier`, or `trajectory`. */
  name?: string | undefined;
  /** The model that judges. Each score records its `id`. */
  model: ModelClient;
  /**
   * The criteria, in plain words. A rubric judge passes an output that meets all of it. A
   * classifier uses it to tell what each label means. It goes into the system prompt, so a change
   * shows in `promptHash`.
   */
  rubric: string;
  /**
   * Default: `rubricV1`, `classifierV1`, or `trajectoryV1` (`rubricContextV1` or `classifierContextV1` with
   * `context`). Omit with `match`. Otherwise `{{context}}` and `context` go together. Rejects metric
   * templates (use `metricJudge`) and pairwise templates (use `pairwiseJudge`).
   */
  template?: JudgeTemplate | undefined;
  /**
   * The input that the judge sees, picked from the input of the case. Default: the case input. A
   * string stays as it is; any other value becomes canonical JSON (sorted keys). Misuse ends the
   * trial in `error` before the model call: a `null`, `undefined` or unrenderable input without a
   * picker, and a picker that returns `undefined` or a non-string.
   */
  input?: ((input: I) => string | undefined) | undefined;
  /**
   * The text that the judge grades, picked from the output. Default: the output, written as for
   * `input`. Misuse ends the trial in `error` before the model call: a `null`, `undefined` or
   * unrenderable output without a picker, and a picker that returns `undefined` or a non-string.
   */
  output?: ((output: O) => string | undefined) | undefined;
  /**
   * The background that the output is checked against, for example the sources that a retrieval
   * found. The prompt shows it in a `<context>` tag, apart from the output, so the judge does not
   * grade it. It gets the case and the output of the task. Default: none, and the prompt has no
   * context. A result that is `undefined` or not a string is misuse and ends the trial in `error`.
   * The score records the template version (`rubric-context@1`), and the prompt hash covers the text that
   * explains the context.
   */
  context?: ((evalCase: EvalCase<I, E>, output: O) => string | undefined) | undefined;
  /**
   * The reference answer: a string for every case, or a function of the `expected` of the case. The
   * function is not called for a case whose `expected` is `undefined` or `null`: `null` means no
   * reference. A result that is `undefined` or not a string is misuse and ends the trial in
   * `error`. Default: the `expected` of the case when it is a string. Any other value is not sent:
   * the judge shows `(none)`.
   */
  expected?: string | ((expected: E) => string | undefined) | undefined;
  /**
   * A number from 0 to 2. Default: none, so the request has no `temperature` and the model uses its
   * own (a reasoning model such as gpt-5 rejects `temperature: 0`).
   */
  temperature?: number | undefined;
}

/** A process judge always grades recorded spans, not an output picker or separate context. */
export type TrajectoryJudgeOptions<I = unknown, E = unknown> = Pick<
  JudgeOptions<I, unknown, E>,
  'model' | 'rubric' | 'name' | 'template' | 'input' | 'expected' | 'temperature'
>;

export interface ClassifierJudgeOptions<I, O, E> extends JudgeOptions<I, O, E> {
  /** The labels that the judge can pick, each with its score from 0 to 1. */
  choices: Readonly<Record<string, number>>;
  /**
   * Find at most `one` or `all` supported labels with evidence quotes. Either allows no match.
   * Default: pick exactly one label, even if it is only the closest fit.
   */
  match?: 'one' | 'all' | undefined;
  /** Pure label rule, resolved once per label at creation. Default: score at least 0.5. */
  passLabel?: ((label: string) => boolean) | undefined;
  /**
   * Select acceptable labels from a case's `expected`; missing expected or invalid labels are
   * misuse before the model call. Cannot be used with `passLabel`. The selection is not sent.
   * With `match: 'all'` require the exact set. With either `match` mode, `[]` expects no match.
   */
  expectedLabels?: ((expected: E) => string | readonly string[] | undefined) | undefined;
}

const RUBRIC_OPTIONS = optionNames<JudgeOptions<unknown, unknown, unknown>>({
  name: true,
  model: true,
  rubric: true,
  template: true,
  input: true,
  output: true,
  context: true,
  expected: true,
  temperature: true,
});
const TRAJECTORY_OPTIONS = optionNames<TrajectoryJudgeOptions>({
  name: true,
  model: true,
  rubric: true,
  template: true,
  input: true,
  expected: true,
  temperature: true,
});
const CLASSIFIER_OPTIONS = optionNames<ClassifierJudgeOptions<unknown, unknown, unknown>>({
  name: true,
  model: true,
  rubric: true,
  template: true,
  input: true,
  output: true,
  context: true,
  expected: true,
  temperature: true,
  choices: true,
  match: true,
  passLabel: true,
  expectedLabels: true,
});

/** The labels of a classifier with their scores, and the rule that tells which labels pass. */
interface ClassifierSetup<E> {
  scores: ReadonlyMap<string, number>;
  match: 'one' | 'all' | undefined;
  passLabel: ((label: string) => boolean) | undefined;
  expectedLabels: ((expected: E) => string | readonly string[] | undefined) | undefined;
}

interface Setup<E> {
  /** The name of the public function, for error messages. */
  judge: 'rubricJudge' | 'classifierJudge' | 'trajectoryJudge';
  name: string;
  template: JudgeTemplate;
  /** The placeholder values that are the same for every case. */
  vars: TemplateVars;
  /** Only a classifier has it. A judge without it reads `{ reason, pass }` replies. */
  classifier?: ClassifierSetup<E>;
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
  rejectUnknownKeys('rubricJudge', options, RUBRIC_OPTIONS);
  return judgeScorer(options, {
    judge: 'rubricJudge',
    name: options.name ?? 'rubric',
    template: templateFor(
      'rubricJudge',
      options.template ?? (options.context === undefined ? rubricV1 : rubricContextV1),
      'verdict',
    ),
    vars: { rubric: rubricText('rubricJudge', options.rubric) },
  });
}

/** Grades the ordered recorded trajectory with the rubric judge's strict verdict pipeline. */
export function trajectoryJudge<I = unknown, O = unknown, E = unknown>(
  options: TrajectoryJudgeOptions<I, E>,
): Scorer<I, O, E> {
  rejectUnknownKeys('trajectoryJudge', options, TRAJECTORY_OPTIONS);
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
      return judge.score({
        ...args,
        output: trajectoryText(judge.name, args.spans ?? args.ctx.spans),
      });
    },
  };
}

/**
 * Pick one label by default. With `match`, record cited labels in `data.matches` and use the
 * lowest score among them, or zero for none. An unlisted label is an infrastructure error.
 */
export function classifierJudge<I = unknown, O = unknown, E = unknown>(
  options: ClassifierJudgeOptions<I, O, E>,
): Scorer<I, O, E> {
  rejectUnknownKeys('classifierJudge', options, CLASSIFIER_OPTIONS);
  const scores = readChoices(options.choices);
  const { match, template } = options;
  if (match !== undefined && match !== 'one' && match !== 'all') {
    throw new TypeError(
      `classifierJudge: match must be "one" or "all", got ${describeValue(match)}`,
    );
  }
  if (match !== undefined && template !== undefined) {
    throw new TypeError(`classifierJudge: match "${match}" selects its own prompt; omit template`);
  }
  let selected: JudgeTemplate;
  if (match === undefined) {
    const fallback = options.context === undefined ? classifierV1 : classifierContextV1;
    selected = templateFor('classifierJudge', template ?? fallback, 'choice');
  } else {
    selected = match === 'one' ? classifierMatchV1 : classifierMatchesV1;
  }
  return judgeScorer(options, {
    judge: 'classifierJudge',
    name: options.name ?? 'classifier',
    template: selected,
    classifier: {
      scores,
      match,
      passLabel: options.passLabel,
      expectedLabels: options.expectedLabels,
    },
    vars: {
      rubric: rubricText('classifierJudge', options.rubric),
      choices: choicesText(scores),
    },
  });
}

/** Strings stay unchanged; every other default must be non-null canonical JSON. */
export function defaultText(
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
    const runHint =
      picker === 'input' && value == null
        ? ', or in a test-form eval call run() with a non-null input before scoring'
        : '';
    throw misuseError(
      `${judge}: cannot render the ${picker} for case ${caseId}; add an explicit ${picker} picker${runHint}`,
      { cause },
    );
  }
}

/**
 * The text that a picker returned. `undefined` is a mistake in the picker, or in the dataset for a
 * case that lacks what the picker reads, so it throws `misuseError`: the trial ends in `error`.
 */
export function textFrom(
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
export function referenceFrom<I, O, E>(
  judge: string,
  options: Pick<JudgeOptions<I, O, E>, 'expected'>,
  suppressDefault: boolean,
): (evalCase: EvalCase<I, E>) => string | undefined {
  const { expected } = options;
  if (typeof expected === 'string') return () => expected;
  if (expected === undefined) {
    if (suppressDefault) return () => undefined;
    return (evalCase) => (typeof evalCase.expected === 'string' ? evalCase.expected : undefined);
  }
  return (evalCase) =>
    evalCase.expected === undefined || evalCase.expected === null
      ? undefined
      : textFrom(judge, 'expected', expected(evalCase.expected), evalCase.id);
}

/**
 * Validates judge options at creation. `passLabel` and `expectedLabels` apply only to classifiers.
 */
export function checkOptions<I, O, E>(
  judge: string,
  options: JudgeOptions<I, O, E>,
  passLabel: unknown,
  expectedLabels: unknown,
): void {
  checkName(judge, options.name);
  checkModel(judge, options.model);
  checkPickers(judge, options, passLabel, expectedLabels);
}

/** Checks evidence pickers independently of the grading client. */
export function checkPickers<I, O, E>(
  judge: string,
  options: Pick<JudgeOptions<I, O, E>, 'input' | 'output' | 'expected' | 'context'>,
  passLabel?: unknown,
  expectedLabels?: unknown,
): void {
  const { input, output, expected, context } = options;
  checkFunction(judge, 'input', input);
  checkFunction(judge, 'output', output);
  checkFunction(judge, 'context', context);
  checkFunction(judge, 'passLabel', passLabel);
  checkFunction(judge, 'expectedLabels', expectedLabels);
  if (expected !== undefined && typeof expected !== 'string' && typeof expected !== 'function') {
    throw new TypeError(
      `${judge}: expected must be a string or a function, got ${describeValue(expected)}`,
    );
  }
  if (typeof expected === 'string') checkWellFormed(`${judge}: expected`, expected);
}

function judgeScorer<I, O, E>(options: JudgeOptions<I, O, E>, setup: Setup<E>): Scorer<I, O, E> {
  const { judge, name, template, vars, classifier } = setup;
  checkOptions(judge, options, classifier?.passLabel, classifier?.expectedLabels);
  const { model, temperature, input, output, context } = options;
  temperatureOption(judge, temperature);
  if (classifier?.match === undefined) checkContextPlaceholder(judge, template, context);
  checkExpectedOption(judge, template, options.expected);
  checkFixedLabels(judge, template, classifier?.scores);
  if (classifier?.passLabel !== undefined && classifier.expectedLabels !== undefined) {
    throw new TypeError(`${judge}: passLabel and expectedLabels cannot be used together`);
  }
  const reference = referenceFrom(judge, options, classifier?.expectedLabels !== undefined);
  // The pass rule is code of the caller, so it runs after every check that needs none of it.
  const resolved: ResolvedClassifier | undefined =
    classifier &&
    (classifier.expectedLabels === undefined
      ? {
          scores: classifier.scores,
          passByLabel: resolvePassByLabel(judge, classifier.scores, classifier.passLabel),
        }
      : { scores: classifier.scores, expectedLabels: true });
  const templateName = `${template.id}@${template.version}`;
  return runJudge({
    name,
    template,
    promptSource: 'built-in',
    model,
    temperature,
    evidenceRule: EVIDENCE,
    classifier: resolved,
    expectedLabels:
      classifier?.expectedLabels === undefined
        ? undefined
        : { prefix: `${judge}: ${templateName}`, pick: classifier.expectedLabels },
    render(evalCase, result) {
      const expected = reference(evalCase);
      if (
        template.requires?.includes('expected') &&
        (expected === undefined || trimText(expected) === '')
      ) {
        throw misuseError(
          `${judge}: template ${templateName} requires a nonblank expected reference for case ${evalCase.id}`,
        );
      }
      const request = input
        ? textFrom(judge, 'input', input(evalCase.input), evalCase.id)
        : defaultText(judge, 'input', evalCase.input, evalCase.id);
      const answer = output
        ? textFrom(judge, 'output', output(result), evalCase.id)
        : defaultText(judge, 'output', result, evalCase.id);
      const background =
        context && textFrom(judge, 'context', context(evalCase, result), evalCase.id);
      const prompt = renderTemplate(template, {
        ...vars,
        input: request,
        output: answer,
        expected: expected ?? NO_EXPECTED,
        context: background ?? NO_EXPECTED,
      });
      if (classifier?.match === undefined) return prompt;
      // Check quotes against what the pickers selected, never a tag or an absent-field marker.
      return {
        ...prompt,
        selection: {
          mode: classifier.match,
          fields: { input: request, output: answer, expected, context: background },
        },
      };
    },
  });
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
      `${judge}: template ${id} has no {{context}} placeholder, so the context option has no effect. Use a template with {{context}}, for example rubricContextV1 or classifierContextV1`,
    );
  }
  if (context === undefined && shown) {
    throw new TypeError(`${judge}: template ${id} has {{context}}, so set the context option`);
  }
}

/**
 * Loads the template again, so that a template object that someone wrote by hand gets checked. A
 * metric template is for `metricJudge`, and a template that compares two responses for
 * `pairwiseJudge`: their prompts have the fields of their evidence, which none of these judges fills.
 */
function templateFor(
  judge: string,
  template: JudgeTemplate,
  output: TemplateOutput,
): JudgeTemplate {
  const loaded = loadTemplate(template);
  const id = `${loaded.id}@${loaded.version}`;
  refusePairwise(judge, loaded);
  if (loaded.evidence !== undefined) {
    throw new TypeError(`${judge}: template ${id} is a metric template, so use metricJudge`);
  }
  if (loaded.output !== output) {
    throw new TypeError(
      `${judge}: template ${id} has output "${loaded.output}", but ${judge} needs "${output}"`,
    );
  }
  return loaded;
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
