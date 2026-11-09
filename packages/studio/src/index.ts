import type { EvalCase, EvalDefinition, RunOptions } from '@trialkit/core';
import { describeValue, isPlainObject } from '@trialkit/core/util';
import { markStudio } from './brand.js';

/** The run options a studio file can supply for a config. */
export type StudioRunOptions = Pick<
  RunOptions,
  'labels' | 'tokenBudget' | 'maxErrors' | 'runTimeoutMs' | 'concurrency'
>;

/** Connects an eval to the app's config and optional case store. */
export interface StudioDefinition<C, I, O, E = unknown> {
  eval(config: C): EvalDefinition<I, O, E>;
  runOptions?(config: NoInfer<C>): StudioRunOptions;
  config: {
    load(): NoInfer<C> | Promise<NoInfer<C>>;
    save(next: NoInfer<C>, context: { loaded: NoInfer<C> }): void | Promise<void>;
  };
  cases?: {
    load(): unknown | Promise<unknown>;
    save?(
      next: EvalCase<unknown, unknown>[],
      context: { loaded: EvalCase<unknown, unknown>[] },
    ): void | Promise<void>;
  };
}

/** Validates a studio definition and returns the same object. */
export function studio<C, I, O, E = unknown>(
  definition: StudioDefinition<C, I, O, E>,
): StudioDefinition<C, I, O, E> {
  const value: unknown = definition;
  requireObject('studio definition', value, ['eval', 'runOptions', 'config', 'cases']);
  const { eval: evaluation, runOptions, config, cases } = value;
  requireFunction('eval', evaluation);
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
