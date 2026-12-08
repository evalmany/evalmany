// What `startRun` checks before it runs anything, and `createSuite` checks when a suite is declared.
// The values come from callers that TypeScript does not check (JavaScript, JSON, a cast), so every
// check reads a value as `unknown`. A message names the option by its path and shows the value with
// `describeValue`, which never throws. The Python package has the same checks and the same words.
import { misuse } from './brands.js';
import {
  CONFIG_LEVELS,
  canonicalAt,
  configText,
  isObject,
  isPlainObject,
  NotJson,
} from './json.js';
import type { StartRunOptions } from './options.js';
import { type ResolvedPolicy, requireFixedTrials, resolvePolicy } from './policy.js';
import { pinScorer } from './score.js';
import type { EvalOptions } from './test-form.js';
import { describeValue } from './text.js';
import type {
  Dataset,
  EvalCase,
  EvalDefinition,
  Metadata,
  SampleOptions,
  Scorer,
  SetCheck,
  Task,
} from './types.js';

/** The longest delay that `setTimeout` takes: a longer one fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** The calls whose options `rejectUnknownOptions` checks. `evalSuite` is `createSuite`. */
export type OptionsOf = 'describeEval' | 'evalSuite' | 'startRun' | 'runEval';

/**
 * The check of each option of a run, in the order in which they run: the first option that is not
 * valid gives the error. `undefined` is not given; legacy options also accept `null`. TypeScript refuses a
 * field of `StartRunOptions` without a check here, and a check without a field.
 */
const RUN_CHECKS: { readonly [Name in keyof StartRunOptions]-?: (value: unknown) => void } = {
  reporters: validateReporters,
  redact: (value) => {
    if (value != null)
      requirePlainFunction('redact', value, 'use a synchronous redaction function');
  },
  trialTimeoutMs: (value) => validateTimeoutMs('trialTimeoutMs', value),
  runTimeoutMs: (value) => validateTimeoutMs('runTimeoutMs', value),
  maxErrors: (value) => validatePositiveInteger('maxErrors', value),
  labels: snapshotLabels,
  config: validateConfig,
  filter: (value) => {
    if (value != null) requirePlainFunction('filter', value);
  },
  sample: snapshotSample,
  signal: validateSignal,
  partialChecks: validatePartialChecks,
  tokenBudget: (value) => validatePositiveInteger('tokenBudget', value),
};

const RUN_OPTION_NAMES = Object.keys(RUN_CHECKS) as (keyof StartRunOptions)[];

/** The options of a run that a suite takes: every option except `signal`, in the order of the checks. */
export const RUN_OPTIONS = RUN_OPTION_NAMES.filter((name) => name !== 'signal');

export const POLICY_FIELDS = ['trials', 'verdict', 'earlyStop', 'errorRetries'] as const;
/** The options that each call takes. */
const OPTIONS: Readonly<Record<OptionsOf, readonly string[]>> = {
  describeEval: [...RUN_OPTIONS, 'task', ...POLICY_FIELDS, 'checks', 'name', 'concurrent'],
  evalSuite: [...RUN_OPTIONS, 'name', 'concurrency'],
  startRun: RUN_OPTION_NAMES,
  runEval: [...RUN_OPTION_NAMES, 'concurrency'],
};
/** The fields of a definition. A definition-form call does not take them as options. */
const DEFINITION_FIELDS: readonly string[] = [
  'name',
  'dataset',
  'task',
  'scorers',
  'checks',
  ...POLICY_FIELDS,
];
const CASE_FIELDS: Record<string, true> = {
  id: true,
  input: true,
  expected: true,
  tags: true,
  metadata: true,
  skip: true,
  xfail: true,
};

/** A definition's case list, owned by the run or the suite that registered it. */
export interface RegisteredDataset<I, E> extends Dataset<I, E> {
  readonly id: string;
  readonly byId: ReadonlyMap<string, EvalCase<I, E>>;
}

/** A checked config as owned text, separated from the options that need no serialization. */
interface ValidatedRunOptions {
  configText: string | undefined;
  runOptions: Omit<StartRunOptions, 'config'>;
}

/** What `validate` finds out about a definition that it accepts. */
export interface Validated<I, O, E> extends ValidatedRunOptions {
  name: string;
  task: Task<I, O>;
  scorers: readonly Scorer<I, O, E>[];
  checks: readonly SetCheck[];
  /** The policy with every default filled in. */
  policy: ResolvedPolicy;
  /** The registered rows and the dataset id (the eval name when none was given). */
  dataset: RegisteredDataset<I, E>;
}

/**
 * Throws for an option or a definition that `startRun` cannot run, and returns the policy with its
 * defaults and the dataset id. A `RangeError` is for a number or a word that is out of range, a
 * `TypeError` for any other value that is not valid. `createSuite` calls it too, so that a test
 * file fails when the suite is declared, not in each test. The first error that it finds wins: the
 * options come first, then the definition (its name, task, scorers, set checks, dataset, a field
 * that a definition does not have, the policy fields, and a check over trials under early stop).
 * It does not check that the values of the dataset are JSON: `canonicalCases` does that.
 * A lazy suite launch uses this execution plan without rereading the definition.
 */
export function validate<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  checkedOptions: ValidatedRunOptions,
  policyDefaults?: ResolvedPolicy,
): Validated<I, O, E> {
  if (!isObject(definition)) {
    throw new TypeError(`definition must be an EvalDefinition, got ${describeValue(definition)}`);
  }
  const name = definition.name;
  requireText('name', name);
  const task = definition.task;
  requireFunction('task', task);
  const scorers = captureScorers<I, O, E>(name, definition.scorers);
  const checks = captureChecks(definition.checks);
  const dataset = registerDataset<I, E>(name, definition.dataset);
  // A field that a definition does not have, for example a typo, would be ignored, and the policy
  // that the user meant would not apply.
  const unknown = Object.keys(definition).find((key) => !DEFINITION_FIELDS.includes(key));
  if (unknown !== undefined) {
    throw new TypeError(
      `definition: ${describeValue(unknown)} is not a field of an eval definition${suggestion(unknown, DEFINITION_FIELDS)}`,
    );
  }
  const policy = resolvePolicy(definition, policyDefaults);
  requireFixedTrials(checks, policy);
  const { configText: text, runOptions } = checkedOptions;
  return { name, task, scorers, checks, policy, dataset, configText: text, runOptions };
}

/**
 * Every option of an options type, each once. A list made from an object of this type cannot miss
 * an option or name one that the type does not have, so it stays in step with the type.
 */
export type OptionNames<T> = { readonly [K in T extends unknown ? keyof T : never]-?: true };

/** The names of the options of a call, for `rejectUnknownKeys`. */
export function optionNames<T>(names: OptionNames<T>): readonly string[] {
  return Object.keys(names);
}

/**
 * Throws a `TypeError` when the options are not an object, or have a key that is not in `names`: a
 * typo, or an option of another call, would be ignored, and what the user set would not apply.
 * The message names the call and the key, then `hint`: by default, the name in `names` that is
 * close to the key. Each function that takes options calls it before it reads them.
 */
export function rejectUnknownKeys<T>(
  call: string,
  options: T,
  names: readonly string[],
  hint: (key: string) => string = (key) => suggestion(key, names),
): asserts options is T & Record<string, unknown> {
  if (!isObject(options)) {
    throw new TypeError(`${call}: options must be an object, got ${describeValue(options)}`);
  }
  const unknown = Object.keys(options).find((key) => !names.includes(key));
  if (unknown !== undefined) {
    throw new TypeError(`${call}: ${describeValue(unknown)} is not an option${hint(unknown)}`);
  }
}

/**
 * Reads each supported option once, in contract order, after checking the keys and before
 * validators, hooks, or eval code run. The options object itself belongs to the caller.
 */
export function captureOptions<T>(call: OptionsOf, options: T): T & Record<string, unknown> {
  const names = OPTIONS[call];
  rejectUnknownKeys(call, options, names, (key) => hintFor(call, key));
  const captured: Record<string, unknown> = {};
  for (const name of names) captured[name] = options[name];
  return captured as T & Record<string, unknown>;
}

/** Where an option that the call does not take belongs, or the option of the call that it is close to. */
function hintFor(call: OptionsOf, key: string): string {
  const definitionForm = call !== 'describeEval';
  if (key === 'name') return '; the name of the eval is a field of the definition';
  if (definitionForm && DEFINITION_FIELDS.includes(key))
    return `; ${key} is a field of the definition`;
  if (key === 'timeout' || key === 'testTimeout') return '; limit each trial with trialTimeoutMs';
  if (key === 'retry' || key === 'retries') {
    return definitionForm
      ? '; retry a trial that ends in error with errorRetries, a field of the definition'
      : '; retry a trial that ends in error with errorRetries';
  }
  if (key === 'concurrency') {
    return definitionForm
      ? '; concurrency is an option of evalSuite and runEval'
      : '; use concurrent: true for runner-native concurrency in Vitest or node:test';
  }
  if (key === 'signal')
    return "; the adapter gives each case the abort signal of the runner's test";
  return suggestion(key, OPTIONS[call]);
}

/**
 * `; did you mean "<name>"?` for the name that is closest to the key, when it is close enough: at
 * most one edit for each three characters, an edit being a letter added, removed, changed or
 * swapped with the next one, and letter case being no difference. Else a name that starts with a
 * key of four or more letters (`report` for `reporters`). Empty when no name is close.
 */
export function suggestion(key: string, names: readonly string[]): string {
  const lower = key.toLowerCase();
  const limit = Math.max(1, Math.floor(key.length / 3));
  let best: { name: string; distance: number } | undefined;
  for (const name of names) {
    const distance = editDistance(lower, name.toLowerCase());
    if (distance <= limit && (best === undefined || distance < best.distance)) {
      best = { name, distance };
    }
  }
  const near =
    best?.name ??
    (key.length >= 4 ? names.find((name) => name.toLowerCase().startsWith(lower)) : undefined);
  return near === undefined ? '' : `; did you mean ${describeValue(near)}?`;
}

/** The optimal string alignment distance: insertions, deletions, substitutions and adjacent swaps. */
function editDistance(a: string, b: string): number {
  // The first row and the first column hold the distance to the empty prefix.
  const rows = Array.from({ length: a.length + 1 }, (_row, i) =>
    Array.from({ length: b.length + 1 }, (_cell, j) => (i === 0 || j === 0 ? i + j : 0)),
  );
  const at = (i: number, j: number): number => rows[i]?.[j] ?? 0;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let distance = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        distance = Math.min(distance, at(i - 2, j - 2) + 1);
      }
      (rows[i] as number[])[j] = distance;
    }
  }
  return at(a.length, b.length);
}

/** What `validateTestOptions` finds out about the options of `describeEval`. */
interface ValidatedTestOptions<I, O> extends ValidatedRunOptions {
  policy: ResolvedPolicy;
  task: Task<I, O>;
  checks: readonly SetCheck[];
  name: string;
  concurrent: boolean;
}

/**
 * Throws for the eval name or the options of `describeEval` that `startRun` or `createSuite` would
 * refuse, with the same messages, and for a key that is not an option of `describeEval`. The policy
 * fields are top-level options, as in a definition.
 */
export function validateTestOptions<I, O>(
  name: string,
  options: EvalOptions<I, O>,
  policyDefaults?: ResolvedPolicy,
): ValidatedTestOptions<I, O> {
  const captured = captureOptions('describeEval', options);
  const { task, trials, verdict, earlyStop, errorRetries, name: suiteName, concurrent } = captured;
  if (suiteName != null) requireText('name', suiteName);
  if (concurrent !== undefined && typeof concurrent !== 'boolean') {
    throw new TypeError(
      `describeEval: concurrent must be true or false, got ${describeValue(concurrent)}; use true for concurrent cases or omit the option`,
    );
  }
  const checkedOptions = validateRunOptions(captured, true);
  requireText('name', name);
  requireFunction('task', task);
  const checks = captureChecks(captured.checks);
  const policy = resolvePolicy({ trials, verdict, earlyStop, errorRetries }, policyDefaults);
  requireFixedTrials(checks, policy);
  return {
    ...checkedOptions,
    name: suiteName ?? name,
    task,
    checks,
    policy,
    concurrent: concurrent ?? false,
  };
}

/** Throws unless the value is a non-empty string. `path` names the option, for example `scorers[0].name`. */
export function requireText(path: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(`${path} must be a non-empty string, got ${describeValue(value)}`);
  }
}

function requireFunction(path: string, value: unknown): void {
  if (typeof value !== 'function') {
    throw new TypeError(`${path} must be a function, got ${describeValue(value)}`);
  }
}

/** Synchronous predicates cannot return promises, even from a plain function. */
export function requirePlainFunction(
  path: string,
  value: unknown,
  fix = 'use a synchronous predicate',
): void {
  requireFunction(path, value);
  if (Object.prototype.toString.call(value) === '[object AsyncFunction]') {
    throw misuse(new TypeError(`${path} must be a plain function, not an async function; ${fix}`));
  }
}

export function plainResult(
  path: string,
  value: unknown,
  fix = 'use a synchronous predicate',
): unknown {
  if (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    'then' in value &&
    typeof value.then === 'function'
  ) {
    void Promise.resolve(value).catch(() => {});
    throw misuse(
      new TypeError(`${path} must return a plain value, not an awaitable or thenable; ${fix}`),
    );
  }
  return value;
}

/** Whether the value has the shape of an `AbortSignal`, also one from another realm. */
function isAbortSignal(value: unknown): boolean {
  if (!isObject(value)) return false;
  const { aborted, addEventListener } = value;
  return typeof aborted === 'boolean' && typeof addEventListener === 'function';
}

/** Throws unless the signal, when there is one, is an `AbortSignal`. */
export function validateSignal(signal: unknown, name = 'signal'): void {
  if (signal == null) return;
  // An `AbortController` is not one: it has no `aborted`, so nothing would ever stop the run.
  if (!isAbortSignal(signal)) {
    if (isObject(signal) && 'signal' in signal && isAbortSignal(signal['signal'])) {
      throw new TypeError(
        `${name} must be an AbortSignal, got an AbortController; pass controller.signal`,
      );
    }
    throw new TypeError(`${name} must be an AbortSignal, got ${describeValue(signal)}`);
  }
}

/** The case limit of `runEval` and definition suites, 1 when it is not given. */
export function resolveConcurrency(value: number | undefined): number {
  const concurrency = value ?? 1;
  if (
    !(Number.isInteger(concurrency) || concurrency === Number.POSITIVE_INFINITY) ||
    concurrency < 1
  ) {
    throw new RangeError(
      `concurrency must be an integer >= 1 or Infinity, got ${describeValue(concurrency)}`,
    );
  }
  return concurrency;
}

export function validateRunOptions(options: StartRunOptions, suite = false): ValidatedRunOptions {
  let checkedConfig: string | undefined;
  const runOptions: Record<string, unknown> = {};
  for (const name of suite ? RUN_OPTIONS : RUN_OPTION_NAMES) {
    let value: unknown = options[name];
    if (name === 'config') {
      checkedConfig = validateConfig(value);
      continue;
    }
    if (name === 'labels') {
      runOptions[name] = snapshotLabels(value);
      continue;
    }
    if (name === 'sample') {
      runOptions[name] = snapshotSample(value);
      continue;
    }
    // Own the container that supplies reporter membership, not the reporters.
    if (name === 'reporters' && Array.isArray(value)) value = [...value];
    RUN_CHECKS[name](value);
    runOptions[name] = value;
  }
  return { configText: checkedConfig, runOptions: runOptions as Omit<StartRunOptions, 'config'> };
}

function snapshotSample(value: unknown): SampleOptions | undefined {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    throw new TypeError(
      `sample must be an object with cases and seed, got ${describeValue(value)}`,
    );
  }
  rejectUnknownKeys('sample', value, ['cases', 'seed']);
  const { cases, seed } = value;
  if (!(typeof cases === 'number' && Number.isSafeInteger(cases) && cases >= 1)) {
    throw new RangeError(
      `sample.cases must be a positive safe integer, got ${describeValue(cases)}`,
    );
  }
  if (!(typeof seed === 'string' && seed.length > 0 && seed.isWellFormed())) {
    throw new TypeError(
      `sample.seed must be a non-empty string without unpaired surrogates, got ${describeValue(seed)}`,
    );
  }
  return { cases, seed };
}

function validateTimeoutMs(name: string, value: unknown): void {
  if (value != null && !(isInteger(value) && value >= 1 && value <= MAX_TIMER_MS)) {
    throw new RangeError(
      `${name} must be an integer from 1 to ${MAX_TIMER_MS}, got ${describeValue(value)}`,
    );
  }
}

export function validatePositiveInteger(name: string, value: unknown): void {
  if (value != null && !(isInteger(value) && value >= 1)) {
    throw new RangeError(`${name} must be a positive integer, got ${describeValue(value)}`);
  }
}

function isInteger(value: unknown): value is number {
  return Number.isInteger(value);
}

function validatePartialChecks(value: unknown): void {
  if (value != null && value !== 'skip' && value !== 'fail') {
    throw new RangeError(`partialChecks must be 'skip' or 'fail', got ${describeValue(value)}`);
  }
}

function validateReporters(reporters: unknown): void {
  if (reporters == null) return;
  if (!Array.isArray(reporters)) {
    throw new TypeError(
      `reporters must be an array of reporters, got ${describeValue(reporters)}; pass an array, such as [reporter]`,
    );
  }
  for (const [index, reporter] of reporters.entries()) {
    requireFunction(`reporters[${index}].onEvent`, reporter?.onEvent);
    if (reporter?.close !== undefined) {
      requireFunction(`reporters[${index}].close`, reporter.close);
    }
  }
}

/** Checks the original container, then captures and checks each own label value once. */
export function snapshotLabels(
  labels: unknown,
  path = 'labels',
): Record<string, string> | undefined {
  if (labels == null) return;
  if (!isPlainObject(labels)) {
    throw misuse(
      new TypeError(`${path} must be an object of strings, got ${describeValue(labels)}`),
    );
  }
  const snapshot = { ...labels };
  for (const [key, value] of Object.entries(snapshot)) {
    if (typeof value !== 'string') {
      throw misuse(new TypeError(`${path}.${key} must be a string, got ${describeValue(value)}`));
    }
  }
  return snapshot as Record<string, string>;
}

/** The exact string-label map, in key order, including lone surrogates. */
export function labelMapKey(labels: Readonly<Record<string, string>> | undefined): string {
  return labels === undefined ? '{}' : JSON.stringify(labels, Object.keys(labels).sort());
}

/**
 * The config is a plain object that canonical JSON can write, because its hash needs that text: a
 * lone surrogate, a number that is not finite and a value that is too deep are refused. The
 * `RunStarted` event holds it, so its levels count from that event.
 */
export function validateConfig(config: unknown): string | undefined {
  if (config == null) return;
  if (!isPlainObject(config)) {
    throw new TypeError(`config must be a JSON object, got ${describeValue(config)}`);
  }
  try {
    const text = configText(config, CONFIG_LEVELS, true);
    if (!text.startsWith('{')) {
      throw new TypeError(
        `config must materialize to a JSON object, got ${text}; return an object from toJSON`,
      );
    }
    return text;
  } catch (error) {
    if (error instanceof NotJson) throw new TypeError(`config must be JSON: ${error.reason}`);
    throw error;
  }
}

function captureScorers<I, O, E>(
  evalName: string,
  scorers: readonly Scorer<I, O, E>[],
): readonly Scorer<I, O, E>[] {
  if (!Array.isArray(scorers)) {
    throw new TypeError(`scorers must be an array of scorers, got ${describeValue(scorers)}`);
  }
  if (scorers.length === 0) throw new TypeError(`eval "${evalName}" needs at least one scorer`);
  const registered = [...scorers].map((scorer, index) => {
    const name = scorer?.name;
    const version = scorer?.version;
    const score = scorer?.score;
    requireText(`scorers[${index}].name`, name);
    requireText(`scorers[${index}].version`, version);
    requireFunction(`scorers[${index}].score`, score);
    return pinScorer(scorer, name, version, score);
  });
  requireUniqueNames('scorer', registered);
  return registered;
}

/** The set checks are optional: `undefined` and `null` mean none. */
function captureChecks(checks: readonly SetCheck[] | undefined): readonly SetCheck[] {
  if (checks == null) return [];
  if (!Array.isArray(checks)) {
    throw new TypeError(`checks must be an array of set checks, got ${describeValue(checks)}`);
  }
  const registered = [...checks];
  for (const [index, check] of registered.entries()) {
    requireText(`checks[${index}].name`, check?.name);
    requirePlainFunction(
      `checks[${index}].evaluate`,
      check?.evaluate,
      'return a plain ScoreValue from a synchronous check',
    );
    if (check.where !== undefined) requirePlainFunction(`checks[${index}].where`, check.where);
  }
  requireUniqueNames('check', registered);
  return registered;
}

/**
 * Validates the dataset and captures its rows in order before hashing. The rows must be non-empty
 * and have unique ids. Returns the dataset id, or the eval name when the id is absent.
 */
function registerDataset<I, E>(evalName: string, dataset: unknown): RegisteredDataset<I, E> {
  if (!isObject(dataset)) {
    throw new TypeError(`dataset must be a Dataset, got ${describeValue(dataset)}`);
  }
  const { cases, id: datasetId } = dataset;
  const id = datasetId ?? evalName;
  requireText('dataset.id', id);
  if (!Array.isArray(cases)) {
    throw new TypeError(`dataset.cases must be an array of EvalCase, got ${describeValue(cases)}`);
  }
  const rows: unknown[] = [...cases];
  if (rows.length === 0) throw new TypeError(`dataset "${id}" has no cases`);
  const byId = new Map<string, EvalCase<I, E>>();
  for (const [index, value] of rows.entries()) {
    const fields = validateCase(index, value);
    if (byId.has(fields.id)) {
      throw new TypeError(`dataset "${id}" has two cases with id "${fields.id}"`);
    }
    const { input, expected } = value as EvalCase<I, E>;
    const registered = freezeRegisteredCase({
      ...fields,
      input,
      ...(expected !== undefined && { expected }),
    });
    rows[index] = registered;
    byId.set(fields.id, registered);
  }
  return { id, cases: Object.freeze(rows as EvalCase<I, E>[]), byId };
}

/** Freezes a registered row and its owned marks, leaving input and expected data alone. */
export function freezeRegisteredCase<C extends EvalCase<unknown>>(evalCase: C): C {
  if (evalCase.tags !== undefined) Object.freeze(evalCase.tags);
  if (evalCase.metadata !== undefined) Object.freeze(evalCase.metadata);
  return Object.freeze(evalCase);
}

/** A field that is `undefined` or `null` is not given. */
export function validateCase(index: number, evalCase: unknown) {
  if (!isObject(evalCase)) {
    throw new TypeError(
      `dataset.cases[${index}] must be an EvalCase, got ${describeValue(evalCase)}`,
    );
  }
  const { id } = evalCase;
  requireText(`dataset.cases[${index}].id`, id);
  const marks = validateCaseMarks(evalCase, `dataset.cases[${index}].`);
  for (const key of Object.getOwnPropertyNames(evalCase)) {
    if (!Object.hasOwn(CASE_FIELDS, key)) {
      throw new TypeError(`dataset.cases[${index}] has unknown field "${key}"`);
    }
  }
  return { id, ...marks };
}

/** Snapshots and validates the marks shared by dataset cases, rows, and test-form declarations. */
export function validateCaseMarks(
  { tags, metadata, skip, xfail }: Record<string, unknown>,
  prefix: string,
) {
  const checkedTags = tags == null ? undefined : snapshotCaseTags(tags, prefix);
  if (skip != null) requireText(`${prefix}skip`, skip);
  if (xfail != null) requireText(`${prefix}xfail`, xfail);
  const checkedMetadata = metadata == null ? undefined : snapshotCaseMetadata(metadata, prefix);
  return {
    ...(checkedTags !== undefined && { tags: checkedTags }),
    ...(checkedMetadata !== undefined && { metadata: checkedMetadata }),
    ...(skip != null && { skip }),
    ...(xfail != null && { xfail }),
  };
}

function snapshotCaseTags(tags: unknown, prefix: string): string[] {
  const copied = Array.isArray(tags)
    ? Array.from({ length: tags.length }, (_, index): unknown => tags[index])
    : tags;
  if (Array.isArray(copied) && copied.every((tag) => typeof tag === 'string')) return copied;
  throw new TypeError(`${prefix}tags must be an array of strings, got ${describeValue(copied)}`);
}

function snapshotCaseMetadata(metadata: unknown, prefix: string): Metadata {
  let snapshot: Record<string, unknown> | undefined;
  try {
    if (isPlainObject(metadata) && !Array.isArray(metadata)) snapshot = { ...metadata };
  } catch (cause) {
    throw new TypeError(`${prefix}metadata could not be read`, { cause });
  }
  if (
    snapshot === undefined ||
    !Object.values(snapshot).every(
      (value) =>
        typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number',
    )
  ) {
    throw new TypeError(
      `${prefix}metadata must map strings to strings, finite numbers or booleans`,
    );
  }
  try {
    canonicalAt(snapshot, 2);
  } catch (cause) {
    if (!(cause instanceof NotJson)) throw cause;
    throw new TypeError(`${prefix}metadata must be a JSON value: ${cause.reason}`, { cause });
  }
  return snapshot as Metadata;
}

/** Throws when two items have one name: reports key scores and checks by name, so they would merge. */
function requireUniqueNames(noun: 'scorer' | 'check', items: readonly { name: string }[]): void {
  const names = new Set<string>();
  for (const { name } of items) {
    if (names.has(name)) throw new TypeError(`two ${noun}s are named "${name}"; give each a name`);
    names.add(name);
  }
}
