import type { EvalCase, ModelClient, Scorer } from '@trialkit/core';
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
  resolvePassByLabel,
  rubricText,
  runJudge,
} from './engine.js';
import { temperatureOption } from './reply.js';
import {
  type EvidenceField,
  type JudgeTemplate,
  loadTemplate,
  type Metric,
  renderTemplate,
} from './template.js';

const JUDGE = 'metricJudge';
/** The rule that turns evidence into prompt text. The score records it, so `settingsHash` covers it. */
const EVIDENCE_RULE = 'fields@1';
/** What the prompt shows when the judge has no rubric. */
const NO_RUBRIC = '(none)';

/**
 * The evidence that a metric judge reads. A field that is `undefined` is misuse at run time (the
 * trial ends in `error`), not a type error, so that a picker can pass on what a case lacks.
 */
type Loose<Ev> = { [K in keyof Ev]: Ev[K] | undefined };

export interface MetricJudgeOptions<Label extends string = never> {
  /** The model that judges. Each score records its `id`. */
  model: ModelClient;
  /**
   * Application criteria, in plain words: more constraints, not a replacement for the definition of
   * the metric. It goes into the system prompt, so a change shows in `promptHash`. Default: none,
   * and the prompt shows `(none)`. A metric that requires a rubric (`instructionFollowingV2`)
   * throws when the judge is made without one, and a blank rubric throws too.
   */
  rubric?: string;
  /** The name of the scorer. Scorer names within one eval must differ. Default: the template id. */
  name?: string;
  /**
   * A number from 0 to 2. Default: none, so the request has no `temperature` and the model uses its
   * own (a reasoning model such as gpt-5 rejects `temperature: 0`).
   */
  temperature?: number;
  /**
   * For a label metric only (`contextSufficiencyV2`): whether a label passes. It is a pure rule,
   * asked once for every label when the judge is made, after every other check. Default: a label
   * passes at a score of at least `0.5`. A verdict metric throws when it gets this option.
   */
  pass?: [Label] extends [never] ? never : (label: Label) => boolean;
}

/** A metric of any evidence and any labels, as the implementation reads it. */
type AnyMetric = Metric<never, string>;

/** The evidence of a case, as the implementation reads it. */
type Picker = (evalCase: EvalCase<unknown, unknown>, output: unknown) => unknown;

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
 * function is not called for it. A model call that fails or a reply that is not exactly the
 * template's JSON ends the trial in `error` too, never in `pass` or `fail`.
 */
export function metricJudge<Ev, L extends string>(
  metric: Metric<Ev, L>,
  // `evidence?: never` keeps a call with a picker out of this overload. TypeScript types the
  // parameters of an unannotated picker at the first overload that it tries, and would type them
  // `any` here.
  options: MetricJudgeOptions<L> & { evidence?: never },
): Scorer<unknown, Loose<Ev>, unknown>;
export function metricJudge<Ev, L extends string, I, O, E>(
  metric: Metric<Ev, L>,
  options: MetricJudgeOptions<L> & {
    /**
     * The evidence of a case, picked from the case and the output of the task. A picker that
     * throws is a quality `fail`, as for the other judges.
     */
    evidence: (evalCase: EvalCase<I, E>, output: O) => Loose<Ev>;
  },
): Scorer<I, O, E>;
export function metricJudge(
  metric: AnyMetric,
  options: MetricJudgeOptions<string> & { evidence?: Picker },
): Scorer<unknown, unknown, unknown> {
  const { template, fields } = metricTemplate(metric);
  const { name, model, temperature, rubric, pass, evidence: pick } = options;
  checkName(JUDGE, name);
  checkModel(JUDGE, model);
  checkFunction(JUDGE, 'evidence', pick);
  checkFunction(JUDGE, 'pass', pass);
  temperatureOption(JUDGE, temperature);
  const scores = template.choices && new Map(Object.entries(template.choices));
  const vars = {
    rubric: metricRubric(template, rubric),
    ...(scores && { choices: choicesText(scores) }),
  };
  if (pass !== undefined && scores === undefined) {
    throw new TypeError(
      `${JUDGE}: template ${template.id}@${template.version} has no labels, so the pass option has no effect`,
    );
  }
  // The pass rule is code of the caller, so it runs after every check that needs none of it.
  const classifier: ResolvedClassifier | undefined = scores && {
    scores,
    passByLabel: resolvePassByLabel(JUDGE, scores, pass),
  };
  const needsReference = fields.includes('reference');
  const templateName = `${template.id}@${template.version}`;
  return runJudge({
    name: name ?? template.id,
    template,
    model,
    temperature,
    evidenceRule: EVIDENCE_RULE,
    classifier,
    render(evalCase, output) {
      if (pick !== undefined && needsReference && evalCase.expected == null) {
        // `null` means no `expected`, as in the rest of trialkit, so both print `undefined`.
        throw misuseError(
          `${JUDGE}: ${templateName}: evidence.reference needs an expected value for case ${evalCase.id}, got undefined`,
        );
      }
      const read = readEvidence(fields, pick === undefined ? output : pick(evalCase, output));
      if ('problem' in read) {
        const { place, rule, value } = read.problem;
        throw misuseError(
          `${JUDGE}: ${templateName}: ${place} must be ${rule} for case ${evalCase.id}, got ${describeValue(value)}`,
        );
      }
      return renderTemplate(template, { ...vars, ...read.vars });
    },
  });
}

/**
 * The template of a metric and its evidence fields. The template is loaded again, so that a
 * template that someone wrote by hand gets checked.
 */
function metricTemplate(metric: unknown): {
  template: JudgeTemplate;
  fields: readonly EvidenceField[];
} {
  if (!(isPlainObject(metric) && 'template' in metric)) {
    throw new TypeError(
      `${JUDGE}: metric must be a Metric (for example faithfulnessV2), got ${describeValue(metric)}`,
    );
  }
  const template = loadTemplate(metric['template']);
  if (template.evidence === undefined) {
    throw new TypeError(
      `${JUDGE}: template ${template.id}@${template.version} is not a metric template: it declares no evidence`,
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

/** What is wrong with a part of the evidence. */
interface Problem {
  place: string;
  rule: string;
  value: unknown;
}

/**
 * The text of each evidence field, read in the order of the template, or the first problem. The
 * evidence is any object that has the fields, also an instance of a class.
 */
function readEvidence(
  fields: readonly EvidenceField[],
  evidence: unknown,
): { vars: Record<string, string> } | { problem: Problem } {
  if (typeof evidence !== 'object' || evidence === null || Array.isArray(evidence)) {
    return { problem: { place: 'the evidence', rule: 'an object', value: evidence } };
  }
  const vars: Record<string, string> = {};
  for (const field of fields) {
    const text = readField(field, Reflect.get(evidence, field));
    if (typeof text !== 'string') return { problem: text };
    vars[field] = text;
  }
  return { vars };
}

/** The text of a valid field value, or its problem. */
function readField(field: EvidenceField, value: unknown): string | Problem {
  switch (field) {
    case 'request':
    case 'reference':
      return typeof value === 'string' && trimText(value) !== ''
        ? value
        : { place: `evidence.${field}`, rule: 'a nonblank string', value };
    case 'answer':
      return typeof value === 'string'
        ? value
        : { place: 'evidence.answer', rule: 'a string', value };
    case 'sources':
      return readSources(value);
  }
}

/** The sources as canonical JSON `[{"id":1,"text":"..."}]`: in order, blanks and duplicates kept. */
function readSources(value: unknown): string | Problem {
  if (!Array.isArray(value)) {
    return { place: 'evidence.sources', rule: 'an array of strings', value };
  }
  for (const [index, item] of value.entries()) {
    const place = `evidence.sources[${index}]`;
    if (typeof item !== 'string') return { place, rule: 'a string', value: item };
    // Canonical JSON cannot write a lone surrogate.
    if (!item.isWellFormed()) {
      return { place, rule: 'a string without a lone surrogate', value: item };
    }
  }
  return canonicalJson(value.map((text: string, index) => ({ id: index + 1, text })));
}
