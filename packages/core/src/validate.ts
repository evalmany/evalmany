// What `startRun` checks before it runs anything, and `createSuite` checks when a suite is declared.
// The values come from callers that TypeScript does not check (JavaScript, JSON, a cast), so every
// check reads a value as `unknown`. A message names the option by its path and shows the value with
// `describeValue`, which never throws. The Python package has the same checks and the same words.
import { type ResolvedPolicy, resolvePolicy } from './policy.js';
import type { StartRunOptions } from './run.js';
import type { EvalDefinition } from './types.js';
import { describeValue, isPlainObject } from './util.js';

const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Throws for an option or a definition that `startRun` cannot run, and returns the policy with its
 * defaults. A `RangeError` is for a number or a word that is out of range, a `TypeError` for any
 * other value that is not valid. `createSuite` calls it too, so that a test file fails when the
 * suite is declared, not in each test. The first error that it finds wins: the options come first,
 * then the definition (its name, subject, scorers, set checks, dataset and policy). It does not
 * check that the values of the dataset are JSON: `canonicalCases` does that.
 */
export function validate<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: StartRunOptions,
): ResolvedPolicy {
  validateOptions(options);
  if (!isObject(definition)) {
    throw new TypeError(`definition must be an EvalDefinition, got ${describeValue(definition)}`);
  }
  requireText('name', definition.name);
  requireFunction('subject', definition.subject);
  validateScorers(definition.name, definition.scorers);
  validateChecks(definition.checks);
  validateDataset(definition.dataset);
  const { policy } = definition;
  // `undefined` and `null` take the defaults, as each field of the policy does.
  if (policy !== undefined && policy !== null && !isObject(policy)) {
    throw new TypeError(`policy must be a TrialPolicy, got ${describeValue(policy)}`);
  }
  return resolvePolicy(policy);
}

/** Throws unless the value is a non-empty string. `path` names the option, for example `scorers[0].name`. */
export function requireText(path: string, value: unknown): void {
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(`${path} must be a non-empty string, got ${describeValue(value)}`);
  }
}

function requireFunction(path: string, value: unknown): void {
  if (typeof value !== 'function') {
    throw new TypeError(`${path} must be a function, got ${describeValue(value)}`);
  }
}

/** An object that is not an array. A class instance counts: a scorer or a reporter can be one. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Throws unless the signal, when there is one, is an `AbortSignal`, also one from another realm. */
export function validateSignal(signal: unknown): void {
  if (signal === undefined) return;
  // An `AbortController` is not one: it has no `aborted`, so nothing would ever stop the run.
  const valid =
    isObject(signal) &&
    typeof signal.aborted === 'boolean' &&
    typeof signal.addEventListener === 'function';
  if (!valid) throw new TypeError(`signal must be an AbortSignal, got ${describeValue(signal)}`);
}

function validateOptions({
  reporters,
  trialTimeoutMs,
  labels,
  filter,
  signal,
  partialChecks,
  tokenBudget,
}: StartRunOptions): void {
  if (reporters !== undefined) validateReporters(reporters);
  if (
    trialTimeoutMs !== undefined &&
    !(Number.isInteger(trialTimeoutMs) && trialTimeoutMs >= 1 && trialTimeoutMs <= MAX_TIMER_MS)
  ) {
    throw new RangeError(
      `trialTimeoutMs must be an integer from 1 to ${MAX_TIMER_MS}, got ${describeValue(trialTimeoutMs)}`,
    );
  }
  if (labels !== undefined) validateLabels(labels);
  if (filter !== undefined) requireFunction('filter', filter);
  validateSignal(signal);
  if (partialChecks !== undefined && partialChecks !== 'skip' && partialChecks !== 'fail') {
    throw new RangeError(
      `partialChecks must be 'skip' or 'fail', got ${describeValue(partialChecks)}`,
    );
  }
  if (tokenBudget !== undefined && !(Number.isInteger(tokenBudget) && tokenBudget >= 1)) {
    throw new RangeError(
      `tokenBudget must be a positive integer, got ${describeValue(tokenBudget)}`,
    );
  }
}

function validateReporters(reporters: unknown): void {
  if (!Array.isArray(reporters)) {
    throw new TypeError(`reporters must be an array of reporters, got ${describeValue(reporters)}`);
  }
  for (const [index, reporter] of reporters.entries()) {
    requireFunction(`reporters[${index}].onEvent`, reporter?.onEvent);
  }
}

function validateLabels(labels: unknown): void {
  if (!isPlainObject(labels)) {
    throw new TypeError(`labels must be an object of strings, got ${describeValue(labels)}`);
  }
  for (const [key, value] of Object.entries(labels)) {
    if (typeof value !== 'string') {
      throw new TypeError(`labels.${key} must be a string, got ${describeValue(value)}`);
    }
  }
}

function validateScorers(evalName: string, scorers: unknown): void {
  if (!Array.isArray(scorers)) {
    throw new TypeError(`scorers must be an array of scorers, got ${describeValue(scorers)}`);
  }
  if (scorers.length === 0) throw new TypeError(`eval "${evalName}" needs at least one scorer`);
  for (const [index, scorer] of scorers.entries()) {
    requireText(`scorers[${index}].name`, scorer?.name);
    requireText(`scorers[${index}].version`, scorer?.version);
    requireFunction(`scorers[${index}].score`, scorer?.score);
  }
  requireUniqueNames('scorer', scorers);
}

/** The set checks are optional: `undefined` and `null` mean none. */
function validateChecks(checks: unknown): void {
  if (checks === undefined || checks === null) return;
  if (!Array.isArray(checks)) {
    throw new TypeError(`checks must be an array of set checks, got ${describeValue(checks)}`);
  }
  for (const [index, check] of checks.entries()) {
    requireText(`checks[${index}].name`, check?.name);
    requireFunction(`checks[${index}].evaluate`, check?.evaluate);
    if (check.where !== undefined) requireFunction(`checks[${index}].where`, check.where);
  }
  requireUniqueNames('check', checks);
}

/**
 * Throws for a dataset that is not an object with an id and an array of cases, that has no case, or
 * that has a case that is not valid or whose id another case has.
 */
function validateDataset(dataset: unknown): void {
  if (!isObject(dataset)) {
    throw new TypeError(`dataset must be a Dataset, got ${describeValue(dataset)}`);
  }
  const { id, cases } = dataset;
  requireText('dataset.id', id);
  if (!Array.isArray(cases)) {
    throw new TypeError(`dataset.cases must be an array of EvalCase, got ${describeValue(cases)}`);
  }
  if (cases.length === 0) throw new TypeError(`dataset "${id}" has no cases`);
  const ids = new Set<unknown>();
  for (const [index, evalCase] of cases.entries()) {
    validateCase(index, evalCase);
    if (ids.has(evalCase.id)) {
      throw new TypeError(`dataset "${id}" has two cases with id "${evalCase.id}"`);
    }
    ids.add(evalCase.id);
  }
}

function validateCase(index: number, evalCase: unknown): void {
  if (!isObject(evalCase)) {
    throw new TypeError(
      `dataset.cases[${index}] must be an EvalCase, got ${describeValue(evalCase)}`,
    );
  }
  const { id, tags } = evalCase;
  requireText(`dataset.cases[${index}].id`, id);
  if (
    tags !== undefined &&
    !(Array.isArray(tags) && tags.every((tag) => typeof tag === 'string'))
  ) {
    throw new TypeError(
      `dataset.cases[${index}].tags must be an array of strings, got ${describeValue(tags)}`,
    );
  }
}

/** Throws when two items have one name: reports key scores and checks by name, so they would merge. */
function requireUniqueNames(noun: 'scorer' | 'check', items: readonly { name: string }[]): void {
  const names = new Set<string>();
  for (const { name } of items) {
    if (names.has(name)) throw new TypeError(`two ${noun}s are named "${name}"; give each a name`);
    names.add(name);
  }
}
