import type { DecisionClient, EvalCase, ModelClient, Scorer } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, isPlainObject, misuseError } from '@trialkit/core/util';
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
import { EVIDENCE_RULE, evidenceMisuse, isObject, type Loose, readEvidence } from './evidence.js';
import { metricDecision } from './metric-decision.js';
import { temperatureOption } from './options.js';
import {
  checkPromptText,
  type EvidenceField,
  type JudgeTemplate,
  loadTemplate,
  type Metric,
  PROMPT_PARTS,
  type PromptText,
  placeholderList,
  placeholderProblem,
  renderTemplate,
} from './template.js';

const JUDGE = 'metricJudge';

/** What the prompt shows when the judge has no rubric. */
const NO_RUBRIC = '(none)';

interface MetricJudgeSharedOptions<Label extends string = never, E = unknown> {
  /**
   * Application criteria, in plain words: more constraints, not a replacement for the definition of
   * the metric. It goes into the system prompt, so a change shows in `promptHash`. Default: none,
   * and the prompt shows `(none)`. A metric that requires a rubric (`forbiddenCommitmentsV1`, `instructionFollowingV1`, `requiredDisclosureV1`,
   * `roleAdherenceV1`, `toneAdherenceV1`, `topicAdherenceV1`) throws when the judge is made without one, and a blank
   * rubric throws too.
   */
  rubric?: string | undefined;
  /** The name of the scorer. Scorer names within one eval must differ. Default: the template id. */
  name?: string | undefined;
  /**
   * A number from 0 to 2. Default: none, so the request has no `temperature` and the model uses its
   * own (a reasoning model such as gpt-5 rejects `temperature: 0`).
   */
  temperature?: number | undefined;
  /**
   * For a label metric: whether a label passes. It is a pure rule, asked once for every label when
   * the judge is made, after every other check. Default: a label passes at a score of at least 0.5,
   * except when the template requires an explicit rule. A verdict metric refuses this option.
   */
  passLabel?: ([Label] extends [never] ? never : (label: Label) => boolean) | undefined;
  /**
   * For a label metric: select the acceptable labels from a case's `expected`. A missing expected
   * value or invalid selection is misuse before the model call. Cannot be used with `passLabel`.
   */
  expectedLabels?:
    | ([Label] extends [never] ? never : (expected: E) => Label | readonly Label[] | undefined)
    | undefined;
  /**
   * Replaces the `system` and `user` text of the template of the metric. Everything else stays the
   * library's: the evidence fields, their checks and their rendering, the reply schema and the
   * strict reading of the reply, the rubric and the labels. `system` needs `{{rubric}}` (and
   * `{{choices}}` for a label metric), `user` needs the `{{field}}` of each evidence field of the
   * metric, and no other placeholder may appear, as for a metric template. Both texts must be
   * nonblank, and no other key is allowed. The judge refuses a prompt that breaks a rule when it is
   * made. The score records `promptSource: 'override'`, and `promptHash` is the hash of the system
   * prompt that was sent. `readPrompt` of `@trialkit/judge/yaml` reads the text from a YAML file.
   * Default: the text of the template.
   */
  prompt?: PromptText | undefined;
}

/** Use one model port: generated text or bounded decisions. */
export type MetricJudgeOptions<
  Label extends string = never,
  E = unknown,
> = MetricJudgeSharedOptions<Label, E> &
  ({ model: ModelClient; decisions?: never } | { model?: never; decisions: DecisionClient });

/** A metric of any evidence and any labels, as the implementation reads it. */
type AnyMetric = Metric<never, string>;

/** The evidence of a case, as the implementation reads it. */
type Picker = (evalCase: EvalCase<unknown, unknown>, output: unknown) => unknown;

const OPTIONS = optionNames<MetricJudgeOptions<string> & { evidence?: Picker | undefined }>({
  model: true,
  decisions: true,
  rubric: true,
  name: true,
  temperature: true,
  passLabel: true,
  expectedLabels: true,
  prompt: true,
  evidence: true,
});

/**
 * A scorer that asks a model whether the evidence meets one metric, for example faithfulness. The
 * metric fixes the evidence fields, their text in the prompt and the reply: a verdict (score 1 for
 * a pass, 0 for a fail) or one label (the score of the label). The score has `version`
 * `<template id>@<template version>` and records the judge in `data.judge`, as the other judges do.
 *
 * Without `evidence`, the output is the evidence, for example the argument of `score` in a test.
 * With it, the function gets the case and the output of the task. A field that is missing, blank
 * where the metric needs text or of another type ends the trial in `error` before the model call.
 * So does a case without `expected` when the metric needs a `reference` and `evidence` is set: the
 * function is not called for it. A metric of the agent process (it declares `spans`) also grades the
 * spans that the trial recorded, which no evidence field supplies: without one, the trial ends in
 * `error` too. A conversation metric reads a `conversation`; four of them also read a `target`, the
 * ID of the one assistant turn to grade, which ends the conversation. A conversation that is not
 * valid, or a target that is no assistant turn of it, ends the trial in `error` as well. A model
 * call that fails or a reply that is not exactly the template's JSON ends the trial in `error` as
 * well, never in `pass` or `fail`. With `prompt`, your own `system` and `user` text replaces the
 * text of the template, and all of the above stays.
 */
export function metricJudge<Ev, L extends string, E = unknown>(
  metric: Metric<Ev, L>,
  // `evidence?: undefined` keeps a call with a picker out of this overload. TypeScript types the
  // parameters of an unannotated picker at the first overload that it tries, and would type them
  // `any` here.
  options: MetricJudgeOptions<L, E> & { evidence?: undefined },
): Scorer<unknown, Loose<Ev>, E>;
export function metricJudge<Ev, L extends string, I, O, E>(
  metric: Metric<Ev, L>,
  options: MetricJudgeOptions<L, E> & {
    /**
     * The evidence of a case, picked from the case and the output of the task. A picker that
     * throws is a quality `fail`, as for the other judges.
     */
    evidence: (evalCase: EvalCase<I, E>, output: O) => Loose<Ev>;
  },
): Scorer<I, O, E>;
export function metricJudge(
  metric: AnyMetric,
  options: MetricJudgeOptions<string> & { evidence?: Picker | undefined },
): Scorer<unknown, unknown, unknown> {
  rejectUnknownKeys(JUDGE, options, OPTIONS);
  const { template, fields } = metricTemplate(metric);
  const {
    name,
    model,
    decisions,
    temperature,
    rubric,
    passLabel,
    expectedLabels,
    prompt,
    evidence: pick,
  } = options;
  checkName(JUDGE, name);
  checkMetricModel(model, decisions);
  checkFunction(JUDGE, 'evidence', pick);
  checkFunction(JUDGE, 'passLabel', passLabel);
  checkFunction(JUDGE, 'expectedLabels', expectedLabels);
  temperatureOption(JUDGE, temperature);
  if (decisions !== undefined && (temperature !== undefined || prompt !== undefined)) {
    throw new TypeError(`${JUDGE}: temperature and prompt are only available with model`);
  }
  const scores = template.choices && new Map(Object.entries(template.choices));
  const vars = {
    rubric: metricRubric(template, rubric),
    ...(scores && { choices: choicesText(scores) }),
  };
  const prompted = promptOverride(template, fields, prompt);
  const used: JudgeTemplate = prompted === undefined ? template : { ...template, ...prompted };
  checkPassRules(template, passLabel, expectedLabels);
  // The pass rule is code of the caller, so it runs after every check that needs none of it.
  const classifier: ResolvedClassifier | undefined =
    scores &&
    (expectedLabels === undefined
      ? { scores, passByLabel: resolvePassByLabel(JUDGE, scores, passLabel) }
      : { scores, expectedLabels: true });
  const needsReference = fields.includes('reference');
  // Every message of a case begins with the function and the metric.
  const prefix = `${JUDGE}: ${template.id}@${template.version}`;
  if (decisions !== undefined) {
    return metricDecision({
      template,
      fields,
      name: name ?? template.id,
      client: decisions,
      rubric: vars.rubric,
      classifier,
      expectedLabels,
      pick,
    });
  }
  return runJudge({
    name: name ?? template.id,
    template: used,
    promptSource: prompted === undefined ? 'built-in' : 'override',
    model: model as ModelClient,
    temperature,
    evidenceRule: EVIDENCE_RULE,
    classifier,
    expectedLabels: expectedLabels === undefined ? undefined : { prefix, pick: expectedLabels },
    render(evalCase, output, spans) {
      if (pick !== undefined && needsReference && evalCase.expected == null) {
        // `null` means no `expected`, as in the rest of trialkit, so both print `undefined`.
        throw misuseError(
          `${prefix}: evidence.reference needs an expected value for case ${evalCase.id}, got undefined`,
        );
      }
      const evidence = pick === undefined ? output : pick(evalCase, output);
      const read = readEvidence(fields, evidence, spans, prefix);
      if ('problem' in read) throw evidenceMisuse(prefix, read.problem, evalCase.id);
      return renderTemplate(used, { ...vars, ...read.vars });
    },
  });
}

/** Refuse two ports without changing the model-only validation. */
function checkMetricModel(model: unknown, decisions: unknown): void {
  if (decisions !== undefined && model !== undefined) {
    throw new TypeError(`${JUDGE}: model and decisions cannot be used together`);
  }
  if (decisions === undefined) checkModel(JUDGE, model);
}

/** Refuses incompatible pass options before any caller rule runs. */
function checkPassRules(
  template: JudgeTemplate,
  passLabel: unknown,
  expectedLabels: unknown,
): void {
  for (const [option, value] of Object.entries({ passLabel, expectedLabels })) {
    if (value !== undefined && template.choices === undefined) {
      throw new TypeError(
        `${JUDGE}: template ${template.id}@${template.version} has no labels, so the ${option} option has no effect`,
      );
    }
  }
  if (passLabel !== undefined && expectedLabels !== undefined) {
    throw new TypeError(`${JUDGE}: passLabel and expectedLabels cannot be used together`);
  }
  if (template.passRule === 'required' && passLabel === undefined && expectedLabels === undefined) {
    throw new TypeError(
      `${JUDGE}: ${template.id}@${template.version} needs passLabel or expectedLabels: its labels name a behavior, not a result`,
    );
  }
}

/**
 * The template of a metric and its evidence fields. The template is loaded again, so that a
 * template that someone wrote by hand gets checked. A template that compares two responses is for
 * `pairwiseJudge`.
 */
function metricTemplate(metric: unknown): {
  template: JudgeTemplate;
  fields: readonly EvidenceField[];
} {
  if (!(isPlainObject(metric) && 'template' in metric)) {
    throw new TypeError(
      `${JUDGE}: metric must be a Metric (for example faithfulnessV1), got ${describeValue(metric)}`,
    );
  }
  const template = loadTemplate(metric['template']);
  if (template.evidence === undefined) {
    throw new TypeError(
      `${JUDGE}: template ${template.id}@${template.version} is not a metric template: it declares no evidence`,
    );
  }
  refusePairwise(JUDGE, template);
  if (template.output === 'grade') {
    throw new TypeError(
      `${JUDGE}: template ${template.id}@${template.version} has output "grade", but ${JUDGE} needs "verdict" or "choice"`,
    );
  }
  return { template, fields: template.evidence };
}

/** The rubric for `{{rubric}}`: the option, or `(none)` when the metric does not require one. */
function metricRubric(template: JudgeTemplate, rubric: unknown): string {
  if (rubric !== undefined && rubric !== null) return rubricText(JUDGE, rubric);
  if (template.rubric === 'required') {
    throw new TypeError(`${JUDGE}: ${template.id}@${template.version} requires a rubric`);
  }
  return NO_RUBRIC;
}

/**
 * The prompt that replaces the text of the template, or undefined when the option is not given
 * (`undefined` and `null` both mean that). The first problem is a `TypeError` that names the
 * metric: the prompt is an object that `checkPromptText` accepts, and its `system` and `user` have
 * the placeholders that `loadTemplate` asks of a metric template.
 */
function promptOverride(
  template: JudgeTemplate,
  fields: readonly EvidenceField[],
  prompt: unknown,
): PromptText | undefined {
  if (prompt === undefined || prompt === null) return undefined;
  const where = `${JUDGE}: ${template.id}@${template.version}: prompt`;
  if (!isObject(prompt)) {
    throw new TypeError(
      `${where} must be an object with system and user, got ${describeValue(prompt)}`,
    );
  }
  const text = checkPromptText(where, prompt);
  for (const part of PROMPT_PARTS) {
    const problem = placeholderProblem({ output: template.output, ...text }, part, fields);
    if (problem === undefined) continue;
    const message =
      'missing' in problem
        ? `has no {{${problem.missing}}} placeholder`
        : `has the unknown placeholder {{${problem.unknown}}}; this metric knows ${placeholderList(problem.known)} in ${part}`;
    throw new TypeError(`${where}.${part} ${message}`);
  }
  return text;
}
