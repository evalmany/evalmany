import type { DecisionClient, EvalCase, ModelClient, Scorer } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, isPlainObject } from '@trialkit/core/util';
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
import {
  EVIDENCE_RULE,
  isObject,
  type Loose,
  prepareEvidence,
  renderEvidence,
} from './evidence.js';
import { metricDecision, prepareMetricDecision } from './metric-decision.js';
import { type HybridOptions, metricHybrid } from './metric-hybrid.js';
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
   * Application criteria added to the system prompt (changes `promptHash`). Default: none, shown as
   * `(none)`. Required by `advicePolicyV1`, `domainMisuseV1`, `forbiddenCommitmentsV1`,
   * `instructionFollowingV1`, `requiredDisclosureV1`, `roleAdherenceV1`, `toneAdherenceV1`, and
   * `topicAdherenceV1`. Blank rubrics throw at creation.
   */
  rubric?: string | undefined;
  /** Scorer name; must differ from other scorers in the eval. Default: the template id. */
  name?: string | undefined;
  /**
   * Sampling temperature (0–2) for `model` calls. Default: unset (reasoning models such as gpt-5
   * reject `0`).
   */
  temperature?: number | undefined;
  /**
   * Pure pass rule for label metrics, evaluated once per label at creation after all other checks.
   * Default: score at least 0.5, unless the template requires an explicit rule. Verdict metrics
   * reject this option.
   */
  passLabel?: ([Label] extends [never] ? never : (label: Label) => boolean) | undefined;
  /**
   * Select acceptable labels for label metrics from each case's `expected`. Missing expected values
   * or invalid selections are misuse before the model call. Cannot be used with `passLabel`.
   */
  expectedLabels?:
    | ([Label] extends [never] ? never : (expected: E) => Label | readonly Label[] | undefined)
    | undefined;
  /**
   * Replaces `system` and `user` text for `model` calls while keeping evidence checks, rendering,
   * reply parsing, rubric, and labels. `system` needs `{{rubric}}` (plus `{{choices}}` for label
   * metrics), `user` needs each declared evidence placeholder, and no other placeholders or keys
   * are allowed. Blank text throws at creation. Records `promptSource: 'override'`. `readPrompt`
   * from `@trialkit/judge/yaml` reads the text from a YAML file. Default: built-in template text.
   */
  prompt?: PromptText | undefined;
}

/** Use one mode: generated text, bounded decisions, or extraction followed by decisions. */
export type MetricJudgeOptions<
  Label extends string = never,
  E = unknown,
> = MetricJudgeSharedOptions<Label, E> &
  (
    | { model: ModelClient; decisions?: never; hybrid?: never; threshold?: never }
    | { model?: never; decisions: DecisionClient; hybrid?: never; threshold?: number | undefined }
    | {
        model?: never;
        decisions?: never;
        hybrid: HybridOptions;
        rubric?: never;
        prompt?: never;
        temperature?: never;
        passLabel?: never;
        expectedLabels?: never;
        threshold?: never;
      }
  );

/** A metric of any evidence and any labels, as the implementation reads it. */
type AnyMetric = Metric<never, string>;

/** The evidence of a case, as the implementation reads it. */
type Picker = (evalCase: EvalCase<unknown, unknown>, output: unknown) => unknown;

const OPTIONS = optionNames<MetricJudgeOptions<string> & { evidence?: Picker | undefined }>({
  model: true,
  decisions: true,
  hybrid: true,
  rubric: true,
  name: true,
  temperature: true,
  passLabel: true,
  expectedLabels: true,
  prompt: true,
  threshold: true,
  evidence: true,
});

/**
 * Grades evidence against one metric (such as `faithfulnessV1`) using `model`, `decisions`, or
 * `hybrid` (supply exactly one). `decisions` accepts only unchanged built-in metrics, rejects
 * `temperature` and `prompt`, and takes `threshold` (default 0.5) for a verdict metric: the value
 * of its verdict (the weighted mean of its question values) at which it passes. `hybrid` runs two-stage extraction
 * and decisions on supported metrics and rejects `rubric`, `prompt`, `temperature`, `passLabel`,
 * and `expectedLabels`.
 * Returns a `Scorer`. In `model` mode its version is `<template id>@<template version>:reply`;
 * `decisions` and `hybrid` modes record their own versions.
 *
 * Without `evidence`, the task output (or second argument of `score`) is the evidence. Missing or
 * mistyped fields, missing `expected` when `reference` is required, missing recorded spans on a
 * process metric, or an invalid `conversation`/`target` (5 metrics declare `target`) end the trial
 * in `error` before calling the model. Failed client calls and malformed replies are
 * infrastructure errors.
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
    hybrid,
    temperature,
    rubric,
    passLabel,
    expectedLabels,
    prompt,
    threshold,
    evidence: pick,
  } = options;
  checkName(JUDGE, name);
  checkMetricModel(model, decisions, hybrid);
  checkFunction(JUDGE, 'evidence', pick);
  const prefix = `${JUDGE}: ${template.id}@${template.version}`;
  const select = prepareEvidence(prefix, fields, pick);
  if (hybrid !== undefined) {
    checkHybridMode(prefix, options);
    return metricHybrid(template, name ?? template.id, hybrid, select);
  }
  checkFunction(JUDGE, 'passLabel', passLabel);
  checkFunction(JUDGE, 'expectedLabels', expectedLabels);
  temperatureOption(JUDGE, temperature);
  if (decisions !== undefined && (temperature !== undefined || prompt !== undefined)) {
    throw new TypeError(`${JUDGE}: temperature and prompt are only available with model`);
  }
  checkThreshold(prefix, template, decisions, threshold);
  const scores = template.choices && new Map(Object.entries(template.choices));
  const vars = {
    rubric: metricRubric(template, rubric),
    ...(scores && { choices: choicesText(scores) }),
  };
  const prompted = promptOverride(template, fields, prompt);
  const used: JudgeTemplate = prompted === undefined ? template : { ...template, ...prompted };
  checkPassRules(template, passLabel, expectedLabels);
  const decision =
    decisions === undefined
      ? undefined
      : prepareMetricDecision({
          template,
          name: name ?? template.id,
          client: decisions,
          rubric: vars.rubric,
          select,
          threshold,
        });
  // The pass rule is code of the caller, so it runs after every check that needs none of it.
  const classifier = metricClassifier(scores, passLabel, expectedLabels);
  if (decision !== undefined) return metricDecision(decision, classifier, expectedLabels);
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
      return renderTemplate(used, { ...vars, ...renderEvidence(select(evalCase, output, spans)) });
    },
  });
}

function metricClassifier(
  scores: ReadonlyMap<string, number> | undefined,
  passLabel: MetricJudgeSharedOptions<string>['passLabel'],
  expectedLabels: MetricJudgeSharedOptions<string>['expectedLabels'],
): ResolvedClassifier | undefined {
  if (scores === undefined) return undefined;
  return expectedLabels === undefined
    ? { scores, passByLabel: resolvePassByLabel(JUDGE, scores, passLabel) }
    : { scores, expectedLabels: true };
}

function checkHybridMode(prefix: string, options: MetricJudgeOptions<string>): void {
  for (const key of [
    'rubric',
    'prompt',
    'temperature',
    'passLabel',
    'expectedLabels',
    'threshold',
  ] as const) {
    const value = options[key];
    if (value !== undefined)
      throw new TypeError(
        `${prefix}: ${key} is not available with hybrid, got ${describeValue(value)}`,
      );
  }
}

/** Only a verdict metric has a pass threshold, and only the decisions of the metric use it. */
function checkThreshold(
  prefix: string,
  template: JudgeTemplate,
  decisions: unknown,
  threshold: unknown,
): void {
  if (threshold === undefined) return;
  const got = describeValue(threshold);
  if (decisions === undefined)
    throw new TypeError(`${JUDGE}: threshold is only available with decisions, got ${got}`);
  if (template.choices !== undefined)
    throw new TypeError(`${prefix} has labels, so the threshold option has no effect, got ${got}`);
  if (!(typeof threshold === 'number' && threshold > 0 && threshold <= 1))
    throw new TypeError(`${prefix}: threshold must be a number above 0 and at most 1, got ${got}`);
}

/** Refuse multiple modes without changing the existing single-port validation. */
function checkMetricModel(model: unknown, decisions: unknown, hybrid: unknown): void {
  if (hybrid !== undefined) {
    if (model !== undefined || decisions !== undefined)
      throw new TypeError(`${JUDGE}: supply exactly one of model, decisions or hybrid`);
    return;
  }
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
