import { canonicalJson, describeValue, isPlainObject, trimText } from '@trialkit/core/util';
import { checkWellFormed } from './options.js';

/** What the model replies: a verdict, a choice label, cited matches or a grade from 1 through 10. */
export type TemplateOutput = 'verdict' | 'choice' | 'matches' | 'grade';

/**
 * A judge prompt as data. The files in `spec/judge-templates` have this shape, and the Python
 * package reads the same files. Put a changed text in a new version: a released version never changes.
 */
export interface JudgeTemplate {
  /** Letters, digits, `_` and `-`. The model API sees it as the name of the reply schema. */
  readonly id: string;
  /** Letters, digits, `.`, `_` and `-`. For example `1`. */
  readonly version: string;
  readonly description: string;
  /** The system prompt. Judges hash it, so put the rubric and the labels here. */
  readonly system: string;
  /** The user prompt. It holds the evidence of the case: input, output, reference or the fields. */
  readonly user: string;
  readonly output: TemplateOutput;
  /** The JSON Schema of the reply. The judge sends it as the structured-output schema. */
  readonly schema: Readonly<Record<string, unknown>>;
  /** Evidence that must resolve to nonblank text. Default: no extra requirement. */
  readonly requires?: readonly 'expected'[];
  /** Fixed classifier labels, in prompt order. Default: the caller chooses the labels. */
  readonly labels?: readonly string[];
  /**
   * Only a metric template has it: its evidence fields, in prompt order. Its placeholders are then
   * exactly these fields in `user`, and `{{rubric}}`, and `{{choices}}` for `choice`, in `system`.
   */
  readonly evidence?: readonly EvidenceField[];
  /** Only a metric template has it: whether its judge needs a rubric. */
  readonly rubric?: 'optional' | 'required';
  /** A choice metric that names behavior requires an explicit pass rule. */
  readonly passRule?: 'required';
  /** Only a `choice` metric template has it: the score of each label of `labels`, in that order. */
  readonly choices?: Readonly<Record<string, number>>;
}

/**
 * The evidence fields that a metric template can name (spec/judge-templates/README.md). A caller
 * supplies each one except `spans`: a metric that names it grades the spans that the trial recorded.
 * `target` is optional, and a template that names it names `conversation` right before it. A
 * template that names `responseA` and `responseB` (always both) compares two responses: it is for
 * `pairwiseJudge`, not for a metric judge.
 */
export const EVIDENCE_FIELDS = [
  'request',
  'answer',
  'responseA',
  'responseB',
  'sources',
  'reference',
  'tools',
  'successCriteria',
  'plan',
  'planSpanId',
  'conversation',
  'target',
  'mcp',
  'spans',
] as const;
export type EvidenceField = (typeof EVIDENCE_FIELDS)[number];

/** A tool that the agent can use, as the metrics that read `tools` need it. Other keys are not sent. */
export interface Tool {
  readonly name: string;
  readonly description: string;
  /** The JSON Schema of the arguments, as a JSON object. */
  readonly inputSchema: object;
}

/** Marks the types of a metric. The compiler reads it: no metric has the property at run time. */
declare const metricTypes: unique symbol;

/**
 * A metric template with the types of its evidence and its labels, for example `faithfulnessV1`.
 * `metricJudge` takes one. To use a template of your own, write `{ template: loadTemplate(data) }`
 * and give it the type of its evidence: `Metric<{ request: string; answer: string }>`.
 */
export interface Metric<Ev, Label extends string = never> {
  readonly template: JudgeTemplate;
  /** The judge needs evidence of this type, and a label metric has labels of this type. */
  readonly [metricTypes]?: (evidence: Ev) => Label;
}

/**
 * A prompt for a model call that does not grade an output. The files in `spec/generation-templates`
 * have this shape, and the Python package reads the same files. As for a judge template, a released
 * version never changes.
 */
export interface GenerationTemplate {
  /** Letters, digits, `_` and `-`. The model API sees it as the name of the reply schema. */
  readonly id: string;
  /** Letters, digits, `.`, `_` and `-`. For example `1`. */
  readonly version: string;
  readonly description: string;
  /** The names that `system` and `user` use as `{{name}}`. */
  readonly placeholders: readonly string[];
  readonly system: string;
  readonly user: string;
  /** The JSON Schema of the reply. The call sends it as the structured-output schema. */
  readonly schema: Readonly<Record<string, unknown>>;
}

/**
 * The text of a prompt: its `system` and `user` message, with their `{{placeholders}}`. The
 * `prompt` option of `metricJudge` takes it, and `readPrompt` of `@trialkit/judge/yaml` returns it.
 */
export interface PromptText {
  readonly system: string;
  readonly user: string;
}

/** The values for the placeholders of a template. */
export type TemplateVars = Readonly<Record<string, string>>;

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const ID = /^[A-Za-z0-9_-]+$/;
const VERSION = /^[A-Za-z0-9._-]+$/;
const COMMON_NAMES = ['input', 'output', 'expected', 'rubric', 'context'];
const KNOWN_NAMES: Record<TemplateOutput, readonly string[]> = {
  verdict: COMMON_NAMES,
  choice: [...COMMON_NAMES, 'choices'],
  matches: [...COMMON_NAMES, 'choices'],
  grade: COMMON_NAMES,
};

/** The keys of a template, in the order of `JudgeTemplate`. */
const TEMPLATE_KEYS = [
  'id',
  'version',
  'description',
  'system',
  'user',
  'output',
  'schema',
  'requires',
  'labels',
  'evidence',
  'rubric',
  'passRule',
  'choices',
] as const;

/**
 * Checks data (for example a parsed JSON file) and returns it as a template. Throws a TypeError
 * when a field is missing or has the wrong type, when a key is no field of a template (a misspelled
 * `labels` is an error, not a template without labels), or when `system` or `user` has a placeholder
 * that the template kind does not know. Placeholders are `{{input}}`, `{{output}}`,
 * `{{expected}}`, `{{rubric}}` and `{{context}}`, and `{{choices}}` in a `choice` or `matches` template. A
 * metric template (one with `evidence`) has exactly its declared placeholders instead.
 */
export function loadTemplate(data: unknown): JudgeTemplate {
  if (!isPlainObject(data)) {
    throw new TypeError(`judge template must be an object, got ${describeValue(data)}`);
  }
  checkKeys(data);
  const { output, schema, requires = [], labels = [], evidence: declared } = data;
  if (output !== 'verdict' && output !== 'choice' && output !== 'matches' && output !== 'grade') {
    throw new TypeError(
      `judge template "output" must be "verdict", "choice", "matches" or "grade", got ${describeValue(output)}`,
    );
  }
  if (!isPlainObject(schema)) {
    throw new TypeError(`judge template "schema" must be an object, got ${describeValue(schema)}`);
  }
  checkReplySchema(output, schema);
  const schemaSnapshot = structuredClone(schema);
  freezeJson(schemaSnapshot);
  const fields: Omit<
    JudgeTemplate,
    'requires' | 'labels' | 'evidence' | 'rubric' | 'choices' | 'passRule'
  > = {
    id: stringField(data, 'id', ID),
    version: stringField(data, 'version', VERSION),
    description: stringField(data, 'description'),
    system: stringField(data, 'system'),
    user: stringField(data, 'user'),
    output,
    schema: schemaSnapshot,
  };
  const evidence = declared === undefined ? undefined : checkEvidence(declared);
  if (output === 'matches' && evidence !== undefined) {
    throw new TypeError(
      'judge template "matches" is for classifierJudge, not a metric with "evidence"',
    );
  }
  for (const part of ['system', 'user'] as const) checkPlaceholders(fields, part, evidence);
  const checkedRequires = checkRequires(fields, requires);
  const checkedLabels = checkLabels(fields, labels);
  return {
    ...fields,
    requires: checkedRequires,
    labels: checkedLabels,
    ...metricFields(output, data, evidence, checkedLabels),
  };
}

/** Refuses the first key, in UTF-16 order, that is no field of a template, as `prompt` does. */
function checkKeys(data: Record<string, unknown>): void {
  const [unknown] = Object.keys(data)
    .filter((key) => !(TEMPLATE_KEYS as readonly string[]).includes(key))
    .sort();
  if (unknown === undefined) return;
  const list = `${TEMPLATE_KEYS.slice(0, -1).join(', ')} and ${TEMPLATE_KEYS.at(-1)}`;
  throw new TypeError(
    `judge template must have only the keys ${list}, got the key ${describeValue(unknown)}`,
  );
}

/** The keys of a prompt, in the order that the checks of its text run. */
export const PROMPT_PARTS = ['system', 'user'] as const;

/**
 * The text of a prompt as a copy, or its first problem as a TypeError that begins with `where`: the
 * prompt has no key but `system` and `user`, and both are strings that are not blank. The message
 * names the first other key in UTF-16 order, as `loadTemplate` does for a template. The caller
 * checks that `prompt` is an object, and the placeholders, which depend on the metric.
 */
export function checkPromptText(where: string, prompt: object): PromptText {
  const [unknown] = Object.keys(prompt)
    .filter((key) => !(PROMPT_PARTS as readonly string[]).includes(key))
    .sort();
  if (unknown !== undefined) {
    throw new TypeError(
      `${where} must have only the keys system and user, got the key ${describeValue(unknown)}`,
    );
  }
  return { system: promptPart(where, prompt, 'system'), user: promptPart(where, prompt, 'user') };
}

/** One part of a prompt: a string that is not blank. */
function promptPart(where: string, prompt: object, part: (typeof PROMPT_PARTS)[number]): string {
  const value: unknown = Reflect.get(prompt, part);
  if (typeof value !== 'string' || trimText(value) === '') {
    throw new TypeError(`${where}.${part} must be a nonblank string, got ${describeValue(value)}`);
  }
  checkWellFormed(`${where}.${part}`, value);
  return value;
}

/** Fills in the placeholders of both prompts. */
export function renderTemplate(
  template: Pick<JudgeTemplate, 'system' | 'user'>,
  vars: TemplateVars,
): { system: string; user: string } {
  return { system: fill(template.system, vars), user: fill(template.user, vars) };
}

/** True when `system` or `user` of the template has the placeholder `{{name}}`. */
export function hasPlaceholder(
  template: Pick<JudgeTemplate, 'system' | 'user'>,
  name: string,
): boolean {
  return [template.system, template.user].some((text) =>
    Array.from(text.matchAll(PLACEHOLDER), (match) => match[1]).includes(name),
  );
}

/** One pass, so a value that contains `{{...}}` text stays as it is. */
function fill(text: string, vars: TemplateVars): string {
  return text.replace(PLACEHOLDER, (_placeholder, name: string) => {
    const value = Object.hasOwn(vars, name) ? vars[name] : undefined;
    if (value === undefined) throw new Error(`no value for the placeholder {{${name}}}`);
    return value;
  });
}

function stringField(data: Record<string, unknown>, key: string, pattern?: RegExp): string {
  const value = data[key];
  if (typeof value !== 'string') {
    throw new TypeError(`judge template "${key}" must be a string, got ${describeValue(value)}`);
  }
  checkWellFormed(`judge template "${key}"`, value);
  if (pattern && !pattern.test(value)) {
    throw new TypeError(
      `judge template "${key}" must match ${pattern}, got ${describeValue(value)}`,
    );
  }
  return value;
}

/**
 * What is wrong with the placeholders of one prompt: `unknown`, a placeholder that the prompt may
 * not have (with the ones that it may have, in the order of the template), or `missing`, one that
 * it must have and lacks.
 */
export type PlaceholderProblem =
  | { readonly unknown: string; readonly known: readonly string[] }
  | { readonly missing: string };

/**
 * The first problem of the placeholders of `system` or `user`, or undefined. A placeholder that
 * the part does not know comes first. A metric template (it has `evidence`) also needs each
 * placeholder that it declares: every evidence field in `user`, and `{{rubric}}`, and `{{choices}}`
 * for `choice`, in `system`. The caller words the message.
 */
export function placeholderProblem(
  template: Pick<JudgeTemplate, 'output' | 'system' | 'user'>,
  part: 'system' | 'user',
  evidence: readonly EvidenceField[] | undefined,
): PlaceholderProblem | undefined {
  const known = knownPlaceholders(template.output, part, evidence);
  const names = Array.from(template[part].matchAll(PLACEHOLDER), (match) => match[1] ?? '');
  const unknown = names.find((name) => !known.includes(name));
  if (unknown !== undefined) return { unknown, known };
  const missing = evidence === undefined ? undefined : known.find((name) => !names.includes(name));
  return missing === undefined ? undefined : { missing };
}

/** The placeholders as a message lists them: `{{rubric}}, {{choices}}`. */
export function placeholderList(names: readonly string[]): string {
  return names.map((name) => `{{${name}}}`).join(', ');
}

function checkPlaceholders(
  template: Pick<JudgeTemplate, 'id' | 'version' | 'output' | 'system' | 'user'>,
  part: 'system' | 'user',
  evidence: readonly EvidenceField[] | undefined,
): void {
  const problem = placeholderProblem(template, part, evidence);
  if (problem === undefined) return;
  const id = `${template.id}@${template.version}`;
  if ('missing' in problem) {
    throw new TypeError(
      `judge template ${id}: "${part}" has no {{${problem.missing}}} placeholder`,
    );
  }
  const list = placeholderList(problem.known);
  throw new TypeError(
    `judge template ${id}: unknown placeholder {{${problem.unknown}}} in "${part}". ` +
      (evidence === undefined
        ? `A ${template.output} template knows ${list}`
        : `This metric template knows ${list} in "${part}"`),
  );
}

function knownPlaceholders(
  output: TemplateOutput,
  part: 'system' | 'user',
  evidence: readonly EvidenceField[] | undefined,
): readonly string[] {
  if (evidence === undefined) return KNOWN_NAMES[output];
  if (part === 'user') return evidence;
  return output === 'choice' ? ['rubric', 'choices'] : ['rubric'];
}

/** An array of distinct strings, as a copy. `key` is the field of the template. */
function stringList(key: 'requires' | 'labels' | 'evidence', value: unknown): string[] {
  if (
    !(Array.isArray(value) && value.every((name): name is string => typeof name === 'string')) ||
    new Set(value).size !== value.length
  ) {
    throw new TypeError(
      `judge template "${key}" must be an array of distinct strings, got ${describeValue(value)}`,
    );
  }
  return [...value];
}

function checkEvidence(value: unknown): readonly EvidenceField[] {
  const fields = stringList('evidence', value);
  if (fields.length === 0) {
    throw new TypeError('judge template "evidence" must name at least one field');
  }
  const other = fields.find((field) => !(EVIDENCE_FIELDS as readonly string[]).includes(field));
  if (other !== undefined) {
    const last = EVIDENCE_FIELDS.at(-1);
    throw new TypeError(
      `judge template "evidence" can only name ${EVIDENCE_FIELDS.slice(0, -1).join(', ')} or ${last}, got ${describeValue(other)}`,
    );
  }
  // A metric judge reads the target together with its conversation.
  const target = fields.indexOf('target');
  if (target !== -1 && fields[target - 1] !== 'conversation') {
    throw new TypeError(
      `judge template "evidence" must name conversation right before target, got ${describeValue(fields)}`,
    );
  }
  if (fields.includes('mcp') && fields.indexOf('conversation') > fields.indexOf('mcp')) {
    throw new TypeError(
      `judge template "evidence" must name conversation before mcp, got ${describeValue(fields)}`,
    );
  }
  // The two responses of a pairwise template go together: one without the other leaves a hole.
  if (fields.includes('responseA') !== fields.includes('responseB')) {
    throw new TypeError(
      `judge template "evidence" must name responseA and responseB together, got ${describeValue(fields)}`,
    );
  }
  return fields as EvidenceField[];
}

/** `rubric` and `choices`, which only a metric template has, and its `evidence`. */
function metricFields(
  output: TemplateOutput,
  data: Record<string, unknown>,
  evidence: readonly EvidenceField[] | undefined,
  labels: readonly string[],
): Pick<JudgeTemplate, 'evidence' | 'rubric' | 'choices' | 'passRule'> {
  const { rubric, choices, passRule } = data;
  if (
    passRule !== undefined &&
    (passRule !== 'required' || output !== 'choice' || evidence === undefined)
  ) {
    throw new TypeError(
      `judge template "passRule" must be "required" in a choice template with "evidence", got ${describeValue(passRule)}`,
    );
  }
  const misplacedChoices = 'judge template "choices" needs a choice template with "evidence"';
  if (evidence === undefined) {
    if (rubric !== undefined) {
      throw new TypeError('judge template "rubric" needs a template with "evidence"');
    }
    if (choices !== undefined) throw new TypeError(misplacedChoices);
    return {};
  }
  if (rubric !== 'optional' && rubric !== 'required') {
    throw new TypeError(
      `judge template "rubric" must be "optional" or "required", got ${describeValue(rubric)}`,
    );
  }
  if (output === 'choice') {
    return {
      evidence,
      rubric,
      ...(passRule === 'required' && { passRule }),
      choices: checkChoices(choices, labels),
    };
  }
  if (choices !== undefined) throw new TypeError(misplacedChoices);
  return { evidence, rubric };
}

/** The scores of the labels of a `choice` metric template, as a copy. */
function checkChoices(choices: unknown, labels: readonly string[]): Record<string, number> {
  const entries = isPlainObject(choices) ? Object.entries(choices) : [];
  if (
    entries.length === 0 ||
    entries.length !== labels.length ||
    entries.some(
      ([label, score], index) =>
        label !== labels[index] || !(typeof score === 'number' && score >= 0 && score <= 1),
    )
  ) {
    throw new TypeError(
      `judge template "choices" must map each label of "labels", in order, to a score from 0 to 1, got ${describeValue(choices)}`,
    );
  }
  return Object.fromEntries(entries) as Record<string, number>;
}

function checkRequires(
  template: Pick<JudgeTemplate, 'system' | 'user'>,
  value: unknown,
): readonly 'expected'[] {
  const names = stringList('requires', value);
  const other = names.find((name) => name !== 'expected');
  if (other !== undefined) {
    throw new TypeError(
      `judge template "requires" can only name expected, got ${describeValue(other)}`,
    );
  }
  if (names.length > 0 && !hasPlaceholder(template, 'expected')) {
    throw new TypeError(
      'judge template "requires" names expected, but has no {{expected}} placeholder',
    );
  }
  return names.length === 0 ? [] : ['expected'];
}

function checkLabels(
  template: Pick<JudgeTemplate, 'output' | 'system' | 'user'>,
  value: unknown,
): readonly string[] {
  const labels = stringList('labels', value);
  if (labels.length > 0 && (template.output !== 'choice' || !hasPlaceholder(template, 'choices'))) {
    throw new TypeError('judge template "labels" needs a choice template with {{choices}}');
  }
  for (const label of labels) checkLabel('judge template "labels"', label);
  return labels;
}

/**
 * A label is text that core can write as JSON, because a judge records its labels. Integer-like
 * keys do not keep insertion order in JavaScript objects, so they are refused too.
 */
export function checkLabel(subject: string, label: string): void {
  if (/^(?:0|[1-9][0-9]*)$/.test(label)) {
    throw new TypeError(
      `${subject}: integer-like label ${describeValue(label)} is not supported; use a text label`,
    );
  }
  try {
    canonicalJson(label);
  } catch (cause) {
    throw new TypeError(`${subject}: the label ${describeValue(label)} cannot be written as JSON`, {
      cause,
    });
  }
}

/** Built-in JSON data stays immutable through nested schemas and arrays. */
export function freezeTemplate<T extends JudgeTemplate | GenerationTemplate>(template: T): T {
  freezeJson(template);
  return template;
}

function freezeJson(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  for (const member of Object.values(value)) freezeJson(member);
  Object.freeze(value);
}

function checkReplySchema(output: TemplateOutput, schema: Record<string, unknown>): void {
  const verdict = { verdict: 'pass', choice: 'label', matches: 'matches', grade: 'grade' }[output];
  if (!closedSchema(schema, ['reason', verdict])) {
    const type = {
      verdict: 'pass: boolean',
      choice: 'label: string',
      matches: 'matches: { label: string, field: string, quote: string }[]',
      grade: 'grade: integer 1..10',
    }[output];
    throw new TypeError(
      `judge template "schema" must describe exactly { reason: string, ${type} }`,
    );
  }
}

function closedSchema(schema: Record<string, unknown>, names: readonly string[]): boolean {
  const { properties, required, type: rootType, additionalProperties } = schema;
  const rootKeys = ['type', 'properties', 'required', 'additionalProperties'];
  const metadata = ['description', 'title', '$comment', '$schema', '$id'];
  const validMetadata = (node: Record<string, unknown>, structural: readonly string[]) =>
    Object.entries(node).every(
      ([key, value]) =>
        structural.includes(key) || (metadata.includes(key) && typeof value === 'string'),
    );
  return (
    rootType === 'object' &&
    additionalProperties === false &&
    isPlainObject(properties) &&
    Object.keys(properties).length === names.length &&
    Array.isArray(required) &&
    required.length === names.length &&
    names.every((name) => required.includes(name)) &&
    validMetadata(schema, rootKeys) &&
    names.every((name) => {
      const property = properties[name];
      if (!isPlainObject(property)) return false;
      const { type: propertyType } = property;
      if (name === 'matches') {
        const items = property['items'];
        return (
          propertyType === 'array' &&
          validMetadata(property, ['type', 'items']) &&
          isPlainObject(items) &&
          closedSchema(items, ['label', 'field', 'quote'])
        );
      }
      if (name === 'grade') {
        return (
          propertyType === 'integer' &&
          property['minimum'] === 1 &&
          property['maximum'] === 10 &&
          validMetadata(property, ['type', 'minimum', 'maximum'])
        );
      }
      return (
        propertyType === (name === 'pass' ? 'boolean' : 'string') &&
        validMetadata(property, ['type'])
      );
    })
  );
}
