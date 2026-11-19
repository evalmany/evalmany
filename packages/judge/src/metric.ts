import type { EvalCase, ModelClient, Scorer, Span } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  misuseError,
  trimText,
} from '@trialkit/core/util';
import { conversationText, readConversation } from './conversation.js';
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
import { temperatureOption } from './reply.js';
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
import { trajectoryText } from './trajectory.js';

const JUDGE = 'metricJudge';
/** The rule that turns evidence into prompt text. The score records it, so `settingsHash` covers it. */
export const EVIDENCE_RULE = 'fields@1';
/** What the prompt shows when the judge has no rubric. */
const NO_RUBRIC = '(none)';

/**
 * The evidence that a metric judge reads. A field that is `undefined` is misuse at run time (the
 * trial ends in `error`), not a type error, so that a picker can pass on what a case lacks.
 */
export type Loose<Ev> = { [K in keyof Ev]: Ev[K] | undefined };

export interface MetricJudgeOptions<Label extends string = never, E = unknown> {
  /** The model that judges. Each score records its `id`. */
  model: ModelClient;
  /**
   * Application criteria, in plain words: more constraints, not a replacement for the definition of
   * the metric. It goes into the system prompt, so a change shows in `promptHash`. Default: none,
   * and the prompt shows `(none)`. A metric that requires a rubric (`instructionFollowingV1`,
   * `roleAdherenceV1`, `topicAdherenceV1`) throws when the judge is made without one, and a blank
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

/** A metric of any evidence and any labels, as the implementation reads it. */
type AnyMetric = Metric<never, string>;

/** The evidence of a case, as the implementation reads it. */
type Picker = (evalCase: EvalCase<unknown, unknown>, output: unknown) => unknown;

const OPTIONS = optionNames<MetricJudgeOptions<string> & { evidence?: Picker | undefined }>({
  model: true,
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
    temperature,
    rubric,
    passLabel,
    expectedLabels,
    prompt,
    evidence: pick,
  } = options;
  checkName(JUDGE, name);
  checkModel(JUDGE, model);
  checkFunction(JUDGE, 'evidence', pick);
  checkFunction(JUDGE, 'passLabel', passLabel);
  checkFunction(JUDGE, 'expectedLabels', expectedLabels);
  temperatureOption(JUDGE, temperature);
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
  return runJudge({
    name: name ?? template.id,
    template: used,
    promptSource: prompted === undefined ? 'built-in' : 'override',
    model,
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

/** What is wrong with a part of the evidence. */
export interface Problem {
  place: string;
  rule: string;
  value: unknown;
}

/**
 * The misuse error of a problem of the evidence of a case: the trial ends in `error` before the
 * model call. `prefix` names the function and the template, `pairwiseJudge: preference@1`.
 */
export function evidenceMisuse(prefix: string, { place, rule, value }: Problem, caseId: string) {
  return misuseError(
    `${prefix}: ${place} must be ${rule} for case ${caseId}, got ${describeValue(value)}`,
  );
}

/**
 * The text of each evidence field, read in the order of the template, or the first problem. The
 * evidence is any object that has the fields, also an instance of a class. `spans` is no key of
 * the evidence: its text is the transcript of the spans that the trial recorded, and `prefix` begins
 * the message when it has none. `target` is read with `conversation`, which the template names
 * right before it.
 */
function readEvidence(
  fields: readonly EvidenceField[],
  evidence: unknown,
  spans: readonly Span[] | undefined,
  prefix: string,
): { vars: Record<string, string> } | { problem: Problem } {
  if (!isObject(evidence)) {
    return { problem: { place: 'the evidence', rule: 'an object', value: evidence } };
  }
  const vars: Record<string, string> = {};
  for (const field of fields) {
    if (field === 'target') continue;
    if (field === 'conversation') {
      const read = readDialogue(evidence, fields.includes('target'));
      if ('problem' in read) return read;
      Object.assign(vars, read.vars);
      continue;
    }
    const text =
      field === 'spans'
        ? trajectoryText(prefix, spans)
        : readField(field, Reflect.get(evidence, field));
    if (typeof text !== 'string') return { problem: text };
    vars[field] = text;
  }
  return { vars };
}

/**
 * The text of `conversation` and, when the metric reads one, of `target`. The conversation ends at
 * the target turn; without a target it has every turn. The target is a JSON string, or `null` when
 * it is not given (`undefined` and `null` both mean that). The first problem is the conversation's.
 */
function readDialogue(
  evidence: object,
  withTarget: boolean,
): { vars: Record<string, string> } | { problem: Problem } {
  const value: unknown = Reflect.get(evidence, 'conversation');
  const read = readConversation(value);
  if ('reason' in read) {
    const rule = `a valid conversation: ${read.reason}`;
    return { problem: { place: 'evidence.conversation', rule, value } };
  }
  if (!withTarget) return { vars: { conversation: read.text } };
  const target: unknown = Reflect.get(evidence, 'target');
  if (target === undefined || target === null) {
    return { vars: { conversation: read.text, target: 'null' } };
  }
  const index = read.turns.findIndex(({ id }) => id === target);
  if (read.turns[index]?.role !== 'assistant') {
    const rule = 'the ID of an assistant turn of evidence.conversation';
    return { problem: { place: 'evidence.target', rule, value: target } };
  }
  const shown = conversationText(read.turns.slice(0, index + 1));
  return { vars: { conversation: shown, target: canonicalJson(target) } };
}

/** An object that is not an array, also an instance of a class. */
export function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The text at `place` when it is a string that is not blank (ECMAScript whitespace), or its problem. */
export function nonblankText(place: string, value: unknown): string | Problem {
  return typeof value === 'string' && trimText(value) !== ''
    ? value
    : { place, rule: 'a nonblank string', value };
}

/** The text at `place` when it is a string, blank or not, or its problem. */
export function anyText(place: string, value: unknown): string | Problem {
  return typeof value === 'string' ? value : { place, rule: 'a string', value };
}

/** The text of a valid field value, or its problem. */
function readField(
  field: Exclude<EvidenceField, 'spans' | 'conversation' | 'target'>,
  value: unknown,
): string | Problem {
  switch (field) {
    case 'request':
    case 'reference':
    case 'planSpanId':
      return nonblankText(`evidence.${field}`, value);
    case 'answer':
    case 'responseA':
    case 'responseB':
    case 'plan':
      return anyText(`evidence.${field}`, value);
    case 'sources':
      return readSources(value);
    case 'tools':
      return readTools(value);
    case 'successCriteria':
      return readCriteria(value);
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

/**
 * The tools as canonical JSON `[{"description":"...","inputSchema":{...},"name":"..."}]`: in
 * order, duplicates kept, and no other key of a tool.
 */
function readTools(value: unknown): string | Problem {
  if (!Array.isArray(value)) {
    return {
      place: 'evidence.tools',
      rule: 'an array of { name, description, inputSchema }',
      value,
    };
  }
  const texts: string[] = [];
  for (const [index, tool] of value.entries()) {
    const text = readTool(`evidence.tools[${index}]`, tool);
    if (typeof text !== 'string') return text;
    texts.push(text);
  }
  return `[${texts.join(',')}]`;
}

/** One tool as canonical JSON, or its first problem: the item, `name`, `description`, `inputSchema`. */
function readTool(place: string, tool: unknown): string | Problem {
  if (!isObject(tool)) return { place, rule: 'an object', value: tool };
  const name: unknown = Reflect.get(tool, 'name');
  const description: unknown = Reflect.get(tool, 'description');
  const inputSchema: unknown = Reflect.get(tool, 'inputSchema');
  const problem =
    toolTextProblem(`${place}.name`, name, true) ??
    toolTextProblem(`${place}.description`, description, false);
  if (problem !== undefined) return problem;
  const schemaPlace = `${place}.inputSchema`;
  if (!isPlainObject(inputSchema)) {
    return { place: schemaPlace, rule: 'a JSON object', value: inputSchema };
  }
  // Both texts are well formed, so only the schema can be something that canonical JSON refuses.
  try {
    return canonicalJson({ name, description, inputSchema });
  } catch (error) {
    return { place: schemaPlace, rule: schemaRule(error), value: inputSchema };
  }
}

/** What is wrong with a text of a tool: not a string, blank where it may not be, or a lone surrogate. */
function toolTextProblem(place: string, value: unknown, nonblank: boolean): Problem | undefined {
  if (typeof value !== 'string' || (nonblank && trimText(value) === '')) {
    return { place, rule: nonblank ? 'a nonblank string' : 'a string', value };
  }
  // Canonical JSON cannot write a lone surrogate.
  return value.isWellFormed()
    ? undefined
    : { place, rule: 'a string without a lone surrogate', value };
}

/**
 * The rule that a schema breaks when canonical JSON cannot write it, from the reason of the error.
 * The words are the same in Python. Any other reason, such as a cycle, is only `a JSON object`.
 */
function schemaRule(error: unknown): string {
  const reason = errorMessage(error);
  if (reason.endsWith('is not valid JSON')) return 'a JSON object with finite numbers';
  if (reason.endsWith('a string has a lone surrogate')) {
    return 'a JSON object without a lone surrogate';
  }
  // The tool is the first level, so the schema has the other 499 that the writer allows.
  if (reason.includes('nested deeper than')) return 'a JSON object of at most 499 levels';
  return 'a JSON object';
}

/** The success criteria as a numbered list, one line each: `1. first`. The text of each is kept. */
function readCriteria(value: unknown): string | Problem {
  if (!(Array.isArray(value) && value.length > 0)) {
    return { place: 'evidence.successCriteria', rule: 'a nonempty array of strings', value };
  }
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || trimText(item) === '') {
      return {
        place: `evidence.successCriteria[${index}]`,
        rule: 'a nonblank string',
        value: item,
      };
    }
  }
  return value.map((text: string, index) => `${index + 1}. ${text}`).join('\n');
}
