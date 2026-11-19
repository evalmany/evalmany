import { isAbsolute } from 'node:path';
import type { EvalCase, EvalDefinition, RunOptions } from '@trialkit/core';
import { describeValue, isPlainObject } from '@trialkit/core/util';
import { markStudio } from './brand.js';

/** The run options a studio file can supply for a config. */
export type StudioRunOptions = Pick<
  RunOptions,
  'labels' | 'tokenBudget' | 'maxErrors' | 'runTimeoutMs' | 'concurrency'
>;

/** The app's config and optional case store. */
interface StudioStores<C> {
  runOptions?(config: NoInfer<C>): StudioRunOptions;
  config: {
    load(): NoInfer<C> | Promise<NoInfer<C>>;
    save(next: NoInfer<C>, context: { loaded: NoInfer<C> }): void | Promise<void>;
  };
  cases?:
    | {
        load(): unknown | Promise<unknown>;
        save?(
          next: EvalCase<unknown, unknown>[],
          context: { loaded: EvalCase<unknown, unknown>[] },
        ): void | Promise<void>;
      }
    | undefined;
}

/** Connects an eval definition to the app's stores. */
export interface StudioDefinition<C, I, O, E = unknown> extends StudioStores<C> {
  eval(config: C): EvalDefinition<I, O, E>;
  test?: undefined;
}

/** Runs one test file in the app's own test runner. */
export interface StudioTestDefinition<C> extends Omit<StudioStores<C>, 'config'> {
  config: {
    load(): C | Promise<C>;
    save(next: NoInfer<C>, context: { loaded: NoInfer<C> }): void | Promise<void>;
  };
  eval?: undefined;
  test: {
    runner: 'vitest' | 'jest' | 'node-test';
    file: string;
    args?: readonly string[] | undefined;
  };
}

/** Validates a studio definition and returns the same object. */
export function studio<C>(definition: StudioTestDefinition<C>): StudioTestDefinition<C>;
export function studio<C, I, O, E = unknown>(
  definition: StudioDefinition<C, I, O, E>,
): StudioDefinition<C, I, O, E>;
export function studio(definition: unknown): unknown {
  const value: unknown = definition;
  requireObject('studio definition', value, ['eval', 'test', 'runOptions', 'config', 'cases']);
  const { eval: evaluation, test, runOptions, config, cases } = value;
  if ((evaluation === undefined) === (test === undefined)) {
    throw new TypeError('studio needs exactly one of eval or test');
  }
  if (test === undefined) requireFunction('eval', evaluation);
  else validateTest(test);
  if (runOptions !== undefined) requireFunction('runOptions', runOptions);
  requireObject('config', config, ['load', 'save']);
  const { load: loadConfig, save: saveConfig } = config;
  requireFunction('config.load', loadConfig);
  requireFunction('config.save', saveConfig);
  if (cases !== undefined) {
    requireObject('cases', cases, ['load', 'save']);
    const { load, save } = cases;
    requireFunction('cases.load', load);
    if (save !== undefined) requireFunction('cases.save', save);
  }
  markStudio(value);
  return definition;
}

function validateTest(value: unknown): void {
  requireObject('test', value, ['runner', 'file', 'args']);
  const { runner, file, args } = value;
  if (runner !== 'vitest' && runner !== 'jest' && runner !== 'node-test') {
    throw new TypeError(
      `test.runner must be "vitest", "jest" or "node-test", got ${describeValue(runner)}`,
    );
  }
  if (typeof file !== 'string' || file.trim() === '') {
    throw new TypeError(`test.file must be a non-empty string, got ${describeValue(file)}`);
  }
  if (isAbsolute(file)) {
    throw new TypeError(`test.file must be relative, got ${describeValue(file)}`);
  }
  if (
    args !== undefined &&
    !(Array.isArray(args) && args.every((arg) => typeof arg === 'string'))
  ) {
    throw new TypeError(`test.args must be an array of strings, got ${describeValue(args)}`);
  }
}

function requireObject(
  name: string,
  value: unknown,
  fields: readonly string[],
): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new TypeError(`${name} must be an object, got ${describeValue(value)}`);
  }
  const unknown = Reflect.ownKeys(value).find(
    (key) => typeof key !== 'string' || !fields.includes(key),
  );
  if (unknown !== undefined) {
    throw new TypeError(`${name}: unknown field ${describeValue(unknown)}`);
  }
}

function requireFunction(name: string, value: unknown): void {
  if (typeof value !== 'function') {
    throw new TypeError(`${name} must be a function, got ${describeValue(value)}`);
  }
}
