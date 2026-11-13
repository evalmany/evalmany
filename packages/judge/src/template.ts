import { canonicalJson, describeValue, isPlainObject } from '@trialkit/core/util';

/** What the model replies. `verdict`: `{ reason, pass }`. `choice`: `{ reason, label }`. */
export type TemplateOutput = 'verdict' | 'choice';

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
  /** The user prompt. It holds the case input, the output and the reference answer. */
  readonly user: string;
  readonly output: TemplateOutput;
  /** The JSON Schema of the reply. The judge sends it as the structured-output schema. */
  readonly schema: Readonly<Record<string, unknown>>;
  /** Evidence that must resolve to nonblank text. Default: no extra requirement. */
  readonly requires?: readonly 'expected'[];
  /** Fixed classifier labels, in prompt order. Default: the caller chooses the labels. */
  readonly labels?: readonly string[];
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

/** The values for the placeholders of a template. */
export type TemplateVars = Readonly<Record<string, string>>;

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const ID = /^[A-Za-z0-9_-]+$/;
const VERSION = /^[A-Za-z0-9._-]+$/;
const COMMON_NAMES = ['input', 'output', 'expected', 'rubric', 'context'];
const KNOWN_NAMES: Record<TemplateOutput, readonly string[]> = {
  verdict: COMMON_NAMES,
  choice: [...COMMON_NAMES, 'choices'],
};

/**
 * Checks data (for example a parsed JSON file) and returns it as a template. Throws a TypeError
 * when a field is missing or has the wrong type, or when `system` or `user` has a placeholder
 * that the template kind does not know. Placeholders are `{{input}}`, `{{output}}`,
 * `{{expected}}`, `{{rubric}}` and `{{context}}`, and `{{choices}}` in a `choice` template.
 */
export function loadTemplate(data: unknown): JudgeTemplate {
  if (!isPlainObject(data)) {
    throw new TypeError(`judge template must be an object, got ${describeValue(data)}`);
  }
  const { output, schema, requires = [], labels = [] } = data;
  if (output !== 'verdict' && output !== 'choice') {
    throw new TypeError(
      `judge template "output" must be "verdict" or "choice", got ${describeValue(output)}`,
    );
  }
  if (!isPlainObject(schema)) {
    throw new TypeError(`judge template "schema" must be an object, got ${describeValue(schema)}`);
  }
  checkReplySchema(output, schema);
  const fields: Omit<JudgeTemplate, 'requires' | 'labels'> = {
    id: stringField(data, 'id', ID),
    version: stringField(data, 'version', VERSION),
    description: stringField(data, 'description'),
    system: stringField(data, 'system'),
    user: stringField(data, 'user'),
    output,
    schema,
  };
  for (const part of ['system', 'user'] as const) checkPlaceholders(fields, part);
  return {
    ...fields,
    requires: checkRequires(fields, requires),
    labels: checkLabels(fields, labels),
  };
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
  if (pattern && !pattern.test(value)) {
    throw new TypeError(
      `judge template "${key}" must match ${pattern}, got ${describeValue(value)}`,
    );
  }
  return value;
}

function checkPlaceholders(
  template: Pick<JudgeTemplate, 'id' | 'version' | 'output' | 'system' | 'user'>,
  part: 'system' | 'user',
): void {
  const known = KNOWN_NAMES[template.output];
  const names = Array.from(template[part].matchAll(PLACEHOLDER), (match) => match[1] ?? '');
  const unknown = names.find((name) => !known.includes(name));
  if (unknown !== undefined) {
    throw new TypeError(
      `judge template ${template.id}@${template.version}: unknown placeholder {{${unknown}}} in "${part}". ` +
        `A ${template.output} template knows ${known.map((name) => `{{${name}}}`).join(', ')}`,
    );
  }
}

/** An array of distinct strings, as a copy. `key` is the field of the template. */
function stringList(key: 'requires' | 'labels', value: unknown): string[] {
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
  const names = ['reason', output === 'verdict' ? 'pass' : 'label'];
  const { properties, required, type: rootType, additionalProperties } = schema;
  const rootKeys = ['type', 'properties', 'required', 'additionalProperties'];
  const metadata = ['description', 'title', '$comment', '$schema', '$id'];
  const validMetadata = (node: Record<string, unknown>, structural: readonly string[]) =>
    Object.entries(node).every(
      ([key, value]) =>
        structural.includes(key) || (metadata.includes(key) && typeof value === 'string'),
    );
  const matches =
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
      return (
        propertyType === (name === 'pass' ? 'boolean' : 'string') &&
        validMetadata(property, ['type'])
      );
    });
  if (!matches) {
    const verdict = output === 'verdict' ? 'pass: boolean' : 'label: string';
    throw new TypeError(
      `judge template "schema" must describe exactly { reason: string, ${verdict} }`,
    );
  }
}
