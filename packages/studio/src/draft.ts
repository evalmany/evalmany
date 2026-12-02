import { appendFileSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { casesFromRows, type EvalCase, type Reporter } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { canonicalJson, errorMessage, isPlainObject } from '@trialkit/core/util';
import { isRunTimeoutMs } from './process.js';

/** The config, row-driven cases and describeEval options from a Studio run. */
export interface StudioDraft<C, I, E> {
  config: C;
  /** Undefined only when the studio has no case source; the file declares its own cases. */
  cases: EvalCase<I, E>[] | undefined;
  options: {
    trials: number;
    labels: Record<string, string>;
    maxErrors: number;
    runTimeoutMs: number;
    tokenBudget?: number;
    filter?: (evalCase: { id: string }) => boolean;
    reporters: Reporter[];
  };
}

/** Reads a Studio snapshot synchronously. Pass undefined for an ordinary test run. */
export function studioDraft<C = Record<string, unknown>, I = unknown, E = unknown>(
  path: string | undefined,
): StudioDraft<C, I, E> | undefined {
  if (path === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isPlainObject(value)) throw new TypeError('draft must be an object');
    const fields = [
      'config',
      'cases',
      'selectedIds',
      'trials',
      'labels',
      'maxErrors',
      'runTimeoutMs',
      'tokenBudget',
      'file',
    ];
    const extra = Object.keys(value).find((key) => !fields.includes(key));
    if (extra !== undefined) throw new TypeError(`unknown field ${JSON.stringify(extra)}`);
    const {
      config,
      cases: rows,
      selectedIds,
      trials,
      labels,
      maxErrors,
      runTimeoutMs,
      tokenBudget,
      file,
    } = value;
    if (!isPlainObject(config)) throw new TypeError('config must be an object');
    canonicalJson(config);
    const cases = rows === null ? undefined : casesFromRows(rows, { source: 'draft.cases' });
    const selected = selection(selectedIds, cases);
    const draftLabels = checkedLabels(labels);
    const count = positive('trials', trials);
    const errors = positive('maxErrors', maxErrors);
    if (!isRunTimeoutMs(runTimeoutMs)) {
      throw new TypeError('runTimeoutMs must be a positive integer within the timer limit');
    }
    const budget = tokenBudget == null ? undefined : positive('tokenBudget', tokenBudget);
    if (typeof file !== 'string' || !isAbsolute(file)) {
      throw new TypeError('file must be an absolute path');
    }
    const reporter = jsonlFile({ path: file });
    const writeEvent = reporter.onEvent;
    reporter.onEvent = (event, signal) => {
      // The exclusive JSONL file can hold only one run. Record every attempted run separately,
      // including a second one whose reporter cannot open that file.
      if (event.type === 'RunStarted') {
        appendFileSync(`${path}.runs`, `${event.runId}\n`, { mode: 0o600 });
      }
      return writeEvent(event, signal);
    };
    return {
      config: config as C,
      cases: cases as EvalCase<I, E>[] | undefined,
      options: {
        trials: count,
        labels: draftLabels,
        maxErrors: errors,
        runTimeoutMs,
        ...(budget !== undefined && { tokenBudget: budget }),
        ...(selected !== undefined && { filter: ({ id }: { id: string }) => selected.has(id) }),
        reporters: [reporter],
      },
    };
  } catch (error) {
    throw new Error(`studioDraft ${path}: ${errorMessage(error)}`, { cause: error });
  }
}

function selection(
  value: unknown,
  cases: EvalCase<unknown, unknown>[] | undefined,
): Set<string> | undefined {
  if (value === null && cases === undefined) return undefined;
  if (
    !(
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((id) => typeof id === 'string' && id.length > 0) &&
      new Set(value).size === value.length
    )
  ) {
    throw new TypeError('selectedIds must be null or an array of unique non-empty strings');
  }
  const selected = new Set<string>(value);
  if (cases !== undefined) {
    const ids = new Set(cases.map(({ id }) => id));
    if (value.some((id) => !ids.has(id))) {
      throw new TypeError('selectedIds must name draft cases');
    }
  }
  return selected;
}

function checkedLabels(value: unknown): Record<string, string> {
  if (
    !isPlainObject(value) ||
    value['studio'] !== 'true' ||
    Object.values(value).some((label) => typeof label !== 'string')
  ) {
    throw new TypeError('labels must be strings and include studio: true');
  }
  return value as Record<string, string>;
}

function positive(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}
